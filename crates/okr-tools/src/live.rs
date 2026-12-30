use crate::harness::{
    assert_port_free, port_from_env, resolve_okr_bin, sleep_ms, stop_child, truncate_chars,
    wait_for_http_ok, ChildLogs, TempDir,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

pub const DEFAULT_LIVE_REQUEST_TIMEOUT_MS: u64 = 60_000;

#[derive(Debug, Clone)]
enum OutcomeKind {
    Pass,
    Fail,
    Skip,
}

#[derive(Debug, Clone)]
struct Outcome {
    name: String,
    kind: OutcomeKind,
    detail: String,
}

enum CheckError {
    Quota(String),
    Fail(String),
}

impl CheckError {
    fn message(&self) -> &str {
        match self {
            CheckError::Quota(message) | CheckError::Fail(message) => message,
        }
    }
}

pub struct LiveOptions {
    pub root: PathBuf,
    pub bin: Option<PathBuf>,
}

/// Extracts the dashboard session cookie from a login response.
pub fn extract_session_cookie(
    status: u16,
    status_text: &str,
    headers: &[(String, String)],
    label: &str,
) -> Result<String, String> {
    let set_cookie = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("set-cookie"))
        .map(|(_, value)| value.clone());
    let Some(set_cookie) = set_cookie else {
        let rendered: Vec<String> = headers
            .iter()
            .map(|(name, value)| {
                let redacted =
                    name.eq_ignore_ascii_case("cookie") || name.eq_ignore_ascii_case("set-cookie");
                format!(
                    "{name}: {}",
                    if redacted {
                        "[redacted]".to_string()
                    } else {
                        truncate_chars(value, 120)
                    }
                )
            })
            .collect();
        let header_text = if rendered.is_empty() {
            "none".to_string()
        } else {
            rendered.join("; ")
        };
        return Err(format!(
            "{label} → {status} {status_text} without a Set-Cookie header; expected a dashboard session cookie (headers: {header_text})"
        ));
    };
    if set_cookie.trim().is_empty() {
        return Err(format!(
            "{label} → {status} {status_text} without a Set-Cookie header; expected a dashboard session cookie (headers: none)"
        ));
    }
    let cookie = set_cookie
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if !cookie.contains('=') {
        return Err(format!(
            "{label} → {status} returned a malformed Set-Cookie header: {}",
            truncate_chars(&set_cookie, 120)
        ));
    }
    Ok(cookie)
}

struct LiveClient {
    client: reqwest::Client,
    base: String,
    cookie: String,
    timeout: Duration,
}

impl LiveClient {
    fn http_error(&self, method: &str, url: &str, cause: &str) -> CheckError {
        CheckError::Fail(format!(
            "{method} {url} — {cause} (deadline {}ms)",
            self.timeout.as_millis()
        ))
    }

    async fn admin(
        &self,
        path: &str,
        body: Option<&Value>,
        auth: bool,
    ) -> Result<reqwest::Response, CheckError> {
        let url = format!("{}/admin/api{path}", self.base);
        let method = if body.is_some() { "POST" } else { "GET" };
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
            .timeout(self.timeout);
        if body.is_some() {
            request = request.header("content-type", "application/json");
        }
        if auth && !self.cookie.is_empty() {
            request = request.header("cookie", &self.cookie);
        }
        if let Some(body) = body {
            request = request.body(serde_json::to_string(body).unwrap_or_default());
        }
        request
            .send()
            .await
            .map_err(|err| self.http_error(method, &url, &err.to_string()))
    }

    async fn admin_json(&self, path: &str, body: Option<&Value>) -> Result<Value, CheckError> {
        let response = self.admin(path, body, true).await?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|err| CheckError::Fail(format!("{path}: could not read body: {err}")))?;
        if !(200..300).contains(&status) {
            let detail = format!("{path} → {status}: {}", truncate_chars(&text, 300));
            if status == 429 {
                return Err(CheckError::Quota(detail));
            }
            return Err(CheckError::Fail(detail));
        }
        if text.is_empty() {
            return Ok(json!({}));
        }
        serde_json::from_str(&text)
            .map_err(|err| CheckError::Fail(format!("{path}: invalid JSON: {err}")))
    }

    async fn gateway(
        &self,
        path: &str,
        gateway_key: &str,
        payload: &Value,
    ) -> Result<reqwest::Response, CheckError> {
        let body = match payload.as_object() {
            Some(object) if object.contains_key("body") => {
                object.get("body").cloned().unwrap_or(Value::Null)
            }
            _ => payload.clone(),
        };
        let url = format!("{}{path}", self.base);
        self.client
            .post(&url)
            .timeout(self.timeout)
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {gateway_key}"))
            .body(serde_json::to_string(&body).unwrap_or_default())
            .send()
            .await
            .map_err(|err| self.http_error("POST", &url, &err.to_string()))
    }
}

