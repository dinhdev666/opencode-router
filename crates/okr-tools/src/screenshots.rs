use crate::harness::{
    assert_port_free, harness_env, parse_port, resolve_e2e_bin, resolve_okr_bin, sleep_ms,
    stop_child, wait_for_http_ok, ChildLogs, TempDir,
};
use base64::Engine as _;
use serde::Serialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::OwnedWriteHalf;
use tokio::net::TcpStream;
use tokio::process::Command;

static RANDOM_SEED: AtomicU64 = AtomicU64::new(0x9e3779b97f4a7c15);

const DEFAULT_CHROME: &str = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

#[derive(Debug, Clone)]
pub struct ScreenshotOptions {
    pub root: PathBuf,
    pub out: PathBuf,
    pub port: u16,
    pub mock_port: u16,
    pub cdp_port: u16,
    pub strict: bool,
    pub bin: Option<PathBuf>,
}

impl Default for ScreenshotOptions {
    fn default() -> Self {
        Self {
            root: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            out: PathBuf::from("./tmp/screenshots"),
            port: 20193,
            mock_port: 20192,
            cdp_port: 9333,
            strict: false,
            bin: None,
        }
    }
}

pub const SHOT_LIST: [(&str, &str, &str); 8] = [
    ("/dashboard/overview", "overview", "dark"),
    ("/dashboard/keys", "keys", "dark"),
    ("/dashboard/providers", "providers", "dark"),
    ("/dashboard/models", "models", "dark"),
    ("/dashboard/logs", "logs", "dark"),
    ("/dashboard/settings", "settings", "dark"),
    ("/dashboard/overview", "overview-light", "light"),
    ("/dashboard/logs", "logs-light", "light"),
];

pub fn expected_content(name: &str) -> &'static [&'static str] {
    match name {
        "overview" => &["Overview", "Requests", "Local Demo Provider"],
        "keys" => &["production-app", "staging-app"],
        "providers" => &["Local Demo Provider", "Backup Provider"],
        "models" => &["opencode/flint-40b-free", "opencode/hy4-flash-free"],
        "logs" => &["chat", "responses", "messages"],
        "settings" => &["Settings", "Rotation"],
        "overview-light" => &["Overview", "Requests"],
        "logs-light" => &["chat", "responses", "messages"],
        _ => &[],
    }
}

/// True when `--version` output looks like a Chromium browser.
pub fn is_chrome_version_output(text: &str) -> bool {
    regex::Regex::new(r"(?i)(chrome|chromium|edg)[a-z-]*[/ ]v?[0-9]+")
        .map(|re| re.is_match(text))
        .unwrap_or(false)
}

fn chrome_version(binary: &str, timeout_ms: u64) -> Option<String> {
    use std::io::Read;
    let mut child = std::process::Command::new(binary)
        .arg("--version")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .ok()?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return None,
        }
    };
    if !status.success() {
        return None;
    }
    let mut output = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let mut bytes = Vec::new();
        let _ = stdout.read_to_end(&mut bytes);
        output.push_str(&String::from_utf8_lossy(&bytes));
    }
    if let Some(mut stderr) = child.stderr.take() {
        let mut bytes = Vec::new();
        let _ = stderr.read_to_end(&mut bytes);
        output.push_str(&String::from_utf8_lossy(&bytes));
    }
    let output = output.trim().to_string();
    if is_chrome_version_output(&output) {
        Some(output)
    } else {
        None
    }
}

/// Verifies a Chrome binary is usable; returns Ok(false) for a non-strict SKIP.
pub async fn ensure_chrome(chrome_path: &str, strict: bool) -> Result<bool, String> {
    let path = Path::new(chrome_path);
    let mut problem = String::new();
    match std::fs::metadata(path) {
        Err(err) => problem = format!("is not usable ({err})"),
        Ok(info) => {
            if !info.is_file() {
                problem = "is not a regular file".to_string();
            } else {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if info.permissions().mode() & 0o111 == 0 {
                        problem = "is not usable (permission denied)".to_string();
                    }
                }
                if problem.is_empty() && chrome_version(chrome_path, 10_000).is_none() {
                    problem =
                        "is not a Chromium browser (--version did not identify one)".to_string();
                }
            }
        }
    }
    if problem.is_empty() {
        return Ok(true);
    }
    let message = format!("Chrome unusable at {chrome_path}: {problem}");
    if strict {
        return Err(format!("{message}; --strict refuses to skip the UI check"));
    }
    println!("SKIP  {message}");
    Ok(false)
}

