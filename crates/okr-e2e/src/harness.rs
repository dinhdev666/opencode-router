//! Real-server harness: locates and spawns the built `okr` binary with a throw-away
//! DATA_DIR, sanitized/pinned env, in-process mock upstreams and the recording upstream.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::http::HeaderMap;
use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};

use crate::config::{
    self, build_child_env, DEFAULT_E2E_PORT, DEFAULT_MOCK_A_PORT, DEFAULT_MOCK_B_PORT,
};
use crate::http::{self, require, HttpResponse, Res};
use crate::mock::{start_mock, MockHandle};
use crate::recorder::{start_recorder, Recorder};

pub const MOCK_KEY: &str = "sk-dummy-123";
pub const MODEL: &str = "opencode/flint-40b-free";
pub const VISION_MODEL: &str = "opencode/hy4-flash-free";
pub const PLAIN_MODEL: &str = "opencode/big-pickle";
pub const DEAD_UPSTREAM: &str = "http://127.0.0.1:9/v1";
pub const CORS_ORIGIN: &str = "https://app.e2e.example";
pub const CORS_SECOND_ORIGIN: &str = "http://localhost:5173";
pub const CORS_DISALLOWED_ORIGIN: &str = "https://evil.e2e.example";
pub const METRICS_TOKEN: &str = "e2e-metrics-token-8f4c2";
pub const DEFAULT_PASSWORD: &str = "123456";

pub struct HarnessConfig {
    pub port: u16,
    pub mock_a_port: u16,
    pub mock_b_port: u16,
}

impl HarnessConfig {
    pub fn from_env() -> Result<Self, String> {
        Ok(Self {
            port: config::port_from_env("E2E_PORT", DEFAULT_E2E_PORT)?,
            mock_a_port: config::port_from_env("E2E_MOCK_A_PORT", DEFAULT_MOCK_A_PORT)?,
            mock_b_port: config::port_from_env("E2E_MOCK_B_PORT", DEFAULT_MOCK_B_PORT)?,
        })
    }
}

pub fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn web_dist_dir() -> PathBuf {
    match std::env::var("WEB_DIST_DIR") {
        Ok(value) if !value.trim().is_empty() => PathBuf::from(value),
        _ => repo_root().join("web").join("dist"),
    }
}

/// Locates the built `okr` binary: OKR_BIN wins, else target/{debug,release}/okr.
pub fn locate_okr_binary() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("OKR_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let mut path = PathBuf::from(trimmed);
            if path.is_relative() {
                if let Ok(cwd) = std::env::current_dir() {
                    path = cwd.join(path);
                }
            }
            if path.is_file() {
                return Ok(path);
            }
            return Err(format!(
                "OKR_BIN points at {} but no such file exists; build it with `cargo build -p okr-server`",
                path.display()
            ));
        }
    }
    let target_dir = std::env::var("CARGO_TARGET_DIR")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| repo_root().join("target"));
    for profile in ["debug", "release"] {
        let candidate = target_dir.join(profile).join("okr");
        if candidate.is_file() {
            return Ok(candidate);
        }
        let exe = target_dir.join(profile).join("okr.exe");
        if exe.is_file() {
            return Ok(exe);
        }
    }
    Err(format!(
        "okr binary not found under {}; build it with `cargo build -p okr-server` or set OKR_BIN",
        target_dir.display()
    ))
}

pub fn create_temp_dir(prefix: &str) -> Res<PathBuf> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::SeqCst);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir =
        std::env::temp_dir().join(format!("{prefix}-{}-{nanos}-{counter}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

pub fn free_port() -> Res<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

pub fn assert_port_free(port: u16, knob: &str) -> Res<()> {
    match std::net::TcpListener::bind(("127.0.0.1", port)) {
        Ok(listener) => {
            drop(listener);
            Ok(())
        }
        Err(_) => Err(format!(
            "port {port} is already in use; stop that process or override the {knob} env var"
        )
        .into()),
    }
}

#[derive(Clone)]
pub struct ChildLogs {
    buf: Arc<Mutex<String>>,
}

impl ChildLogs {
    fn new() -> Self {
        Self {
            buf: Arc::new(Mutex::new(String::new())),
        }
    }
    fn spawn_reader<R>(&self, mut reader: R)
    where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
    {
        let buf = self.buf.clone();
        tokio::spawn(async move {
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
                        if let Ok(mut buf) = buf.lock() {
                            buf.push_str(&text);
                        }
                    }
                }
            }
        });
    }
    pub fn text(&self) -> String {
        self.buf.lock().map(|buf| buf.clone()).unwrap_or_default()
    }
    fn tail(&self, limit: usize) -> String {
        let text = self.text();
        if text.len() <= limit {
            text
        } else {
            let mut start = text.len() - limit;
            while !text.is_char_boundary(start) {
                start += 1;
            }
            text[start..].to_string()
        }
    }
}