async fn run_check<F, Fut>(outcomes: &mut Vec<Outcome>, name: &str, future: F)
where
    F: FnOnce() -> Fut,
    Fut: std::future::Future<Output = Result<String, CheckError>>,
{
    let outcome = match future().await {
        Ok(detail) => Outcome {
            name: name.to_string(),
            kind: OutcomeKind::Pass,
            detail,
        },
        Err(CheckError::Quota(message)) => Outcome {
            name: name.to_string(),
            kind: OutcomeKind::Skip,
            detail: format!(
                "upstream quota/rate limit: {}",
                truncate_chars(&message, 200)
            ),
        },
        Err(CheckError::Fail(message)) => Outcome {
            name: name.to_string(),
            kind: OutcomeKind::Fail,
            detail: truncate_chars(&message, 300),
        },
    };
    println!(
        "{}  {}{}",
        match outcome.kind {
            OutcomeKind::Pass => "PASS",
            OutcomeKind::Fail => "FAIL",
            OutcomeKind::Skip => "SKIP",
        },
        outcome.name,
        if outcome.detail.is_empty() {
            String::new()
        } else {
            format!(" — {}", outcome.detail)
        }
    );
    outcomes.push(outcome);
}

fn field_js(value: Option<&Value>, absent: &str) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Null) => "null".to_string(),
        Some(other) => other.to_string(),
        None => absent.to_string(),
    }
}

fn opt_str(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    }
}

fn number_or_undefined(value: Option<&Value>) -> String {
    match value {
        Some(Value::Number(number)) => number.to_string(),
        Some(Value::Null) => "null".to_string(),
        Some(other) => other.to_string(),
        None => "undefined".to_string(),
    }
}

