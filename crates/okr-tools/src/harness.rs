use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// Every env key the server reads (the documented server variables stripped from harness children).
pub const DOCUMENTED_SERVER_ENV_KEYS: [&str; 15] = [
    "BODY_LIMIT",
    "DASHBOARD_PASSWORD",
    "DATA_DIR",
    "GATEWAY_CORS_ORIGINS",
    "HOST",
    "LOG_LEVEL",
    "METRICS_TOKEN",
    "NODE_ENV",
    "PORT",
    "PROVIDER_ALLOW_PRIVATE_HOSTS",
    "PUBLIC_URL",
    "ROUTER_SECRET",
    "SESSION_TTL_MS",
    "TRUST_PROXY",
    "WEB_DIST_DIR",
];

/// Deterministic values every harness relies on.
pub const HARNESS_PINNED_ENV: [(&str, &str); 3] = [
    ("DASHBOARD_PASSWORD", "123456"),
    ("TRUST_PROXY", "false"),
    ("ROUTER_SECRET", ""),
];

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A self-cleaning temporary directory.
pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(prefix: &str) -> std::io::Result<Self> {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("{prefix}{}-{n}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&path)?;
        Ok(Self { path })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Parses a validated TCP port, naming the bad knob on failure.
pub fn parse_port(name: &str, raw: Option<&str>, fallback: u16) -> Result<u16, String> {
    let Some(raw) = raw else { return Ok(fallback) };
    if raw.trim().is_empty() {
        return Ok(fallback);
    }
    let text = raw.trim();
    let digits_only = !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let parsed = text.parse::<u32>().ok();
    match parsed {
        Some(value) if digits_only && (1..=65535).contains(&value) => Ok(value as u16),
        _ => Err(format!("{name} must be a port number, got \"{raw}\"")),
    }
}

pub fn port_from_env(name: &str, fallback: u16) -> Result<u16, String> {
    let raw = std::env::var(name).ok();
    parse_port(name, raw.as_deref(), fallback)
}

/// Builds the hermetic child environment: inherited server keys stripped, pinned
/// values restored, explicit overrides last.
pub fn harness_env(overrides: &[(&str, &str)]) -> Vec<(String, String)> {
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    for key in DOCUMENTED_SERVER_ENV_KEYS {
        env.remove(key);
    }
    for (key, value) in HARNESS_PINNED_ENV {
        env.insert(key.to_string(), value.to_string());
    }
    for (key, value) in overrides {
        env.insert((*key).to_string(), (*value).to_string());
    }
    env.into_iter().collect()
}

/// A free loopback port, so harness runs never collide with a dev server.
pub fn free_loopback_port() -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

/// Fails when a fixed loopback port is already bound, naming the knob to override.
pub fn assert_port_free(port: u16, knob: &str) -> Result<(), String> {
    match std::net::TcpListener::bind(("127.0.0.1", port)) {
        Ok(listener) => {
            drop(listener);
            Ok(())
        }
        Err(_) => Err(format!(
            "port {port} is already in use; stop that process or override {knob}"
        )),
    }
}

/// Captured stdout/stderr of a spawned child, tailed on boot failures.
#[derive(Clone)]
pub struct ChildLogs {
    buf: Arc<Mutex<String>>,
}

impl ChildLogs {
    /// Takes the child's piped stdout/stderr and starts draining them.
    pub fn attach(child: &mut tokio::process::Child) -> Self {
        let logs = Self {
            buf: Arc::new(Mutex::new(String::new())),
        };
        if let Some(stdout) = child.stdout.take() {
            logs.spawn_reader(stdout);
        }
        if let Some(stderr) = child.stderr.take() {
            logs.spawn_reader(stderr);
        }
        logs
    }

    fn spawn_reader<R>(&self, mut reader: R)
    where
        R: tokio::io::AsyncRead + Unpin + Send + 'static,
    {
        let buf = self.buf.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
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

    /// Last `limit` bytes, walked back to a UTF-8 character boundary.
    pub fn tail(&self, limit: usize) -> String {
        let text = self.buf.lock().map(|buf| buf.clone()).unwrap_or_default();
        if text.len() <= limit {
            return text;
        }
        let mut start = text.len() - limit;
        while !text.is_char_boundary(start) {
            start += 1;
        }
        text[start..].to_string()
    }
}

/// Candidate binary under the workspace target directory (release first).
pub fn find_binary(root: &Path, name: &str) -> Option<PathBuf> {
    let exe = if cfg!(windows) {
        format!("{name}.exe")
    } else {
        name.to_string()
    };
    for profile in ["release", "debug"] {
        let candidate = root.join("target").join(profile).join(&exe);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Resolves the okr server binary from an explicit path, OKR_BIN or the target dir.
pub fn resolve_okr_bin(root: &Path, explicit: Option<&Path>) -> Option<PathBuf> {
    if let Some(path) = explicit {
        return Some(path.to_path_buf());
    }
    if let Ok(path) = std::env::var("OKR_BIN") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    find_binary(root, "okr")
}

/// Resolves the okr-e2e binary (mock upstream / acceptance harness).
pub fn resolve_e2e_bin(root: &Path) -> Option<PathBuf> {
    if let Ok(path) = std::env::var("OKR_E2E_BIN") {
        let trimmed = path.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    find_binary(root, "okr-e2e")
}

/// Truncates to at most `max` characters (char-boundary safe).
pub fn truncate_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        text.chars().take(max).collect()
    }
}

/// Sleeps for a number of milliseconds.
pub async fn sleep_ms(ms: u64) {
    tokio::time::sleep(std::time::Duration::from_millis(ms)).await;
}

/// Sends SIGTERM, waits for a bounded grace period, then escalates to a forced kill.
pub async fn stop_child(child: &mut tokio::process::Child, grace_ms: u64) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    #[cfg(unix)]
    {
        if let Some(pid) = child.id() {
            let _ = std::process::Command::new("kill")
                .arg("-TERM")
                .arg(pid.to_string())
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = child.start_kill();
    }
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(grace_ms);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        sleep_ms(80).await;
    }
    let _ = child.start_kill();
    let _ = child.wait().await;
}

/// Polls an HTTP URL until it answers 2xx, failing fast if the child exits first.
pub async fn wait_for_http_ok(
    client: &reqwest::Client,
    url: &str,
    child: &mut tokio::process::Child,
    logs: &ChildLogs,
    timeout: std::time::Duration,
    poll_ms: u64,
) -> Result<(), String> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!(
                "child exited (code={:?}) before {url} was ready\n{}",
                status.code(),
                logs.tail(2_000)
            ));
        }
        if let Ok(response) = client.get(url).send().await {
            if response.status().is_success() {
                return Ok(());
            }
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!("{url} not ready\n{}", logs.tail(2_000)));
        }
        sleep_ms(poll_ms).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_port_accepts_digits_only() {
        assert_eq!(parse_port("PORT", None, 20125).unwrap(), 20125);
        assert_eq!(parse_port("PORT", Some(""), 20125).unwrap(), 20125);
        assert_eq!(parse_port("PORT", Some(" 1 "), 20125).unwrap(), 1);
        assert_eq!(parse_port("PORT", Some("65535"), 1).unwrap(), 65535);
        assert!(parse_port("PORT", Some("0"), 1).is_err());
        assert!(parse_port("PORT", Some("65536"), 1).is_err());
        assert!(parse_port("PORT", Some("1e3"), 1).is_err());
        assert!(parse_port("PORT", Some("0x10"), 1).is_err());
        let err = parse_port("--port", Some("abc"), 1).unwrap_err();
        assert_eq!(err, "--port must be a port number, got \"abc\"");
    }

    #[test]
    fn harness_env_strips_documented_server_keys() {
        std::env::set_var("OKR_TEST_LEAK", "1");
        std::env::set_var("PUBLIC_URL", "https://leak.example");
        let env = harness_env(&[("PORT", "1234")]);
        let map: std::collections::BTreeMap<String, String> = env.into_iter().collect();
        assert!(!map.contains_key("PUBLIC_URL"));
        assert!(map.contains_key("OKR_TEST_LEAK"));
        assert_eq!(map.get("PORT").map(String::as_str), Some("1234"));
        assert_eq!(
            map.get("DASHBOARD_PASSWORD").map(String::as_str),
            Some("123456")
        );
        assert_eq!(map.get("TRUST_PROXY").map(String::as_str), Some("false"));
        assert_eq!(map.get("ROUTER_SECRET").map(String::as_str), Some(""));
        std::env::remove_var("OKR_TEST_LEAK");
    }

    #[test]
    fn temp_dir_cleans_up() {
        let dir = TempDir::new("okr-test-").unwrap();
        let path = dir.path().to_path_buf();
        std::fs::write(path.join("x"), "1").unwrap();
        assert!(path.exists());
        drop(dir);
        assert!(!path.exists());
    }

    #[test]
    fn assert_port_free_rejects_a_bound_port() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let err = assert_port_free(port, "LIVE_PORT").unwrap_err();
        assert!(err.contains(&format!("port {port} is already in use")));
        assert!(err.contains("LIVE_PORT"));
    }

    #[test]
    fn child_logs_tail_is_char_boundary_safe() {
        let logs = ChildLogs {
            buf: Arc::new(Mutex::new("khởi động thất bại — 失敗".to_string())),
        };
        let tail = logs.tail(4);
        assert!(tail.chars().count() <= 4);
        assert!(tail.ends_with('敗'));
    }
}