async fn spawn_server(
    binary: &Path,
    data_dir: &Path,
    port: u16,
    extra_env: &[(String, String)],
) -> Res<(Child, ChildLogs)> {
    let mut overrides: Vec<(String, String)> = vec![
        ("PORT".to_string(), port.to_string()),
        ("HOST".to_string(), "127.0.0.1".to_string()),
        ("DATA_DIR".to_string(), data_dir.display().to_string()),
        (
            "WEB_DIST_DIR".to_string(),
            web_dist_dir().display().to_string(),
        ),
        ("LOG_LEVEL".to_string(), "warn".to_string()),
        ("NODE_ENV".to_string(), "test".to_string()),
        (
            "PROVIDER_ALLOW_PRIVATE_HOSTS".to_string(),
            "true".to_string(),
        ),
    ];
    overrides.extend(extra_env.iter().cloned());
    let base: Vec<(String, String)> = std::env::vars().collect();
    let env = build_child_env(&base, &overrides);
    let mut cmd = Command::new(binary);
    cmd.current_dir(data_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .env_clear()
        .kill_on_drop(true);
    for (key, value) in env {
        cmd.env(key, value);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot spawn {}: {e}", binary.display()))?;
    let logs = ChildLogs::new();
    if let Some(stdout) = child.stdout.take() {
        logs.spawn_reader(stdout);
    }
    if let Some(stderr) = child.stderr.take() {
        logs.spawn_reader(stderr);
    }
    Ok((child, logs))
}

async fn probe_status(url: &str) -> Result<u16, String> {
    let result = http::client()
        .get(url)
        .timeout(Duration::from_millis(1_000))
        .send()
        .await;
    match result {
        Ok(response) => Ok(response.status().as_u16()),
        Err(error) => Err(error.to_string()),
    }
}

/// Polls a URL until it answers 2xx, failing fast if the child dies during boot.
async fn wait_for_ready(
    url: &str,
    child: &mut Child,
    logs: &ChildLogs,
    label: &str,
    timeout_ms: u64,
) -> Res<()> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let last_error = loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "{label} exited (code={:?}) before {url} became ready\n{}",
                status.code(),
                logs.tail(2_000)
            )
            .into());
        }
        let error = match probe_status(url).await {
            Ok(status) if (200..300).contains(&status) => return Ok(()),
            Ok(status) => format!("HTTP {status}"),
            Err(error) => error,
        };
        if Instant::now() >= deadline {
            break error;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    };
    Err(format!("{url} not ready: {last_error}\n{}", logs.tail(2_000)).into())
}

#[derive(Debug, Clone, Copy, Default)]
pub struct MockStats {
    pub served: u64,
    pub total: u64,
}

pub struct SseFeed {
    events: Arc<Mutex<Vec<(String, Value)>>>,
    handle: tokio::task::JoinHandle<()>,
}

impl SseFeed {
    pub fn events(&self) -> Vec<(String, Value)> {
        self.events
            .lock()
            .map(|events| events.clone())
            .unwrap_or_default()
    }
    pub fn close(&self) {
        self.handle.abort();
    }
}