/// Live smoke test against a real provider endpoint; returns the process exit code.
pub async fn run_live_cli(options: &LiveOptions) -> i32 {
    let port = match port_from_env("LIVE_PORT", 20194) {
        Ok(port) => port,
        Err(err) => {
            eprintln!("{err}");
            return 1;
        }
    };
    if let Err(err) = assert_port_free(port, "LIVE_PORT") {
        eprintln!("{err}");
        return 1;
    }
    let base = format!("http://127.0.0.1:{port}");
    let upstream = std::env::var("LIVE_UPSTREAM")
        .ok()
        .or_else(|| std::env::var("E2E_UPSTREAM").ok())
        .unwrap_or_else(|| "http://127.0.0.1:20123/v1".to_string());
    let upstream_key = std::env::var("LIVE_KEY")
        .ok()
        .or_else(|| std::env::var("E2E_UPSTREAM_KEY").ok())
        .unwrap_or_else(|| "sk-dummy-123".to_string());
    let model =
        std::env::var("LIVE_MODEL").unwrap_or_else(|_| "opencode/flint-40b-free".to_string());
    let vision_model = std::env::var("LIVE_VISION_MODEL")
        .unwrap_or_else(|_| "opencode/hy4-flash-free".to_string());
    let timeout_ms = std::env::var("LIVE_REQUEST_TIMEOUT_MS")
        .ok()
        .and_then(|raw| raw.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value > 0.0)
        .map(|value| value as u64)
        .unwrap_or(DEFAULT_LIVE_REQUEST_TIMEOUT_MS);
    let timeout = Duration::from_millis(timeout_ms);

    let Some(bin) = resolve_okr_bin(&options.root, options.bin.as_deref()) else {
        eprintln!(
            "okr binary not found under {}; run `cargo xtask build` before live-check",
            options.root.display()
        );
        return 1;
    };
    let data_dir = match TempDir::new("okr-live-") {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("could not create temp dir: {err}");
            return 1;
        }
    };
    let overrides = [
        ("PORT", port.to_string()),
        ("HOST", "127.0.0.1".to_string()),
        ("DATA_DIR", data_dir.path().to_string_lossy().to_string()),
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
        ("PROVIDER_ALLOW_PRIVATE_HOSTS", "true".to_string()),
    ];
    let env_overrides: Vec<(&str, &str)> = overrides
        .iter()
        .map(|(key, value)| (*key, value.as_str()))
        .collect();
    let mut command = Command::new(&bin);
    command
        .current_dir(data_dir.path())
        .env_clear()
        .envs(crate::harness::harness_env(&env_overrides))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut server = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            eprintln!("live check could not start {}: {err}", bin.display());
            return 1;
        }
    };
    let logs = ChildLogs::attach(&mut server);

    println!("\nOpenCode Router live check — {upstream} via {base}\n");

    let result = run_live_checks(
        &base,
        &upstream,
        &upstream_key,
        &model,
        &vision_model,
        timeout,
        &mut server,
        &logs,
    )
    .await;

    stop_child(&mut server, 4000).await;

    let outcomes = match result {
        Ok(outcomes) => outcomes,
        Err(err) => {
            eprintln!("live check failed: {err}");
            let tail = logs.tail(2_000);
            if !tail.trim().is_empty() {
                eprintln!("server output:\n{tail}");
            }
            return 1;
        }
    };
    let failed: Vec<&Outcome> = outcomes
        .iter()
        .filter(|o| matches!(o.kind, OutcomeKind::Fail))
        .collect();
    let skipped: Vec<&Outcome> = outcomes
        .iter()
        .filter(|o| matches!(o.kind, OutcomeKind::Skip))
        .collect();
    let passed: Vec<&Outcome> = outcomes
        .iter()
        .filter(|o| matches!(o.kind, OutcomeKind::Pass))
        .collect();
    println!(
        "\n{} passed, {} skipped, {} failed",
        passed.len(),
        skipped.len(),
        failed.len()
    );
    if !failed.is_empty() {
        println!("\nFailures:");
        for failure in &failed {
            println!("  - {}: {}", failure.name, failure.detail);
        }
        1
    } else {
        if !skipped.is_empty() {
            println!(
                "Live provider quota unavailable — re-run `cargo xtask live-check` once it resets."
            );
        }
        0
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_live_checks(
    base: &str,
    upstream: &str,
    upstream_key: &str,
    model: &str,
    vision_model: &str,
    timeout: Duration,
    server: &mut tokio::process::Child,
    logs: &ChildLogs,
) -> Result<Vec<Outcome>, String> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|err| format!("could not build HTTP client: {err}"))?;
    wait_for_http_ok(
        &client,
        &format!("{base}/health"),
        server,
        logs,
        Duration::from_secs(30),
        200,
    )
    .await?;

    let login_response = {
        let url = format!("{base}/admin/api/login");
        client
            .post(&url)
            .timeout(timeout)
            .header("content-type", "application/json")
            .body(serde_json::to_string(&json!({ "password": "123456" })).unwrap_or_default())
            .send()
            .await
            .map_err(|err| format!("POST {url} — {err} (deadline {}ms)", timeout.as_millis()))?
    };
    let status = login_response.status();
    let headers: Vec<(String, String)> = login_response
        .headers()
        .iter()
        .map(|(name, value)| {
            (
                name.as_str().to_string(),
                value.to_str().unwrap_or("").to_string(),
            )
        })
        .collect();
    let cookie = extract_session_cookie(
        status.as_u16(),
        status.canonical_reason().unwrap_or(""),
        &headers,
        "login",
    )?;
    let live = LiveClient {
        client,
        base: base.to_string(),
        cookie,
        timeout,
    };

    let mut outcomes: Vec<Outcome> = Vec::new();

    // The probe answers with its own JSON even on non-2xx (for example a 429 quota
    // envelope), so parse the body directly instead of using admin_json's error path.
    let probe_response = live
        .admin(
            "/providers/test",
            Some(&json!({ "baseUrl": upstream, "apiKey": upstream_key })),
            true,
        )
        .await
        .map_err(|err| err.message().to_string())?;
    let probe_text = probe_response
        .text()
        .await
        .map_err(|err| format!("could not read /providers/test body: {err}"))?;
    let probe: Value = serde_json::from_str(&probe_text)
        .map_err(|err| format!("invalid JSON from /providers/test: {err}"))?;
    let probe_ok = probe.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
    let probe_status = probe.get("status").and_then(|v| v.as_i64()).unwrap_or(0);
    let probe_models = probe.get("models").and_then(|v| v.as_i64()).unwrap_or(0);
    let probe_error = probe.get("error");
    let probe_outcome = if probe_ok {
        OutcomeKind::Pass
    } else if probe_status == 429 {
        OutcomeKind::Skip
    } else {
        OutcomeKind::Fail
    };
    let probe_detail = if probe_ok {
        format!("{probe_models} models")
    } else {
        format!(
            "status={probe_status} {}",
            field_js(probe_error, "undefined")
        )
    };
    println!(
        "{}  provider reachable{}",
        match probe_outcome {
            OutcomeKind::Pass => "PASS",
            OutcomeKind::Fail => "FAIL",
            OutcomeKind::Skip => "SKIP",
        },
        if probe_detail.is_empty() {
            String::new()
        } else {
            format!(" — {probe_detail}")
        }
    );
    outcomes.push(Outcome {
        name: "provider reachable".to_string(),
        kind: probe_outcome,
        detail: probe_detail,
    });

    live.admin_json(
        "/providers",
        Some(&json!({
            "id": "live",
            "name": "Live Provider",
            "baseUrl": upstream,
            "apiKey": upstream_key,
            "priority": 1
        })),
    )
    .await
    .map_err(|err| err.message().to_string())?;

    if probe_ok {
        run_check(&mut outcomes, "sync models", || async {
            let body = live
                .admin_json("/models/sync", Some(&json!({ "providerId": "live" })))
                .await?;
            let total = body
                .get("total")
                .and_then(|v| v.as_f64())
                .unwrap_or(f64::NAN);
            if total.is_nan() || total <= 0.0 {
                return Err(CheckError::Fail("no models returned".to_string()));
            }
            Ok(format!("{} models", number_or_undefined(body.get("total"))))
        })
        .await;
    } else {
        live.admin_json("/models", Some(&json!({ "id": model, "name": model })))
            .await
            .map_err(|err| err.message().to_string())?;
        let kind = if probe_status == 429 {
            OutcomeKind::Skip
        } else {
            OutcomeKind::Fail
        };
        let detail = format!(
            "provider not reachable (status={probe_status}); added a manual model row instead"
        );
        println!(
            "{}  sync models — {detail}",
            match kind {
                OutcomeKind::Pass => "PASS",
                OutcomeKind::Fail => "FAIL",
                OutcomeKind::Skip => "SKIP",
            }
        );
        outcomes.push(Outcome {
            name: "sync models".to_string(),
            kind,
            detail,
        });
    }

    let key_body = live
        .admin_json("/keys", Some(&json!({ "name": "live" })))
        .await
        .map_err(|err| err.message().to_string())?;
    let gateway_key = match key_body.get("plaintext") {
        Some(Value::String(text)) => text.clone(),
        _ => "undefined".to_string(),
    };

    run_check(&mut outcomes, "chat completions (non-stream)", || async {
        let response = live
            .gateway(
                "/v1/chat/completions",
                &gateway_key,
                &json!({
                    "body": {
                        "model": model,
                        "messages": [{ "role": "user", "content": "Reply with the single word: router" }],
                        "max_tokens": 32
                    }
                }),
            )
            .await?;
        let status = response.status().as_u16();
        let provider = response
            .headers()
            .get("x-opencode-router-provider")
            .and_then(|value| value.to_str().ok())
            .map(|s| s.to_string());
        let text = response
            .text()
            .await
            .map_err(|err| CheckError::Fail(format!("could not read response: {err}")))?;
        if status == 429 {
            return Err(CheckError::Quota(format!("upstream status 429: {}", truncate_chars(&text, 200))));
        }
        if !(200..300).contains(&status) {
            return Err(CheckError::Fail(format!("status {status}: {}", truncate_chars(&text, 200))));
        }
        let body: Value = serde_json::from_str(&text)
            .map_err(|err| CheckError::Fail(format!("invalid JSON: {err}")))?;
        let content = body
            .pointer("/choices/0/message/content")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let total = body.pointer("/usage/total_tokens");
        Ok(format!(
            "provider={} tokens={} text=\"{}\"",
            provider.unwrap_or_else(|| "undefined".to_string()),
            number_or_undefined(total),
            truncate_chars(content, 24)
        ))
    })
    .await;

    run_check(&mut outcomes, "chat completions (stream)", || async {
        let response = live
            .gateway(
                "/v1/chat/completions",
                &gateway_key,
                &json!({
                    "body": {
                        "model": model,
                        "stream": true,
                        "max_tokens": 32,
                        "messages": [{ "role": "user", "content": "Count 1 to 3." }]
                    }
                }),
            )
            .await?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|err| CheckError::Fail(format!("could not read response: {err}")))?;
        if status == 429 {
            return Err(CheckError::Quota(format!(
                "upstream status 429: {}",
                truncate_chars(&text, 200)
            )));
        }
        if !(200..300).contains(&status) {
            return Err(CheckError::Fail(format!("status {status}")));
        }
        if !text.contains("chat.completion.chunk") {
            return Err(CheckError::Fail("no SSE chunks".to_string()));
        }
        Ok(format!("{} frames", text.split("\n\n").count()))
    })
    .await;

    run_check(&mut outcomes, "responses API", || async {
        let response = live
            .gateway(
                "/v1/responses",
                &gateway_key,
                &json!({
                    "body": { "model": model, "input": "Reply with the single word: responses" }
                }),
            )
            .await?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|err| CheckError::Fail(format!("could not read response: {err}")))?;
        if status == 429 {
            return Err(CheckError::Quota(format!(
                "upstream status 429: {}",
                truncate_chars(&text, 200)
            )));
        }
        if !(200..300).contains(&status) {
            return Err(CheckError::Fail(format!(
                "status {status}: {}",
                truncate_chars(&text, 200)
            )));
        }
        let body: Value = serde_json::from_str(&text)
            .map_err(|err| CheckError::Fail(format!("invalid JSON: {err}")))?;
        Ok(format!(
            "{} \"{}\"",
            field_js(body.get("object"), "undefined"),
            truncate_chars(&opt_str(body.get("output_text")), 24)
        ))
    })
    .await;

    run_check(&mut outcomes, "messages API", || async {
        let response = live
            .gateway(
                "/v1/messages",
                &gateway_key,
                &json!({
                    "body": {
                        "model": model,
                        "max_tokens": 32,
                        "messages": [{ "role": "user", "content": "Reply with the single word: messages" }]
                    }
                }),
            )
            .await?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|err| CheckError::Fail(format!("could not read response: {err}")))?;
        if status == 429 {
            return Err(CheckError::Quota(format!("upstream status 429: {}", truncate_chars(&text, 200))));
        }
        if !(200..300).contains(&status) {
            return Err(CheckError::Fail(format!("status {status}: {}", truncate_chars(&text, 200))));
        }
        let body: Value = serde_json::from_str(&text)
            .map_err(|err| CheckError::Fail(format!("invalid JSON: {err}")))?;
        let msg_type = match body.get("type") {
            Some(Value::String(text)) => text.clone(),
            Some(Value::Null) | None => "unknown".to_string(),
            Some(other) => other.to_string(),
        };
        Ok(format!(
            "{msg_type} \"{}\"",
            truncate_chars(&opt_str(body.pointer("/content/0/text")), 24)
        ))
    })
    .await;

    run_check(&mut outcomes, "tool calling (chat)", || async {
        let response = live
            .gateway(
                "/v1/chat/completions",
                &gateway_key,
                &json!({
                    "body": {
                        "model": model,
                        "max_tokens": 120,
                        "messages": [{
                            "role": "user",
                            "content": "What is the weather in Hanoi? You must call the tool."
                        }],
                        "tools": [{
                            "type": "function",
                            "function": {
                                "name": "get_weather",
                                "description": "Weather",
                                "parameters": {
                                    "type": "object",
                                    "properties": { "city": { "type": "string" } },
                                    "required": ["city"]
                                }
                            }
                        }]
                    }
                }),
            )
            .await?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|err| CheckError::Fail(format!("could not read response: {err}")))?;
        if status == 429 {
            return Err(CheckError::Quota(format!(
                "upstream status 429: {}",
                truncate_chars(&text, 200)
            )));
        }
        if !(200..300).contains(&status) {
            return Err(CheckError::Fail(format!(
                "status {status}: {}",
                truncate_chars(&text, 200)
            )));
        }
        let body: Value = serde_json::from_str(&text)
            .map_err(|err| CheckError::Fail(format!("invalid JSON: {err}")))?;
        let name = body.pointer("/choices/0/message/tool_calls/0/function/name");
        let Some(Value::String(name)) = name else {
            return Err(CheckError::Fail(format!(
                "no tool call: {}",
                truncate_chars(&text, 200)
            )));
        };
        Ok(format!("tool={name}"))
    })
    .await;

    run_check(&mut outcomes, "vision (data URI image)", || async {
        let image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let response = live
            .gateway(
                "/v1/chat/completions",
                &gateway_key,
                &json!({
                    "body": {
                        "model": vision_model,
                        "max_tokens": 32,
                        "messages": [{
                            "role": "user",
                            "content": [
                                { "type": "text", "text": "One word describing this image." },
                                { "type": "image_url", "image_url": { "url": image } }
                            ]
                        }]
                    }
                }),
            )
            .await?;
        let status = response.status().as_u16();
        let text = response
            .text()
            .await
            .map_err(|err| CheckError::Fail(format!("could not read response: {err}")))?;
        if status == 429 {
            return Err(CheckError::Quota(format!("upstream status 429: {}", truncate_chars(&text, 200))));
        }
        if !(200..300).contains(&status) {
            return Err(CheckError::Fail(format!("status {status}: {}", truncate_chars(&text, 200))));
        }
        let body: Value = serde_json::from_str(&text)
            .map_err(|err| CheckError::Fail(format!("invalid JSON: {err}")))?;
        Ok(format!(
            "\"{}\"",
            truncate_chars(&opt_str(body.pointer("/choices/0/message/content")), 24)
        ))
    })
    .await;

    run_check(&mut outcomes, "GET /v1/models", || async {
        let url = format!("{base}/v1/models");
        let response = live
            .client
            .get(&url)
            .timeout(timeout)
            .header("authorization", format!("Bearer {gateway_key}"))
            .send()
            .await
            .map_err(|err| {
                CheckError::Fail(format!(
                    "GET {url} — {err} (deadline {}ms)",
                    timeout.as_millis()
                ))
            })?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|err| CheckError::Fail(format!("could not read response: {err}")))?;
        if !status.is_success() {
            return Err(CheckError::Fail(format!("status {}", status.as_u16())));
        }
        let body: Value = serde_json::from_str(&text)
            .map_err(|err| CheckError::Fail(format!("invalid JSON: {err}")))?;
        let count = body
            .get("data")
            .and_then(|v| v.as_array())
            .map(|array| array.len())
            .unwrap_or(0);
        Ok(format!("{count} models"))
    })
    .await;

    let _ = (server, logs, sleep_ms);
    Ok(outcomes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_session_cookie_parses_first_segment() {
        let headers = vec![(
            "set-cookie".to_string(),
            "okr_session=abc123; Path=/; HttpOnly; SameSite=Lax".to_string(),
        )];
        let cookie = extract_session_cookie(200, "OK", &headers, "login").unwrap();
        assert_eq!(cookie, "okr_session=abc123");
    }

    #[test]
    fn extract_session_cookie_reports_missing_header() {
        let headers = vec![("content-type".to_string(), "application/json".to_string())];
        let err = extract_session_cookie(401, "Unauthorized", &headers, "login").unwrap_err();
        assert!(err.contains("without a Set-Cookie header"));
        assert!(err.contains("login → 401 Unauthorized"));
        assert!(err.contains("content-type: application/json"));
    }

    #[test]
    fn extract_session_cookie_redacts_cookie_headers() {
        let headers = vec![("cookie".to_string(), "secret=1".to_string())];
        let err = extract_session_cookie(200, "OK", &headers, "login").unwrap_err();
        assert!(err.contains("cookie: [redacted]"));
        assert!(!err.contains("secret=1"));
    }

    #[test]
    fn extract_session_cookie_rejects_malformed_value() {
        let headers = vec![("set-cookie".to_string(), "malformed".to_string())];
        let err = extract_session_cookie(200, "OK", &headers, "login").unwrap_err();
        assert!(err.contains("malformed Set-Cookie header"));
    }
}
