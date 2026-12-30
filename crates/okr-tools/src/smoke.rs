use crate::harness::{free_loopback_port, harness_env, resolve_okr_bin, sleep_ms, TempDir};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

pub const DEFAULT_READY_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_SHUTDOWN_TIMEOUT_MS: u64 = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SmokeStatus {
    Skipped,
    Passed,
    Failed,
}

#[derive(Debug, Clone)]
pub struct SmokeResult {
    pub status: SmokeStatus,
    pub detail: String,
}

pub struct SmokeOptions {
    pub root: PathBuf,
    pub bin: Option<PathBuf>,
    pub ready_timeout_ms: u64,
    pub shutdown_timeout_ms: u64,
    pub verbose: bool,
}

impl Default for SmokeOptions {
    fn default() -> Self {
        Self {
            root: std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            bin: None,
            ready_timeout_ms: DEFAULT_READY_TIMEOUT_MS,
            shutdown_timeout_ms: DEFAULT_SHUTDOWN_TIMEOUT_MS,
            verbose: true,
        }
    }
}

fn log(options: &SmokeOptions, line: &str) {
    if options.verbose {
        println!("{line}");
    }
}

fn location_path(location: Option<&str>, port: u16) -> Option<String> {
    let location = location?;
    url::Url::parse(&format!("http://127.0.0.1:{port}"))
        .ok()?
        .join(location)
        .ok()
        .map(|url| url.path().to_string())
}

#[cfg(unix)]
fn send_term(pid: u32) -> bool {
    std::process::Command::new("kill")
        .arg("-TERM")
        .arg(pid.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn send_term(_pid: u32) -> bool {
    false
}

/// Boots the built server and verifies health, the dashboard gate and a clean shutdown.
pub async fn run_smoke_dist(options: &SmokeOptions) -> SmokeResult {
    let root = &options.root;
    let Some(bin) = resolve_okr_bin(root, options.bin.as_deref()) else {
        return SmokeResult {
            status: SmokeStatus::Skipped,
            detail: format!(
                "okr binary not found under {}; run `cargo xtask build` to smoke-test the server",
                root.display()
            ),
        };
    };
    let data_dir = match TempDir::new("okr-smoke-") {
        Ok(dir) => dir,
        Err(err) => {
            return SmokeResult {
                status: SmokeStatus::Failed,
                detail: format!("could not create temp dir: {err}"),
            }
        }
    };
    let port = match free_loopback_port() {
        Ok(port) => port,
        Err(err) => {
            return SmokeResult {
                status: SmokeStatus::Failed,
                detail: format!("could not allocate a loopback port: {err}"),
            }
        }
    };
    let base = format!("http://127.0.0.1:{port}");
    let web_dist = root.join("web").join("dist");
    let overrides = [
        ("PORT", port.to_string()),
        ("HOST", "127.0.0.1".to_string()),
        ("DATA_DIR", data_dir.path().to_string_lossy().to_string()),
        ("WEB_DIST_DIR", web_dist.to_string_lossy().to_string()),
        ("LOG_LEVEL", "warn".to_string()),
        ("NODE_ENV", "production".to_string()),
    ];
    let env_overrides: Vec<(&str, &str)> = overrides
        .iter()
        .map(|(key, value)| (*key, value.as_str()))
        .collect();

    let mut command = Command::new(&bin);
    command
        .current_dir(data_dir.path())
        .env_clear()
        .envs(harness_env(&env_overrides))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            return SmokeResult {
                status: SmokeStatus::Failed,
                detail: format!("server failed to start ({}): {err}", bin.display()),
            }
        }
    };
    let output: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
    if let Some(mut stdout) = child.stdout.take() {
        let sink = output.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = stdout.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                if let Ok(mut guard) = sink.lock() {
                    guard.extend_from_slice(&buf[..n]);
                }
            }
        });
    }
    if let Some(mut stderr) = child.stderr.take() {
        let sink = output.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                if let Ok(mut guard) = sink.lock() {
                    guard.extend_from_slice(&buf[..n]);
                }
            }
        });
    }
    let failure = |message: String| -> SmokeResult {
        let tail = output
            .lock()
            .map(|guard| String::from_utf8_lossy(&guard).trim().to_string())
            .unwrap_or_default();
        SmokeResult {
            status: SmokeStatus::Failed,
            detail: if tail.is_empty() {
                message
            } else {
                format!("{message}\n--- server output ---\n{tail}")
            },
        }
    };

    log(
        options,
        &format!(
            "smoke: booting {} on {base} (DATA_DIR={})",
            bin.display(),
            data_dir.path().display()
        ),
    );

    let probe = match reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .no_proxy()
        .build()
    {
        Ok(client) => client,
        Err(err) => return failure(format!("could not build HTTP client: {err}")),
    };
    let mut health_text: Option<String> = None;
    let deadline = Instant::now() + Duration::from_millis(options.ready_timeout_ms);
    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            return failure(format!(
                "server exited (code={}, signal={}) before {base}/health became ready",
                status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "none".to_string()),
                exit_signal(&status),
            ));
        }
        match probe.get(format!("{base}/health")).send().await {
            Ok(response) if response.status().is_success() => {
                health_text = Some(response.text().await.unwrap_or_default());
                break;
            }
            _ => {}
        }
        if Instant::now() >= deadline {
            break;
        }
        sleep_ms(200).await;
    }
    let Some(health_text) = health_text else {
        return failure(format!(
            "{base}/health did not become ready within {}ms",
            options.ready_timeout_ms
        ));
    };

    let parsed: serde_json::Value = match serde_json::from_str(&health_text) {
        Ok(value) => value,
        Err(_) => {
            return failure(format!(
                "/health did not return JSON: {}",
                health_text.chars().take(200).collect::<String>()
            ))
        }
    };
    if parsed.get("status").and_then(|v| v.as_str()) != Some("ok") {
        return failure(format!(
            "/health status is {}, expected \"ok\"",
            parsed
                .get("status")
                .map(|v| v.to_string())
                .unwrap_or_else(|| "undefined".to_string())
        ));
    }
    if !health_text.contains("\"status\":\"ok\"") {
        return failure(format!(
            "/health body is not the documented shape: {}",
            health_text.chars().take(200).collect::<String>()
        ));
    }
    log(options, "smoke: /health 200 {\"status\":\"ok\"}");

    let dashboard_client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
    {
        Ok(client) => client,
        Err(err) => return failure(format!("could not build HTTP client: {err}")),
    };
    let dashboard = match dashboard_client
        .get(format!("{base}/dashboard"))
        .send()
        .await
    {
        Ok(response) => response,
        Err(err) => return failure(format!("/dashboard request failed: {err}")),
    };
    if dashboard.status().as_u16() != 302 {
        return failure(format!(
            "/dashboard → {}, expected 302",
            dashboard.status().as_u16()
        ));
    }
    let location = dashboard
        .headers()
        .get("location")
        .and_then(|value| value.to_str().ok());
    let target = location_path(location, port);
    if target.as_deref() != Some("/login") {
        return failure(format!(
            "/dashboard redirects to {}, expected /login",
            target.unwrap_or_else(|| "nothing (missing location header)".to_string())
        ));
    }
    log(options, "smoke: /dashboard 302 → /login");

    let pid = child.id().unwrap_or(0);
    let windows_forced = if cfg!(windows) {
        let _ = child.start_kill();
        true
    } else {
        let _ = send_term(pid);
        false
    };
    let shutdown_deadline = Instant::now() + Duration::from_millis(options.shutdown_timeout_ms);
    let mut exit_status = None;
    while Instant::now() < shutdown_deadline {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_status = Some(status);
                break;
            }
            Ok(None) => sleep_ms(100).await,
            Err(_) => break,
        }
    }
    if exit_status.is_none() {
        let _ = child.start_kill();
        return failure(format!(
            "server did not exit within {}ms of SIGTERM",
            options.shutdown_timeout_ms
        ));
    }
    if let Some(status) = exit_status {
        let windows_forced_termination =
            cfg!(windows) && (windows_forced || status.code() != Some(0));
        if !windows_forced_termination
            && (status.code() != Some(0) || exit_signal(&status) != "none")
        {
            return failure(format!(
                "server did not shut down cleanly after SIGTERM (code={}, signal={})",
                status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "none".to_string()),
                exit_signal(&status),
            ));
        }
        log(
            options,
            if windows_forced_termination {
                "smoke: Windows terminated the process after SIGTERM"
            } else {
                "smoke: clean SIGTERM shutdown"
            },
        );
    }
    let _ = child.start_kill();

    SmokeResult {
        status: SmokeStatus::Passed,
        detail: "health 200, /dashboard 302 → /login, clean SIGTERM".to_string(),
    }
}