impl Drop for SseFeed {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

pub struct AltServer {
    pub base: String,
    pub port: u16,
    data_dir: PathBuf,
    owns_dir: bool,
    child: Option<Child>,
}

impl AltServer {
    pub async fn request(
        &self,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<Vec<u8>>,
    ) -> Res<HttpResponse> {
        http::send(
            method,
            &format!("{}{}", self.base, path),
            headers,
            body,
            None,
        )
        .await
    }
    pub async fn post_json(
        &self,
        path: &str,
        body: &Value,
        headers: &[(&str, &str)],
    ) -> Res<HttpResponse> {
        let mut all: Vec<(&str, &str)> = vec![("content-type", "application/json")];
        all.extend_from_slice(headers);
        self.request("POST", path, &all, Some(serde_json::to_vec(body)?))
            .await
    }
    pub async fn login(&self, password: &str) -> Res<String> {
        let response = self
            .post_json("/admin/api/login", &json!({"password": password}), &[])
            .await?;
        require(
            response.ok(),
            format!(
                "alt login failed: {} — {}",
                response.status,
                response.text()
            ),
        )?;
        http::extract_cookie(response.header("set-cookie").as_deref())
    }
    pub async fn admin(
        &self,
        method: &str,
        path: &str,
        cookie: &str,
        body: Option<&Value>,
    ) -> Res<HttpResponse> {
        let mut headers: Vec<(&str, &str)> = vec![("cookie", cookie)];
        let bytes = match body {
            Some(body) => {
                headers.push(("content-type", "application/json"));
                Some(serde_json::to_vec(body)?)
            }
            None => None,
        };
        self.request(method, path, &headers, bytes).await
    }
    pub async fn admin_json(
        &self,
        method: &str,
        path: &str,
        cookie: &str,
        body: Option<&Value>,
    ) -> Res<Value> {
        let response = self.admin(method, path, cookie, body).await?;
        if !response.ok() {
            return Err(format!(
                "alt {path} → HTTP {}: {}",
                response.status,
                response.text().chars().take(300).collect::<String>()
            )
            .into());
        }
        response.json()
    }
    pub async fn log_total(&self, cookie: &str) -> Res<u64> {
        let body = self
            .admin_json("GET", "/admin/api/logs?limit=1", cookie, None)
            .await?;
        Ok(body["total"].as_u64().unwrap_or(0))
    }
    pub async fn stop(mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        if self.owns_dir {
            let _ = std::fs::remove_dir_all(&self.data_dir);
        }
    }
}

impl Drop for AltServer {
    fn drop(&mut self) {
        if let Some(child) = self.child.as_mut() {
            let _ = child.start_kill();
        }
        if self.owns_dir {
            let _ = std::fs::remove_dir_all(&self.data_dir);
        }
    }
}

pub struct Harness {
    pub base: String,
    pub port: u16,
    pub mock_a: MockHandle,
    pub mock_b: MockHandle,
    pub mock_a_port: u16,
    pub mock_b_port: u16,
    pub recorder: Recorder,
    pub data_dir: PathBuf,
    pub okr_bin: PathBuf,
    logs: ChildLogs,
    cookie: Mutex<String>,
    gateway_key: Mutex<String>,
    password: Mutex<String>,
    server: Mutex<Option<Child>>,
    round_robin_served: Mutex<(u64, u64)>,
}

impl Harness {
    pub async fn start(binary: PathBuf, cfg: HarnessConfig) -> Res<Harness> {
        let data_dir = create_temp_dir("okr-e2e")?;
        match Self::start_inner(binary, cfg, data_dir.clone()).await {
            Ok(harness) => Ok(harness),
            Err(error) => {
                let _ = std::fs::remove_dir_all(&data_dir);
                Err(error)
            }
        }
    }

    async fn start_inner(binary: PathBuf, cfg: HarnessConfig, data_dir: PathBuf) -> Res<Harness> {
        assert_port_free(cfg.port, "E2E_PORT")?;
        assert_port_free(cfg.mock_a_port, "E2E_MOCK_A_PORT")?;
        assert_port_free(cfg.mock_b_port, "E2E_MOCK_B_PORT")?;
        let mock_a = start_mock(cfg.mock_a_port, "mockA", MOCK_KEY).await?;
        let mock_b = start_mock(cfg.mock_b_port, "mockB", MOCK_KEY).await?;
        let recorder = start_recorder().await?;
        let base = format!("http://127.0.0.1:{}", cfg.port);
        let extra = vec![
            (
                "GATEWAY_CORS_ORIGINS".to_string(),
                format!("{CORS_ORIGIN},{CORS_SECOND_ORIGIN}"),
            ),
            ("METRICS_TOKEN".to_string(), METRICS_TOKEN.to_string()),
        ];
        let (mut child, logs) = spawn_server(&binary, &data_dir, cfg.port, &extra).await?;
        if let Err(error) = wait_for_ready(
            &format!("{base}/health"),
            &mut child,
            &logs,
            "server",
            30_000,
        )
        .await
        {
            let _ = child.kill().await;
            return Err(error);
        }
        Ok(Harness {
            base,
            port: cfg.port,
            mock_a,
            mock_b,
            mock_a_port: cfg.mock_a_port,
            mock_b_port: cfg.mock_b_port,
            recorder,
            data_dir,
            okr_bin: binary,
            logs,
            cookie: Mutex::new(String::new()),
            gateway_key: Mutex::new(String::new()),
            password: Mutex::new(DEFAULT_PASSWORD.to_string()),
            server: Mutex::new(Some(child)),
            round_robin_served: Mutex::new((0, 0)),
        })
    }

