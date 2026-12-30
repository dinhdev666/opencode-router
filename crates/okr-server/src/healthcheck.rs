use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

/// Probes the local server's /health endpoint for container health checks.
pub fn run_healthcheck() -> bool {
    let port = std::env::var("PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(20125);
    let host = std::env::var("HEALTHCHECK_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    let addr = format!("{host}:{port}");
    let Ok(mut stream) = TcpStream::connect(&addr) else {
        eprintln!("healthcheck failed: cannot connect to {addr}");
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let request = format!(
        "GET /health HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nAccept: application/json\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        eprintln!("healthcheck failed: cannot send request");
        return false;
    }
    let mut response = String::new();
    if stream.read_to_string(&mut response).is_err() {
        eprintln!("healthcheck failed: cannot read response");
        return false;
    }
    let status_ok = response
        .lines()
        .next()
        .map(|line| {
            let mut parts = line.split_whitespace();
            let _ = parts.next();
            parts.next().map(|code| code == "200").unwrap_or(false)
        })
        .unwrap_or(false);
    let body = response
        .split_once("\r\n\r\n")
        .map(|(_, body)| body)
        .unwrap_or("");
    let payload: serde_json::Value =
        serde_json::from_str(body.trim()).unwrap_or(serde_json::Value::Null);
    if !status_ok || payload.get("status").and_then(|v| v.as_str()) != Some("ok") {
        eprintln!("healthcheck failed: status={status_ok} body={body}");
        return false;
    }
    true
}