fn exit_signal(status: &std::process::ExitStatus) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        match status.signal() {
            Some(signal) => signal.to_string(),
            None => "none".to_string(),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = status;
        "none".to_string()
    }
}

/// CLI entry point; returns the process exit code.
pub async fn run_smoke_cli(root: &Path, bin: Option<PathBuf>) -> i32 {
    let options = SmokeOptions {
        root: root.to_path_buf(),
        bin,
        ..SmokeOptions::default()
    };
    let result = run_smoke_dist(&options).await;
    match result.status {
        SmokeStatus::Skipped => {
            println!("smoke: SKIP — {}", result.detail);
            0
        }
        SmokeStatus::Passed => {
            println!("smoke: passed — {}", result.detail);
            0
        }
        SmokeStatus::Failed => {
            eprintln!("smoke: FAILED — {}", result.detail);
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn missing_binary_is_skipped() {
        let temp = TempDir::new("okr-smoke-unit-").unwrap();
        let options = SmokeOptions {
            root: temp.path().to_path_buf(),
            bin: None,
            verbose: false,
            ..SmokeOptions::default()
        };
        let result = run_smoke_dist(&options).await;
        assert_eq!(result.status, SmokeStatus::Skipped);
        assert!(result.detail.contains("okr binary not found"));
    }

    #[test]
    fn location_path_resolves_relative_and_absolute() {
        assert_eq!(
            location_path(Some("/login"), 20125).as_deref(),
            Some("/login")
        );
        assert_eq!(
            location_path(Some("http://127.0.0.1:20125/login"), 20125).as_deref(),
            Some("/login")
        );
        assert_eq!(location_path(None, 20125), None);
    }
}