/* ------------------------------------------------------------------ CDP client */

fn random_bytes(count: usize) -> Vec<u8> {
    let mut seed = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
        ^ (std::process::id() as u64) << 32
        ^ RANDOM_SEED.fetch_add(0x9e3779b97f4a7c15, Ordering::Relaxed);
    let mut bytes = Vec::with_capacity(count);
    for _ in 0..count {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        bytes.push((seed & 0xff) as u8);
    }
    bytes
}

fn build_client_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(payload.len() + 14);
    frame.push(0x80 | (opcode & 0x0f));
    let masked_bit = 0x80u8;
    if payload.len() < 126 {
        frame.push(masked_bit | payload.len() as u8);
    } else if payload.len() <= 65535 {
        frame.push(masked_bit | 126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(masked_bit | 127);
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    let mask = random_bytes(4);
    frame.extend_from_slice(&mask);
    for (index, byte) in payload.iter().enumerate() {
        frame.push(byte ^ mask[index % 4]);
    }
    frame
}

async fn write_frame(
    writer: &Arc<tokio::sync::Mutex<OwnedWriteHalf>>,
    opcode: u8,
    payload: &[u8],
) -> Result<(), String> {
    let frame = build_client_frame(opcode, payload);
    let mut guard = writer.lock().await;
    guard
        .write_all(&frame)
        .await
        .map_err(|err| format!("CDP socket write failed: {err}"))?;
    guard
        .flush()
        .await
        .map_err(|err| format!("CDP socket flush failed: {err}"))
}

async fn read_frame(
    reader: &mut tokio::net::tcp::OwnedReadHalf,
) -> Result<(bool, u8, Vec<u8>), String> {
    let mut header = [0u8; 2];
    reader
        .read_exact(&mut header)
        .await
        .map_err(|err| format!("CDP socket read failed: {err}"))?;
    let fin = header[0] & 0x80 != 0;
    let opcode = header[0] & 0x0f;
    let masked = header[1] & 0x80 != 0;
    let mut length = (header[1] & 0x7f) as u64;
    if length == 126 {
        let mut ext = [0u8; 2];
        reader
            .read_exact(&mut ext)
            .await
            .map_err(|e| e.to_string())?;
        length = u16::from_be_bytes(ext) as u64;
    } else if length == 127 {
        let mut ext = [0u8; 8];
        reader
            .read_exact(&mut ext)
            .await
            .map_err(|e| e.to_string())?;
        length = u64::from_be_bytes(ext);
    }
    let mut mask = [0u8; 4];
    if masked {
        reader
            .read_exact(&mut mask)
            .await
            .map_err(|e| e.to_string())?;
    }
    let mut payload = vec![0u8; length as usize];
    reader
        .read_exact(&mut payload)
        .await
        .map_err(|e| e.to_string())?;
    if masked {
        for (index, byte) in payload.iter_mut().enumerate() {
            *byte ^= mask[index % 4];
        }
    }
    Ok((fin, opcode, payload))
}

struct Cdp {
    writer: Arc<tokio::sync::Mutex<OwnedWriteHalf>>,
    incoming: tokio::sync::mpsc::UnboundedReceiver<Value>,
    next_id: u64,
    console_errors: Arc<Mutex<Vec<String>>>,
}

impl Cdp {
    async fn attach(
        port: u16,
        child: &mut tokio::process::Child,
        logs: &ChildLogs,
    ) -> Result<Self, String> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|err| format!("could not build HTTP client: {err}"))?;
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut ws_url: Option<String> = None;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = child.try_wait() {
                return Err(format!(
                    "Chrome exited (code={:?}) before CDP on port {port} became ready\n{}",
                    status.code(),
                    logs.tail(2_000)
                ));
            }
            if let Ok(response) = client
                .get(format!("http://127.0.0.1:{port}/json/list"))
                .send()
                .await
            {
                if let Ok(list) = response.json::<Value>().await {
                    if let Some(entries) = list.as_array() {
                        for entry in entries {
                            if entry.get("type").and_then(|v| v.as_str()) == Some("page") {
                                if let Some(url) =
                                    entry.get("webSocketDebuggerUrl").and_then(|v| v.as_str())
                                {
                                    ws_url = Some(url.to_string());
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            if ws_url.is_some() {
                break;
            }
            sleep_ms(200).await;
        }
        let Some(ws_url) = ws_url else {
            return Err("could not find a Chrome page target".to_string());
        };
        let rest = ws_url.strip_prefix("ws://").unwrap_or(&ws_url);
        let (authority, path) = match rest.find('/') {
            Some(index) => (&rest[..index], &rest[index..]),
            None => (rest, "/"),
        };
        let (host, port_part) = authority.rsplit_once(':').unwrap_or((authority, "80"));
        let port_number: u16 = port_part.parse().unwrap_or(80);
        let mut stream = TcpStream::connect((host, port_number))
            .await
            .map_err(|err| format!("CDP socket connect failed: {err}"))?;
        let key = base64::engine::general_purpose::STANDARD.encode(random_bytes(16));
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: {authority}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        stream
            .write_all(request.as_bytes())
            .await
            .map_err(|err| format!("CDP handshake write failed: {err}"))?;
        let mut response = Vec::new();
        let mut byte = [0u8; 1];
        loop {
            stream
                .read_exact(&mut byte)
                .await
                .map_err(|err| format!("CDP handshake read failed: {err}"))?;
            response.push(byte[0]);
            if response.ends_with(b"\r\n\r\n") {
                break;
            }
            if response.len() > 8192 {
                return Err("CDP handshake response too large".to_string());
            }
        }
        let response_text = String::from_utf8_lossy(&response);
        if !response_text.starts_with("HTTP/1.1 101") {
            return Err(format!(
                "CDP handshake rejected: {}",
                response_text.lines().next().unwrap_or("")
            ));
        }
        let (mut reader, write_half) = stream.into_split();
        let writer = Arc::new(tokio::sync::Mutex::new(write_half));
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
        let reader_writer = writer.clone();
        tokio::spawn(async move {
            let mut fragments: Vec<u8> = Vec::new();
            while let Ok((fin, opcode, payload)) = read_frame(&mut reader).await {
                match opcode {
                    0x1 | 0x2 => {
                        if fin {
                            if let Ok(text) = String::from_utf8(payload) {
                                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                                    let _ = tx.send(value);
                                }
                            }
                        } else {
                            fragments = payload;
                        }
                    }
                    0x0 => {
                        fragments.extend_from_slice(&payload);
                        if fin {
                            if let Ok(text) = String::from_utf8(std::mem::take(&mut fragments)) {
                                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                                    let _ = tx.send(value);
                                }
                            }
                        }
                    }
                    0x8 => break,
                    0x9 => {
                        let _ = write_frame(&reader_writer, 0xA, &payload).await;
                    }
                    _ => {}
                }
            }
        });
        Ok(Cdp {
            writer,
            incoming: rx,
            next_id: 1,
            console_errors: Arc::new(Mutex::new(Vec::new())),
        })
    }

    fn handle_event(&self, value: &Value) {
        let Some(method) = value.get("method").and_then(|v| v.as_str()) else {
            return;
        };
        let params = value.get("params");
        match method {
            "Runtime.exceptionThrown" => {
                let details = params.and_then(|p| p.get("exceptionDetails"));
                let description = details
                    .and_then(|d| d.pointer("/exception/description"))
                    .and_then(|v| v.as_str())
                    .or_else(|| details.and_then(|d| d.get("text")).and_then(|v| v.as_str()))
                    .unwrap_or("unknown exception")
                    .to_string();
                if let Ok(mut guard) = self.console_errors.lock() {
                    guard.push(description);
                }
            }
            "Runtime.consoleAPICalled" => {
                let call_type = params.and_then(|p| p.get("type")).and_then(|v| v.as_str());
                if call_type == Some("error") {
                    let args = params
                        .and_then(|p| p.get("args"))
                        .and_then(|v| v.as_array())
                        .map(|args| {
                            args.iter()
                                .map(|arg| {
                                    if let Some(value) = arg.get("value") {
                                        match value {
                                            Value::String(text) => text.clone(),
                                            other => other.to_string(),
                                        }
                                    } else {
                                        arg.get("description")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .to_string()
                                    }
                                })
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .unwrap_or_else(|| "console.error".to_string());
                    if let Ok(mut guard) = self.console_errors.lock() {
                        guard.push(args);
                    }
                }
            }
            _ => {}
        }
    }

    async fn send(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let message = json!({ "id": id, "method": method, "params": params });
        write_frame(&self.writer, 0x1, message.to_string().as_bytes()).await?;
        loop {
            let Some(value) = self.incoming.recv().await else {
                return Err("CDP connection closed".to_string());
            };
            if let Some(reply_id) = value.get("id").and_then(|v| v.as_u64()) {
                if reply_id == id {
                    if let Some(error) = value.get("error") {
                        let message = error
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("CDP error")
                            .to_string();
                        return Err(message);
                    }
                    return Ok(value.get("result").cloned().unwrap_or(Value::Null));
                }
                continue;
            }
            self.handle_event(&value);
        }
    }

    async fn evaluate(
        &mut self,
        expression: &str,
        return_by_value: bool,
        await_promise: bool,
    ) -> Result<Value, String> {
        let result = self
            .send(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "returnByValue": return_by_value,
                    "awaitPromise": await_promise
                }),
            )
            .await?;
        if let Some(exception) = result.get("exceptionDetails") {
            let description = exception
                .pointer("/exception/description")
                .and_then(|v| v.as_str())
                .or_else(|| exception.get("text").and_then(|v| v.as_str()))
                .unwrap_or("evaluation failed");
            return Err(format!("Runtime.evaluate failed: {description}"));
        }
        Ok(result
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    async fn navigate(&mut self, url: &str) -> Result<(), String> {
        self.send("Page.navigate", json!({ "url": url })).await?;
        sleep_ms(1400).await;
        Ok(())
    }

    async fn set_theme(&mut self, theme: &str) -> Result<(), String> {
        let expression = format!(
            r#"localStorage.setItem('okr-theme','{theme}'); document.documentElement.classList.toggle('dark', '{theme}' === 'dark');"#
        );
        self.evaluate(&expression, false, false).await?;
        Ok(())
    }

    async fn capture(&mut self, file: &Path) -> Result<(), String> {
        let metrics = self.send("Page.getLayoutMetrics", json!({})).await?;
        let width = metrics
            .pointer("/cssContentSize/width")
            .and_then(|v| v.as_f64())
            .unwrap_or(1680.0)
            .min(1680.0);
        let height = metrics
            .pointer("/cssContentSize/height")
            .and_then(|v| v.as_f64())
            .unwrap_or(1050.0)
            .min(3200.0);
        let shot = self
            .send(
                "Page.captureScreenshot",
                json!({
                    "format": "png",
                    "captureBeyondViewport": true,
                    "clip": { "x": 0, "y": 0, "width": width, "height": height, "scale": 1 }
                }),
            )
            .await?;
        let data = shot.get("data").and_then(|v| v.as_str()).unwrap_or("");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .map_err(|err| format!("invalid screenshot base64: {err}"))?;
        std::fs::write(file, bytes).map_err(|err| format!("cannot write {}: {err}", file.display()))
    }
}

/* --------------------------------------------------------------------- seeding */

struct AdminSeed {
    client: reqwest::Client,
    base: String,
    cookie: String,
}

impl AdminSeed {
    async fn gateway(
        &self,
        gateway_key: &str,
        path: &str,
        body: &Value,
    ) -> Result<reqwest::Response, String> {
        let url = format!("{}{path}", self.base);
        self.client
            .post(&url)
            .timeout(Duration::from_secs(60))
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {gateway_key}"))
            .body(serde_json::to_string(body).unwrap_or_default())
            .send()
            .await
            .map_err(|err| format!("POST {url} — {err}"))
    }

    async fn admin(
        &self,
        path: &str,
        method: &str,
        body: Option<&Value>,
        auth: bool,
    ) -> Result<reqwest::Response, String> {
        let url = format!("{}/admin/api{path}", self.base);
        let mut request = self
            .client
            .request(
                if method == "POST" {
                    reqwest::Method::POST
                } else {
                    reqwest::Method::GET
                },
                &url,
            )
            .timeout(Duration::from_secs(10));
        if body.is_some() {
            request = request.header("content-type", "application/json");
        }
        if auth && !self.cookie.is_empty() {
            request = request.header("cookie", &self.cookie);
        }
        if let Some(body) = body {
            request = request.body(serde_json::to_string(body).unwrap_or_default());
        }
        request.send().await.map_err(|err| format!("{path}: {err}"))
    }

    async fn admin_json(&self, path: &str, body: Option<&Value>) -> Result<Value, String> {
        let response = self
            .admin(
                path,
                if body.is_some() { "POST" } else { "GET" },
                body,
                true,
            )
            .await?;
        let status = response.status();
        let text = response.text().await.map_err(|err| err.to_string())?;
        if !status.is_success() {
            return Err(format!(
                "{path} → {}: {}",
                status.as_u16(),
                crate::harness::truncate_chars(&text, 200)
            ));
        }
        if text.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_str(&text).map_err(|err| format!("{path}: invalid JSON: {err}"))
    }
}

#[derive(Debug, Serialize)]
struct UiFinding {
    page: String,
    theme: String,
    missing: Vec<String>,
}

async fn spawn_child(
    bin: &Path,
    args: &[&str],
    env: Vec<(String, String)>,
    cwd: Option<&Path>,
) -> Result<(tokio::process::Child, ChildLogs), String> {
    let mut command = Command::new(bin);
    command
        .args(args)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(dir) = cwd {
        command.current_dir(dir);
    }
    let mut child = command
        .spawn()
        .map_err(|err| format!("could not start {}: {err}", bin.display()))?;
    let logs = ChildLogs::attach(&mut child);
    Ok((child, logs))
}

/// Runs the screenshot/CDP check; returns the process exit code.
pub async fn run_screenshots(options: &ScreenshotOptions) -> i32 {
    let chrome_path = std::env::var("CHROME_PATH").unwrap_or_else(|_| DEFAULT_CHROME.to_string());
    match ensure_chrome(&chrome_path, options.strict).await {
        Ok(false) => return 0,
        Ok(true) => {}
        Err(err) => {
            eprintln!("{err}");
            return 1;
        }
    }
    if let Err(err) = std::fs::create_dir_all(&options.out) {
        eprintln!(
            "screenshot run failed: cannot create {}: {err}",
            options.out.display()
        );
        return 1;
    }
    let data_dir = match TempDir::new("okr-shots-") {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("screenshot run failed: {err}");
            return 1;
        }
    };
    let profile = match TempDir::new("okr-chrome-") {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("screenshot run failed: {err}");
            return 1;
        }
    };
    let mut children: Vec<tokio::process::Child> = Vec::new();
    let outcome = run_inner(
        options,
        &chrome_path,
        data_dir.path(),
        profile.path(),
        &mut children,
    )
    .await;
    for child in children.iter_mut().rev() {
        stop_child(child, 4000).await;
    }
    match outcome {
        Ok(code) => code,
        Err(err) => {
            eprintln!("screenshot run failed: {err}");
            1
        }
    }
}

async fn run_inner(
    options: &ScreenshotOptions,
    chrome_path: &str,
    data_dir: &Path,
    profile: &Path,
    children: &mut Vec<tokio::process::Child>,
) -> Result<i32, String> {
    let Some(mock_bin) = resolve_e2e_bin(&options.root) else {
        return Err(format!(
            "okr-e2e binary not found under {}; build it with `cargo build -p okr-e2e --bin okr-e2e`",
            options.root.display()
        ));
    };
    let Some(okr_bin) = resolve_okr_bin(&options.root, options.bin.as_deref()) else {
        return Err(format!(
            "okr binary not found under {}; build it with `cargo xtask build`",
            options.root.display()
        ));
    };
    assert_port_free(options.port, "--port")?;
    assert_port_free(options.mock_port, "--mockPort")?;
    assert_port_free(options.cdp_port, "--cdpPort")?;
    let base = format!("http://127.0.0.1:{}", options.port);
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|err| format!("could not build HTTP client: {err}"))?;
    let mock_env = harness_env(&[
        ("MOCK_PORT", &options.mock_port.to_string()),
        ("MOCK_NAME", "demo"),
        ("MOCK_KEY", "sk-dummy-123"),
    ]);
    let (mock, mock_logs) =
        spawn_child(&mock_bin, &["mock-upstream"], mock_env, Some(data_dir)).await?;
    children.push(mock);
    wait_for_http_ok(
        &client,
        &format!("http://127.0.0.1:{}/__stats", options.mock_port),
        children.last_mut().expect("mock child was just pushed"),
        &mock_logs,
        Duration::from_secs(30),
        150,
    )
    .await?;
    let overrides = [
        ("PORT", options.port.to_string()),
        ("HOST", "127.0.0.1".to_string()),
        ("DATA_DIR", data_dir.to_string_lossy().to_string()),
        (
            "WEB_DIST_DIR",
            options
                .root
                .join("web")
                .join("dist")
                .to_string_lossy()
                .to_string(),
        ),
        ("LOG_LEVEL", "warn".to_string()),
        ("NODE_ENV", "production".to_string()),
        ("PROVIDER_ALLOW_PRIVATE_HOSTS", "true".to_string()),
    ];
    let env_overrides: Vec<(&str, &str)> = overrides
        .iter()
        .map(|(key, value)| (*key, value.as_str()))
        .collect();
    let (server, server_logs) =
        spawn_child(&okr_bin, &[], harness_env(&env_overrides), Some(data_dir)).await?;
    children.push(server);
    wait_for_http_ok(
        &client,
        &format!("{base}/health"),
        children.last_mut().expect("server child was just pushed"),
        &server_logs,
        Duration::from_secs(30),
        150,
    )
    .await?;

    /* seed demo data */
    let login = {
        let url = format!("{base}/admin/api/login");
        client
            .post(&url)
            .header("content-type", "application/json")
            .body(serde_json::to_string(&json!({ "password": "123456" })).unwrap_or_default())
            .send()
            .await
            .map_err(|err| format!("POST {url} — {err}"))?
    };
    let set_cookie = login
        .headers()
        .get("set-cookie")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let cookie = set_cookie.split(';').next().unwrap_or("").to_string();
    if cookie.is_empty() {
        return Err("login did not return a session cookie".to_string());
    }
    let seed = AdminSeed {
        client,
        base: base.clone(),
        cookie,
    };
    seed.admin_json(
        "/providers",
        Some(&json!({
            "id": "primary",
            "name": "Local Demo Provider",
            "baseUrl": format!("http://127.0.0.1:{}/v1", options.mock_port),
            "apiKey": "sk-dummy-123",
            "priority": 10
        })),
    )
    .await?;
    seed.admin_json(
        "/providers",
        Some(&json!({
            "id": "secondary",
            "name": "Backup Provider",
            "baseUrl": format!("http://127.0.0.1:{}/v1", options.mock_port),
            "apiKey": "sk-dummy-123",
            "priority": 20
        })),
    )
    .await?;
    seed.admin_json("/models/sync", Some(&json!({ "providerId": "primary" })))
        .await?;
    let keys = seed
        .admin_json("/keys", Some(&json!({ "name": "production-app" })))
        .await?;
    seed.admin_json("/keys", Some(&json!({ "name": "staging-app" })))
        .await?;
    let gateway_key = keys
        .get("plaintext")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    for index in 0..12 {
        let mut chat = json!({
            "model": "opencode/flint-40b-free",
            "messages": [{ "role": "user", "content": format!("ping {index}") }]
        });
        if index % 3 == 0 {
            chat["reasoning_effort"] = json!("high");
        }
        let _ = seed
            .gateway(&gateway_key, "/v1/chat/completions", &chat)
            .await?;
        if index % 3 == 0 {
            let _ = seed
                .gateway(
                    &gateway_key,
                    "/v1/responses",
                    &json!({ "model": "opencode/flint-40b-free", "input": format!("responses {index}") }),
                )
                .await?;
        }
        if index % 4 == 0 {
            let _ = seed
                .gateway(
                    &gateway_key,
                    "/v1/messages",
                    &json!({
                        "model": "opencode/flint-40b-free",
                        "max_tokens": 32,
                        "messages": [{ "role": "user", "content": format!("messages {index}") }]
                    }),
                )
                .await?;
        }
        if index == 5 {
            let _ = seed
                .gateway(
                    &gateway_key,
                    "/v1/chat/completions",
                    &json!({
                        "model": "missing/model",
                        "messages": [{ "role": "user", "content": "boom" }]
                    }),
                )
                .await?;
        }
    }

    /* headless chrome */
    let chrome_args = [
        "--headless=new".to_string(),
        "--disable-gpu".to_string(),
        "--hide-scrollbars".to_string(),
        "--no-first-run".to_string(),
        "--no-default-browser-check".to_string(),
        format!("--user-data-dir={}", profile.display()),
        format!("--remote-debugging-port={}", options.cdp_port),
        "about:blank".to_string(),
    ];
    let arg_refs: Vec<&str> = chrome_args.iter().map(|s| s.as_str()).collect();
    let (chrome, chrome_logs) =
        spawn_child(Path::new(chrome_path), &arg_refs, harness_env(&[]), None).await?;
    children.push(chrome);
    let mut cdp = Cdp::attach(
        options.cdp_port,
        children.last_mut().expect("chrome child was just pushed"),
        &chrome_logs,
    )
    .await?;
    cdp.send("Page.enable", json!({})).await?;
    cdp.send("Runtime.enable", json!({})).await?;
    cdp.send(
        "Emulation.setDeviceMetricsOverride",
        json!({ "width": 1680, "height": 1050, "deviceScaleFactor": 2, "mobile": false }),
    )
    .await?;

    // Capture the login page before authenticating.
    cdp.navigate(&format!("{base}/login")).await?;
    // localStorage is origin-scoped: set the theme after the first navigation, then
    // reload the login page so it paints with the stored theme.
    cdp.set_theme("dark").await?;
    cdp.navigate(&format!("{base}/login")).await?;
    {
        let file = options.out.join("login.png");
        cdp.capture(&file).await?;
        println!("SHOT  login → {}", file.display());
    }
    cdp.evaluate(
        "fetch('/admin/api/login',{method:'POST',headers:{'content-type':'application/json'},credentials:'include',body:JSON.stringify({password:'123456'})})",
        false,
        true,
    )
    .await?;
    cdp.navigate(&format!("{base}/dashboard/overview")).await?;

    let mut ui_findings: Vec<UiFinding> = Vec::new();
    for (path, name, theme) in SHOT_LIST {
        cdp.set_theme(theme).await?;
        cdp.navigate(&format!("{base}{path}")).await?;
        let text = cdp
            .evaluate("document.body.innerText", true, false)
            .await?
            .as_str()
            .unwrap_or("")
            .to_lowercase();
        let expected = expected_content(name);
        let missing: Vec<String> = expected
            .iter()
            .filter(|needle| !text.contains(&needle.to_lowercase()))
            .map(|needle| (*needle).to_string())
            .collect();
        if !missing.is_empty() {
            ui_findings.push(UiFinding {
                page: path.to_string(),
                theme: theme.to_string(),
                missing,
            });
        }
        let dark = cdp
            .evaluate(
                "document.documentElement.classList.contains('dark')",
                true,
                false,
            )
            .await?
            .as_bool()
            .unwrap_or(false);
        if theme == "light" && dark {
            ui_findings.push(UiFinding {
                page: path.to_string(),
                theme: "light".to_string(),
                missing: vec!["light theme not applied".to_string()],
            });
        }
        let file = options.out.join(format!("{name}.png"));
        cdp.capture(&file).await?;
        println!("SHOT  {name} → {}", file.display());
    }

    let report_path = options.out.join("ui-report.json");
    let report = serde_json::to_string_pretty(&json!({ "findings": ui_findings }))
        .map_err(|err| format!("cannot serialize report: {err}"))?;
    std::fs::write(&report_path, report).map_err(|err| format!("cannot write report: {err}"))?;
    let mut exit_code = 0;
    if !ui_findings.is_empty() {
        println!("\nUI content findings ({}):", ui_findings.len());
        for finding in &ui_findings {
            println!(
                "  - {} [{}] missing: {}",
                finding.page,
                finding.theme,
                finding.missing.join(", ")
            );
        }
        exit_code = 1;
    } else {
        println!("\nAll pages rendered their expected content.");
    }
    let console_errors = cdp
        .console_errors
        .lock()
        .map(|guard| guard.clone())
        .unwrap_or_default();
    if !console_errors.is_empty() {
        println!("\nConsole errors ({}):", console_errors.len());
        for error in console_errors.iter().take(10) {
            println!("  - {}", crate::harness::truncate_chars(error, 300));
        }
        exit_code = 1;
    } else {
        println!("\nNo console errors or uncaught exceptions.");
    }
    Ok(exit_code)
}

/// CLI entry point; returns the process exit code.
pub async fn run_screenshots_cli(options: &ScreenshotOptions) -> i32 {
    run_screenshots(options).await
}

/// Parses the screenshot CLI flags.
pub fn parse_screenshot_args(root: &Path, args: &[String]) -> Result<ScreenshotOptions, String> {
    let mut options = ScreenshotOptions {
        root: root.to_path_buf(),
        ..ScreenshotOptions::default()
    };
    let value_of = |name: &str| -> Option<String> {
        let index = args.iter().position(|arg| arg == name)?;
        args.get(index + 1).cloned()
    };
    if let Some(raw) = value_of("--out") {
        options.out = PathBuf::from(raw);
    }
    options.port = parse_port("--port", value_of("--port").as_deref(), 20193)?;
    options.mock_port = parse_port("--mockPort", value_of("--mockPort").as_deref(), 20192)?;
    options.cdp_port = parse_port("--cdpPort", value_of("--cdpPort").as_deref(), 9333)?;
    options.strict = args.iter().any(|arg| arg == "--strict");
    options.out = std::path::absolute(&options.out).unwrap_or(options.out);
    Ok(options)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chrome_version_output_shape() {
        assert!(is_chrome_version_output("Google Chrome 141.0.7390.54"));
        assert!(is_chrome_version_output("Chromium 141.0.7390.54"));
        assert!(is_chrome_version_output("edg/141.0.0.0"));
        assert!(!is_chrome_version_output("node v22.13.0"));
        assert!(!is_chrome_version_output(""));
    }

    #[test]
    fn screenshot_shots_all_have_expectations() {
        for (_, name, _) in SHOT_LIST {
            assert!(
                !expected_content(name).is_empty(),
                "missing expectations for {name}"
            );
        }
    }

    #[test]
    fn parse_args_validates_ports() {
        let root = Path::new(".");
        let args = vec!["--port".to_string(), "abc".to_string()];
        let err = parse_screenshot_args(root, &args).unwrap_err();
        assert!(err.contains("--port must be a port number"));
        let args = vec![
            "--out".to_string(),
            "shots".to_string(),
            "--port".to_string(),
            "20200".to_string(),
            "--strict".to_string(),
        ];
        let parsed = parse_screenshot_args(root, &args).unwrap();
        assert_eq!(parsed.port, 20200);
        assert!(parsed.strict);
    }

    #[tokio::test]
    async fn chrome_path_override_is_validated_like_default() {
        let err = ensure_chrome("/nonexistent/okr-test-chrome", true)
            .await
            .unwrap_err();
        assert!(err.contains("Chrome unusable"), "{err}");
        let skipped = ensure_chrome("/nonexistent/okr-test-chrome", false)
            .await
            .unwrap();
        assert!(!skipped);
    }
}