    pub fn mock_a_url(&self) -> String {
        self.mock_a.base()
    }
    pub fn mock_b_url(&self) -> String {
        self.mock_b.base()
    }
    pub fn cookie(&self) -> String {
        self.cookie.lock().unwrap().clone()
    }
    pub fn set_cookie(&self, cookie: String) {
        *self.cookie.lock().unwrap() = cookie;
    }
    pub fn api_key(&self) -> String {
        self.gateway_key.lock().unwrap().clone()
    }
    pub fn set_api_key(&self, key: String) {
        *self.gateway_key.lock().unwrap() = key;
    }
    pub fn current_password(&self) -> String {
        self.password.lock().unwrap().clone()
    }
    pub fn set_password(&self, password: &str) {
        *self.password.lock().unwrap() = password.to_string();
    }
    pub fn set_round_robin_served(&self, a: u64, b: u64) {
        *self.round_robin_served.lock().unwrap() = (a, b);
    }
    pub fn round_robin_served(&self) -> (u64, u64) {
        *self.round_robin_served.lock().unwrap()
    }
    pub fn server_logs(&self) -> String {
        self.logs.tail(4_000)
    }

    /* ----------------------------------------------------------- admin API */

    pub async fn admin_raw(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        auth: bool,
        headers: &[(&str, &str)],
    ) -> Res<HttpResponse> {
        let mut owned: Vec<(String, String)> = Vec::new();
        let bytes = match body {
            Some(body) => {
                owned.push(("content-type".into(), "application/json".into()));
                Some(serde_json::to_vec(body)?)
            }
            None => None,
        };
        if auth {
            let cookie = self.cookie();
            if !cookie.is_empty() {
                owned.push(("cookie".into(), cookie));
            }
        }
        for (name, value) in headers {
            owned.push((name.to_string(), value.to_string()));
        }
        let refs: Vec<(&str, &str)> = owned
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        http::send(
            method,
            &format!("{}/admin/api{path}", self.base),
            &refs,
            bytes,
            None,
        )
        .await
    }

    pub async fn admin_json(&self, method: &str, path: &str, body: Option<&Value>) -> Res<Value> {
        let response = self.admin_raw(method, path, body, true, &[]).await?;
        let text = response.text();
        if !response.ok() {
            return Err(format!(
                "{path} → HTTP {}: {}",
                response.status,
                text.chars().take(400).collect::<String>()
            )
            .into());
        }
        if text.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_str(&text).map_err(|e| {
            format!(
                "{path}: invalid JSON ({e}): {}",
                text.chars().take(200).collect::<String>()
            )
            .into()
        })
    }

    pub async fn get(&self, path: &str) -> Res<Value> {
        self.admin_json("GET", path, None).await
    }
    pub async fn post(&self, path: &str, body: Value) -> Res<Value> {
        self.admin_json("POST", path, Some(&body)).await
    }
    pub async fn patch(&self, path: &str, body: Value) -> Res<Value> {
        self.admin_json("PATCH", path, Some(&body)).await
    }
    pub async fn delete(&self, path: &str) -> Res<Value> {
        self.admin_json("DELETE", path, None).await
    }
    pub async fn admin_resp(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Res<HttpResponse> {
        self.admin_raw(method, path, body.as_ref(), true, &[]).await
    }
    pub async fn admin_resp_headers(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        headers: &[(&str, &str)],
    ) -> Res<HttpResponse> {
        self.admin_raw(method, path, body.as_ref(), true, headers)
            .await
    }

    /// POSTs the password to /admin/api/login without touching the stored session cookie.
    pub async fn login_fresh(&self, password: &str) -> Res<HttpResponse> {
        self.admin_raw(
            "POST",
            "/login",
            Some(&json!({"password": password})),
            false,
            &[],
        )
        .await
    }

    /// POSTs the password to /admin/api/login and stores the session cookie on success.
    pub async fn login(&self, password: &str) -> Res<HttpResponse> {
        let response = self.login_fresh(password).await?;
        if response.ok() {
            if let Ok(cookie) = http::extract_cookie(response.header("set-cookie").as_deref()) {
                self.set_cookie(cookie);
            }
        }
        Ok(response)
    }

    /* --------------------------------------------------------- gateway API */

    pub async fn gateway_headers(
        &self,
        path: &str,
        key: Option<&str>,
        body: &Value,
        headers: &[(&str, &str)],
    ) -> Res<HttpResponse> {
        let mut owned: Vec<(String, String)> =
            vec![("content-type".into(), "application/json".into())];
        if let Some(key) = key {
            owned.push(("authorization".into(), format!("Bearer {key}")));
        }
        for (name, value) in headers {
            owned.push((name.to_string(), value.to_string()));
        }
        let refs: Vec<(&str, &str)> = owned
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        http::send(
            "POST",
            &format!("{}{path}", self.base),
            &refs,
            Some(serde_json::to_vec(body)?),
            None,
        )
        .await
    }

    pub async fn gateway(&self, path: &str, body: Value) -> Res<HttpResponse> {
        let key = self.api_key();
        self.gateway_headers(path, Some(&key), &body, &[]).await
    }

    pub async fn gateway_key(
        &self,
        path: &str,
        key: Option<&str>,
        body: Value,
    ) -> Res<HttpResponse> {
        self.gateway_headers(path, key, &body, &[]).await
    }

    /// Raw (not re-serialized) body, content-type JSON, only the caller's headers.
    pub async fn gateway_raw(
        &self,
        path: &str,
        body: &str,
        headers: &[(&str, &str)],
    ) -> Res<HttpResponse> {
        let mut owned: Vec<(String, String)> =
            vec![("content-type".into(), "application/json".into())];
        for (name, value) in headers {
            owned.push((name.to_string(), value.to_string()));
        }
        let refs: Vec<(&str, &str)> = owned
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        http::send(
            "POST",
            &format!("{}{path}", self.base),
            &refs,
            Some(body.as_bytes().to_vec()),
            None,
        )
        .await
    }

    pub async fn gateway_request(
        &self,
        method: &str,
        path: &str,
        body: Option<Vec<u8>>,
        headers: &[(&str, &str)],
    ) -> Res<HttpResponse> {
        http::send(method, &format!("{}{path}", self.base), headers, body, None).await
    }

    pub async fn http_get(&self, path: &str, headers: &[(&str, &str)]) -> Res<HttpResponse> {
        http::send("GET", &format!("{}{path}", self.base), headers, None, None).await
    }

    /* -------------------------------------------------------- mock control */

    fn mock_origin(&self, which: char) -> String {
        match which {
            'a' => self.mock_a.origin(),
            _ => self.mock_b.origin(),
        }
    }
    pub async fn mock_control(&self, which: char, body: Value) -> Res<Value> {
        let response = http::post_json(
            &format!("{}/__control", self.mock_origin(which)),
            &body,
            &[],
        )
        .await?;
        require(
            response.ok(),
            format!("mock {which} control failed: {}", response.status),
        )?;
        response.json()
    }
    pub async fn mock_reset(&self, which: char) -> Res<()> {
        self.mock_control(which, json!({"reset": true})).await?;
        Ok(())
    }
    pub async fn mock_stats(&self, which: char) -> Res<MockStats> {
        let response = http::get(&format!("{}/__stats", self.mock_origin(which)), &[]).await?;
        require(
            response.ok(),
            format!("mock {which} stats failed: {}", response.status),
        )?;
        let body = response.json()?;
        Ok(MockStats {
            served: body["served"].as_u64().unwrap_or(0),
            total: body["total"].as_u64().unwrap_or(0),
        })
    }
    pub async fn mock_anthropic_version(&self, which: char) -> Res<Option<String>> {
        let response = http::get(&format!("{}/__stats", self.mock_origin(which)), &[]).await?;
        let body = response.json()?;
        Ok(body["anthropicVersion"].as_str().map(str::to_string))
    }

    /* -------------------------------------------------------------- logs */

    pub async fn log_total(&self) -> Res<u64> {
        let body = self.get("/logs?limit=1").await?;
        Ok(body["total"].as_u64().unwrap_or(0))
    }
    pub async fn wait_for_log_total(&self, expected: u64, timeout_ms: u64) -> Res<u64> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let last = self.log_total().await?;
            if last >= expected || Instant::now() >= deadline {
                return Ok(last);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
    pub async fn wait_for_log_total_stable(&self, expected: u64, settle_ms: u64) -> Res<u64> {
        let reached = self.wait_for_log_total(expected, 5_000).await?;
        if reached != expected {
            return Ok(reached);
        }
        tokio::time::sleep(Duration::from_millis(settle_ms)).await;
        self.log_total().await
    }
    pub async fn find_log_by_user_agent(
        &self,
        marker: &str,
        timeout_ms: u64,
    ) -> Res<Option<Value>> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let body = self.get("/logs?limit=10").await?;
            if let Some(logs) = body["logs"].as_array() {
                if let Some(row) = logs
                    .iter()
                    .find(|log| log["userAgent"].as_str() == Some(marker))
                {
                    return Ok(Some(row.clone()));
                }
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }
    pub async fn find_log_by_id(&self, id: &str, timeout_ms: u64) -> Res<Option<Value>> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            let response = self
                .admin_raw("GET", &format!("/logs/{id}"), None, true, &[])
                .await?;
            if response.ok() {
                let body = response.json()?;
                return Ok(Some(body["log"].clone()));
            }
            if Instant::now() >= deadline {
                return Ok(None);
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }
    pub async fn wait_until<F: FnMut() -> bool>(
        &self,
        mut condition: F,
        label: &str,
        timeout_ms: u64,
    ) -> Res<()> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        while !condition() {
            if Instant::now() > deadline {
                return Err(format!("timed out waiting for {label}").into());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Ok(())
    }

    /* --------------------------------------------------- provider helpers */

    pub async fn provider_state(&self, id: &str) -> Res<Value> {
        let body = self.get("/providers").await?;
        let providers = body["providers"].as_array().cloned().unwrap_or_default();
        providers
            .into_iter()
            .find(|provider| provider["id"].as_str() == Some(id))
            .ok_or_else(|| format!("provider {id} not found").into())
    }

    /// Enables only `ids`, returning the previous enabled flags for restore_providers.
    pub async fn only_providers(&self, ids: &[&str]) -> Res<Vec<(String, bool)>> {
        let body = self.get("/providers").await?;
        let providers = body["providers"].as_array().cloned().unwrap_or_default();
        let snapshot: Vec<(String, bool)> = providers
            .iter()
            .map(|provider| {
                (
                    provider["id"].as_str().unwrap_or("").to_string(),
                    provider["enabled"].as_bool().unwrap_or(false),
                )
            })
            .collect();
        for (id, enabled) in &snapshot {
            let want = ids.contains(&id.as_str());
            if *enabled != want {
                self.patch(&format!("/providers/{id}"), json!({"enabled": want}))
                    .await?;
            }
        }
        Ok(snapshot)
    }

    pub async fn restore_providers(&self, snapshot: &[(String, bool)]) -> Res<()> {
        for (id, enabled) in snapshot {
            self.patch(&format!("/providers/{id}"), json!({"enabled": *enabled}))
                .await?;
        }
        Ok(())
    }

    pub async fn add_recorder_provider(&self, id: &str, base_url: Option<&str>) -> Res<()> {
        let base = base_url
            .map(str::to_string)
            .unwrap_or_else(|| self.recorder.base.clone());
        self.post(
            "/providers",
            json!({
                "id": id,
                "name": format!("Recorder {id}"),
                "baseUrl": base,
                "apiKey": MOCK_KEY,
                "enabled": true,
                "priority": 0
            }),
        )
        .await?;
        Ok(())
    }

    pub async fn delete_provider_ignore(&self, id: &str) {
        let _ = self
            .admin_raw("DELETE", &format!("/providers/{id}"), None, true, &[])
            .await;
    }

    /* ------------------------------------------------------ alt servers */

    async fn spawn_alt(
        &self,
        data_dir: PathBuf,
        owns_dir: bool,
        env: &[(&str, &str)],
    ) -> Res<AltServer> {
        let port = match config::optional_port_from_env("E2E_ALT_PORT")? {
            Some(port) => port,
            None => free_port()?,
        };
        let mut extra: Vec<(String, String)> = vec![(
            "PROVIDER_ALLOW_PRIVATE_HOSTS".to_string(),
            "false".to_string(),
        )];
        for (key, value) in env {
            extra.push((key.to_string(), value.to_string()));
        }
        let (mut child, logs) = spawn_server(&self.okr_bin, &data_dir, port, &extra).await?;
        let base = format!("http://127.0.0.1:{port}");
        if let Err(error) = wait_for_ready(
            &format!("{base}/health"),
            &mut child,
            &logs,
            &format!("alt server on {port}"),
            30_000,
        )
        .await
        {
            let _ = child.kill().await;
            if owns_dir {
                let _ = std::fs::remove_dir_all(&data_dir);
            }
            return Err(error);
        }
        Ok(AltServer {
            base,
            port,
            data_dir,
            owns_dir,
            child: Some(child),
        })
    }

    /// Boots a throw-away server with a fresh DATA_DIR and PROVIDER_ALLOW_PRIVATE_HOSTS=false.
    pub async fn start_alt(&self, env: &[(&str, &str)]) -> Res<AltServer> {
        let data_dir = create_temp_dir("okr-e2e-alt")?;
        self.spawn_alt(data_dir, true, env).await
    }

    /// Boots a second server against the main harness DATA_DIR (SSRF stored-row checks).
    pub async fn start_secondary(&self, env: &[(&str, &str)]) -> Res<AltServer> {
        self.spawn_alt(self.data_dir.clone(), false, env).await
    }

    pub async fn expect_boot_failure(&self, env: &[(&str, &str)]) -> Res<(Option<i32>, String)> {
        let data_dir = create_temp_dir("okr-e2e-badcfg")?;
        let port = free_port()?;
        let extra: Vec<(String, String)> = env
            .iter()
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect();
        let (mut child, logs) = spawn_server(&self.okr_bin, &data_dir, port, &extra).await?;
        let code = match tokio::time::timeout(Duration::from_secs(10), child.wait()).await {
            Ok(Ok(status)) => status.code(),
            _ => {
                let _ = child.kill().await;
                let _ = child.wait().await;
                None
            }
        };
        tokio::time::sleep(Duration::from_millis(120)).await;
        let output = logs.text();
        let _ = std::fs::remove_dir_all(&data_dir);
        Ok((code, output))
    }

    /* ---------------------------------------------------------- SSE feed */

    /// Subscribes to /admin/api/events and resolves after the first frame arrived.
    pub async fn open_event_feed(&self) -> Res<SseFeed> {
        let cookie = self.cookie();
        let response = http::client()
            .get(format!("{}/admin/api/events", self.base))
            .header("cookie", cookie)
            .send()
            .await
            .map_err(|e| format!("events request failed: {e}"))?;
        require(
            response.status().is_success(),
            format!("events endpoint returned {}", response.status().as_u16()),
        )?;
        let events: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
        let sink = events.clone();
        let handle = tokio::spawn(async move {
            let mut stream = response.bytes_stream();
            let mut buffer = String::new();
            while let Some(chunk) = stream.next().await {
                let Ok(chunk) = chunk else { break };
                buffer.push_str(&String::from_utf8_lossy(&chunk));
                while let Some(index) = buffer.find("\n\n") {
                    let block = buffer[..index].to_string();
                    buffer.drain(..index + 2);
                    let event = block
                        .lines()
                        .find(|line| line.starts_with("event:"))
                        .map(|line| line[6..].trim().to_string());
                    let data = block
                        .lines()
                        .find(|line| line.starts_with("data:"))
                        .map(|line| line[5..].trim().to_string());
                    if let (Some(event), Some(data)) = (event, data) {
                        if let Ok(value) = serde_json::from_str::<Value>(&data) {
                            if let Ok(mut sink) = sink.lock() {
                                sink.push((event, value));
                            }
                        }
                    }
                }
            }
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if !events
                .lock()
                .map(|events| events.is_empty())
                .unwrap_or(true)
            {
                break;
            }
            if Instant::now() >= deadline {
                handle.abort();
                return Err(
                    "events stream did not deliver its first frame within the readiness deadline"
                        .into(),
                );
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        Ok(SseFeed { events, handle })
    }

    /* ------------------------------------------------------ raw aborts */

    async fn raw_post_head(
        &self,
        path: &str,
        payload: &[u8],
        marker: &str,
        key: &str,
    ) -> Res<tokio::net::TcpStream> {
        let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", self.port)).await?;
        let head = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nAuthorization: Bearer {key}\r\nUser-Agent: {marker}\r\nConnection: close\r\n\r\n",
            self.port,
            payload.len()
        );
        stream.write_all(head.as_bytes()).await?;
        stream.write_all(payload).await?;
        stream.flush().await?;
        Ok(stream)
    }

    /// Opens a streaming request and destroys the socket after the first response byte.
    pub async fn abort_stream_after_first_byte(
        &self,
        body: &Value,
        marker: &str,
        key: &str,
    ) -> Res<()> {
        let payload = serde_json::to_vec(body)?;
        let mut stream = self
            .raw_post_head("/v1/chat/completions", &payload, marker, key)
            .await?;
        let mut buf = [0u8; 2048];
        let _ = stream.read(&mut buf).await;
        drop(stream);
        Ok(())
    }

    /// Opens a buffered request and destroys the socket while the upstream body is read.
    pub async fn abort_buffered_request(
        &self,
        path: &str,
        body: &Value,
        marker: &str,
        key: &str,
        after_ms: u64,
    ) -> Res<()> {
        let payload = serde_json::to_vec(body)?;
        let stream = self.raw_post_head(path, &payload, marker, key).await?;
        tokio::time::sleep(Duration::from_millis(after_ms)).await;
        drop(stream);
        Ok(())
    }

    pub async fn shutdown(&self) {
        let child = { self.server.lock().unwrap().take() };
        if let Some(mut child) = child {
            let _ = child.kill().await;
            let _ = child.wait().await;
        }
        self.mock_a.shutdown().await;
        self.mock_b.shutdown().await;
        self.recorder.shutdown().await;
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        if let Ok(mut server) = self.server.lock() {
            if let Some(child) = server.as_mut() {
                let _ = child.start_kill();
            }
        }
        let _ = std::fs::remove_dir_all(&self.data_dir);
    }
}

/// Minimal `headers`-style lookup used by assertions on HttpResponse headers.
pub fn header_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .map(|value| value.to_str().unwrap_or_default().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repo_root_contains_workspace_manifest() {
        let root = repo_root();
        assert!(
            root.join("Cargo.toml").is_file(),
            "repo root = {}",
            root.display()
        );
        assert!(root.join("docs").join("SPEC.md").is_file());
    }

    #[test]
    fn free_port_is_bindable() {
        let port = free_port().unwrap();
        let listener = std::net::TcpListener::bind(("127.0.0.1", port));
        assert!(listener.is_ok());
    }

    #[test]
    fn assert_port_free_rejects_a_bound_port() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let error = assert_port_free(port, "E2E_PORT").unwrap_err().to_string();
        assert!(error.contains(&format!("port {port} is already in use")));
        assert!(error.contains("E2E_PORT"));
    }

    #[test]
    fn temp_dirs_are_unique_and_removable() {
        let first = create_temp_dir("okr-e2e-test").unwrap();
        let second = create_temp_dir("okr-e2e-test").unwrap();
        assert_ne!(first, second);
        assert!(first.is_dir());
        std::fs::remove_dir_all(&first).unwrap();
        std::fs::remove_dir_all(&second).unwrap();
    }

    #[test]
    fn child_logs_tail_respects_char_boundaries() {
        let logs = ChildLogs::new();
        logs.buf
            .lock()
            .unwrap()
            .push_str("boot failed: nhà cung cấp không khả dụng — 提供者失敗");
        assert_eq!(logs.tail(4), "敗");
        assert_eq!(logs.tail(7), "失敗");
        for limit in 0..=logs.text().len() {
            let tail = logs.tail(limit);
            assert!(tail.len() <= limit);
        }
    }
}
