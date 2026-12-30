//! Deterministic mock upstream (OpenAI chat/responses/embeddings/completions/
//! moderations/images + Anthropic messages), mirroring scripts/mock-upstream.ts plus
//! extra OpenAI surfaces. Test-only; behaviour is injectable through /__control and
//! observable through /__stats.
//!
//! Env for standalone mode: MOCK_PORT (20196), MOCK_NAME (mock), MOCK_KEY (sk-dummy-123).

use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use bytes::Bytes;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::oneshot;

use crate::http::Res;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Control {
    pub fail_after: Option<u64>,
    pub always_status: Option<u16>,
    pub delay_ms: u64,
    /// Every request gets 429 + retry-after: <seconds> when set.
    pub retry_after_seconds: Option<u64>,
    /// Delay between SSE frames in the chat stream (client-abort / slow-consumer).
    pub frame_delay_ms: u64,
    /// Prefix the chat stream with raw bytes: UTF-8 BOM + comment line holding a lone 0x80.
    pub fidelity_frames: bool,
    /// Suppress the chat-stream usage frame even when the client asked for usage.
    pub omit_usage: bool,
    /// Inject a top-level x_opencode key into the first chat SSE data frame.
    pub chat_stream_x_opencode: bool,
    /// Frame terminator the chat stream emits (canonical: \n\n; mixed EOL: \r\n\n).
    pub frame_terminator: String,
    /// Answer a streaming chat request with 204 + text/event-stream and no body.
    pub stream_no_body: bool,
    /// Answer a streaming chat request with 200 + text/event-stream and send no frame.
    pub stream_empty200: bool,
    pub served: u64,
    pub total: u64,
}

impl Default for Control {
    fn default() -> Self {
        Self {
            fail_after: None,
            always_status: None,
            delay_ms: 0,
            retry_after_seconds: None,
            frame_delay_ms: 0,
            fidelity_frames: false,
            omit_usage: false,
            chat_stream_x_opencode: false,
            frame_terminator: "\n\n".to_string(),
            stream_no_body: false,
            stream_empty200: false,
            served: 0,
            total: 0,
        }
    }
}

const AUTH_FAILURE_LIMIT: usize = 20;

pub struct MockState {
    pub name: String,
    pub key: String,
    control: Mutex<Control>,
    last_anthropic_version: Mutex<Option<String>>,
    auth_failures: Mutex<Vec<String>>,
}

pub struct MockHandle {
    pub port: u16,
    pub state: Arc<MockState>,
    shutdown: Mutex<Option<oneshot::Sender<()>>>,
    join: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl MockHandle {
    pub fn base(&self) -> String {
        format!("http://127.0.0.1:{}/v1", self.port)
    }
    pub fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
    pub fn name(&self) -> &str {
        &self.state.name
    }
    pub async fn shutdown(&self) {
        if let Some(tx) = self.shutdown.lock().unwrap().take() {
            let _ = tx.send(());
        }
        let join = { self.join.lock().unwrap().take() };
        if let Some(join) = join {
            let _ = join.await;
        }
    }
}

impl Drop for MockHandle {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.lock().unwrap().take() {
            let _ = tx.send(());
        }
    }
}

/// Starts the mock upstream on 127.0.0.1:port (port 0 picks a free port).
pub async fn start_mock(port: u16, name: &str, key: &str) -> Res<MockHandle> {
    let state = Arc::new(MockState {
        name: name.to_string(),
        key: key.to_string(),
        control: Mutex::new(Control::default()),
        last_anthropic_version: Mutex::new(None),
        auth_failures: Mutex::new(Vec::new()),
    });
    let app = Router::new()
        .fallback(any(handle))
        .with_state(state.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|e| format!("mock upstream: cannot bind port {port}: {e}"))?;
    let actual = listener.local_addr()?.port();
    let (tx, rx) = oneshot::channel::<()>();
    let join = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
    });
    Ok(MockHandle {
        port: actual,
        state,
        shutdown: Mutex::new(Some(tx)),
        join: Mutex::new(Some(join)),
    })
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn now_secs() -> u64 {
    (now_ms() / 1000) as u64
}

fn json_response(status: u16, payload: &Value) -> Response {
    let body = serde_json::to_vec(payload).unwrap_or_default();
    Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, body.len().to_string())
        .body(Body::from(body))
        .expect("mock json response")
}

fn error_response(status: u16, message: &str, kind: &str, code: &str) -> Response {
    json_response(
        status,
        &json!({"error": {"message": message, "type": kind, "code": code}}),
    )
}

fn models_payload() -> Value {
    json!({
        "object": "list",
        "data": [
            {
                "id": "opencode/flint-40b-free",
                "name": "Flint 40B Free",
                "created": 1792540800u64,
                "context_length": 262144u64,
                "max_output_tokens": 65536u64,
                "capabilities": {"tools": true, "input": ["text"], "output": ["text"], "temperature": true},
                "reasoning": {"supported": true, "efforts": ["low", "medium", "high", "xhigh", "max"], "default_effort": "medium"},
                "object": "model",
                "owned_by": "opencode",
                "status": "active",
                "enabled": true
            },
            {
                "id": "opencode/hy4-flash-free",
                "name": "Hy4 flash Free",
                "created": 1794787200u64,
                "context_length": 1048576u64,
                "max_output_tokens": 65536u64,
                "capabilities": {"tools": true, "input": ["text", "image"], "output": ["text"], "temperature": true},
                "reasoning": {"supported": true, "efforts": ["none", "high"], "default_effort": "high"},
                "object": "model",
                "owned_by": "opencode",
                "status": "active",
                "enabled": true
            },
            {
                "id": "opencode/big-pickle",
                "name": "Big Pickle",
                "created": 1760659200u64,
                "context_length": 200000u64,
                "max_output_tokens": 32000u64,
                "capabilities": {"tools": true, "input": ["text"], "output": ["text"], "temperature": true},
                "reasoning": {"supported": false, "efforts": [], "default_effort": null},
                "object": "model",
                "owned_by": "opencode",
                "status": "active",
                "enabled": true
            }
        ]
    })
}

async fn handle(State(state): State<Arc<MockState>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let body_bytes = axum::body::to_bytes(body, usize::MAX)
        .await
        .unwrap_or_default();
    let raw_path = parts.uri.path().to_string();
    let trimmed = raw_path.trim_end_matches('/');
    let path = if trimmed.is_empty() {
        "/".to_string()
    } else {
        trimmed.to_string()
    };

    if let Some(version) = parts
        .headers
        .get("anthropic-version")
        .and_then(|v| v.to_str().ok())
    {
        if !version.trim().is_empty() {
            *state.last_anthropic_version.lock().unwrap() = Some(version.to_string());
        }
    }

    if path == "/__stats" {
        let control = state.control.lock().unwrap().clone();
        let version = state.last_anthropic_version.lock().unwrap().clone();
        return json_response(
            200,
            &json!({
                "name": state.name,
                "served": control.served,
                "total": control.total,
                "failAfter": control.fail_after,
                "alwaysStatus": control.always_status,
                "anthropicVersion": version,
            }),
        );
    }
    if path == "/__control" {
        return handle_control(&state, &body_bytes);
    }

    let authorized = parts
        .headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .map(|v| v == format!("Bearer {}", state.key))
        .unwrap_or(false)
        || parts
            .headers
            .get("x-api-key")
            .and_then(|v| v.to_str().ok())
            .map(|v| v == state.key)
            .unwrap_or(false);
    if !authorized {
        record_auth_failure(&state, format!("missing/invalid key on {path}"));
        return error_response(
            401,
            "Invalid API key (mock)",
            "authentication_error",
            "invalid_api_key",
        );
    }

    match path.as_str() {
        "/v1/models" | "/models" => json_response(200, &models_payload()),
        "/v1/chat/completions" => handle_chat(&state, &body_bytes).await,
        "/v1/responses" => handle_responses(&state, &body_bytes).await,
        "/v1/messages" => handle_messages(&state, &body_bytes).await,
        "/v1/embeddings" => handle_embeddings(&state, &body_bytes).await,
        "/v1/completions" => handle_completions(&state, &body_bytes).await,
        "/v1/moderations" => handle_moderations(&state, &body_bytes).await,
        "/v1/images/generations" => handle_images(&state, &body_bytes).await,
        "/v1/messages/count_tokens" => {
            let body = parse_body(&body_bytes);
            let count = body
                .get("messages")
                .and_then(Value::as_array)
                .map(|a| a.len())
                .unwrap_or(0);
            json_response(200, &json!({"input_tokens": 5 + count}))
        }
        "/v1/responses/input_tokens" => {
            let body = parse_body(&body_bytes);
            let items = match body.get("input") {
                Some(Value::Array(items)) => items.len(),
                Some(Value::Null) | None => 0,
                Some(_) => 1,
            };
            json_response(
                200,
                &json!({"object": "response.input_tokens", "input_tokens": 5 + items}),
            )
        }
        _ => json_response(
            404,
            &json!({"error": {"message": format!("mock: unknown path {path}")}}),
        ),
    }
}

fn record_auth_failure(state: &Arc<MockState>, message: String) {
    let mut failures = state.auth_failures.lock().unwrap();
    failures.push(message);
    if failures.len() > AUTH_FAILURE_LIMIT {
        failures.remove(0);
    }
}

fn handle_control(state: &Arc<MockState>, body_bytes: &[u8]) -> Response {
    let body = parse_body(body_bytes);
    let mut control = state.control.lock().unwrap();
    if body.get("reset").and_then(Value::as_bool) == Some(true) {
        *control = Control::default();
        *state.last_anthropic_version.lock().unwrap() = None;
        state.auth_failures.lock().unwrap().clear();
    }
    macro_rules! set_opt_u64 {
        ($field:ident, $key:literal) => {
            if let Some(value) = body.get($key) {
                if value.is_null() {
                    control.$field = None;
                } else if let Some(n) = value.as_u64() {
                    control.$field = Some(n);
                }
            }
        };
    }
    macro_rules! set_u64 {
        ($field:ident, $key:literal) => {
            if let Some(n) = body.get($key).and_then(Value::as_u64) {
                control.$field = n;
            }
        };
    }
    macro_rules! set_bool {
        ($field:ident, $key:literal) => {
            if let Some(b) = body.get($key).and_then(Value::as_bool) {
                control.$field = b;
            }
        };
    }
    set_opt_u64!(fail_after, "failAfter");
    if let Some(value) = body.get("alwaysStatus") {
        control.always_status = if value.is_null() {
            None
        } else {
            value.as_u64().map(|n| n as u16)
        };
    }
    set_u64!(delay_ms, "delayMs");
    set_opt_u64!(retry_after_seconds, "retryAfterSeconds");
    set_u64!(frame_delay_ms, "frameDelayMs");
    set_bool!(fidelity_frames, "fidelityFrames");
    set_bool!(omit_usage, "omitUsage");
    set_bool!(chat_stream_x_opencode, "chatStreamXOpencode");
    if let Some(term) = body.get("frameTerminator").and_then(Value::as_str) {
        control.frame_terminator = term.to_string();
    }
    set_bool!(stream_no_body, "streamNoBody");
    set_bool!(stream_empty200, "streamEmpty200");
    let mut payload = serde_json::to_value(&*control).unwrap_or_else(|_| json!({}));
    let failures = state.auth_failures.lock().unwrap();
    let tail: Vec<Value> = failures
        .iter()
        .rev()
        .take(5)
        .rev()
        .map(|message| json!(message))
        .collect();
    payload["authFailures"] = json!(tail);
    json_response(200, &payload)
}

fn parse_body(bytes: &[u8]) -> Value {
    if bytes.is_empty() {
        return json!({});
    }
    serde_json::from_slice(bytes).unwrap_or_else(|_| json!({}))
}

/// Gate: counts totals, injects failures/delays, returns the control snapshot used for
/// the rest of the request.
fn gate_locked(state: &Arc<MockState>) -> Result<Control, Response> {
    let mut control = state.control.lock().unwrap();
    control.total += 1;
    if let Some(seconds) = control.retry_after_seconds {
        let body = json!({"error": {"message": format!("mock retry-after {seconds}s"), "type": "rate_limit_error", "code": "provider.free-limit"}});
        let encoded = serde_json::to_vec(&body).unwrap_or_default();
        let response = Response::builder()
            .status(StatusCode::TOO_MANY_REQUESTS)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_LENGTH, encoded.len().to_string())
            .header(header::RETRY_AFTER, seconds.to_string())
            .body(Body::from(encoded))
            .expect("retry-after response");
        return Err(response);
    }
    if let Some(status) = control.always_status {
        let message = format!("mock forced status {status}");
        return Err(error_response(
            status,
            &message,
            "rate_limit_error",
            "provider.free-limit",
        ));
    }
    if let Some(fail_after) = control.fail_after {
        if control.served >= fail_after {
            return Err(error_response(
                429,
                "Free usage limit reached (mock).",
                "rate_limit_error",
                "provider.free-limit",
            ));
        }
    }
    control.served += 1;
    Ok(control.clone())
}

async fn gate(state: &Arc<MockState>) -> Result<Control, Response> {
    let snapshot = gate_locked(state)?;
    if snapshot.delay_ms > 0 {
        tokio::time::sleep(Duration::from_millis(snapshot.delay_ms)).await;
    }
    Ok(snapshot)
}

fn text_of(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => {
            let mut pieces = Vec::new();
            for part in parts {
                if part.get("type").and_then(Value::as_str) == Some("text") {
                    pieces.push(
                        part.get("text")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    );
                } else {
                    pieces.push(String::new());
                }
            }
            pieces.join(" ")
        }
        _ => String::new(),
    }
}

fn has_image(content: Option<&Value>) -> bool {
    let Some(Value::Array(parts)) = content else {
        return false;
    };
    parts.iter().any(|part| {
        matches!(
            part.get("type").and_then(Value::as_str),
            Some("image_url") | Some("image") | Some("input_image")
        )
    })
}

fn wants_tool(body: &Value) -> bool {
    let Some(Value::Array(tools)) = body.get("tools") else {
        return false;
    };
    if tools.is_empty() {
        return false;
    }
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut text = String::new();
    for message in &messages {
        text.push_str(&text_of(message.get("content").unwrap_or(&Value::Null)));
        text.push(' ');
    }
    if let Some(Value::String(input)) = body.get("input") {
        text.push_str(input);
    }
    let text = text.to_lowercase();
    text.contains("call the tool") || text.contains("use the tool") || text.contains("weather")
}

fn tool_name(body: &Value) -> String {
    let tools = body.get("tools").and_then(Value::as_array);
    let Some(first) = tools.and_then(|tools| tools.first()) else {
        return "get_weather".to_string();
    };
    if let Some(name) = first.get("name").and_then(Value::as_str) {
        return name.to_string();
    }
    first
        .get("function")
        .and_then(|f| f.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("get_weather")
        .to_string()
}

fn reply_for(body: &Value, surface: &str, name: &str) -> String {
    let messages = body
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let last = messages.last();
    let user_text = match last {
        Some(message) => text_of(message.get("content").unwrap_or(&Value::Null)),
        None => match body.get("input") {
            Some(Value::String(input)) => input.clone(),
            _ => String::new(),
        },
    };
    let marker = Regex::new(r"(?i)say the word:\s*(\w+)")
        .unwrap()
        .captures(&user_text)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str().to_string());
    if let Some(marker) = marker {
        return marker;
    }
    if has_image(last.and_then(|m| m.get("content"))) {
        return "image".to_string();
    }
    let count = Regex::new(r"(?i)count from 1 to (\d+)")
        .unwrap()
        .captures(&user_text)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<usize>().ok());
    if let Some(count) = count {
        let limit = count.min(5);
        return (1..=limit)
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join(", ");
    }
    let lower = user_text.to_lowercase();
    if lower.contains("failover") {
        return format!("ok from {name} (failover)");
    }
    if lower.contains("ping") {
        return format!("pong from {name}");
    }
    match surface {
        "messages" => format!("mock messages reply from {name}"),
        "responses" => format!("mock responses reply from {name}"),
        _ => format!("mock chat reply from {name}"),
    }
}

struct Usage {
    prompt_tokens: u64,
    completion_tokens: u64,
    total_tokens: u64,
    reasoning_tokens: u64,
}

fn usage_for(text: &str, reasoning: bool, name: &str) -> Usage {
    let prompt_tokens = 7 + if name == "mock" { 0 } else { 1 };
    let completion_tokens = ((text.len() as f64 / 4.0).ceil() as u64).max(1);
    Usage {
        prompt_tokens,
        completion_tokens,
        total_tokens: prompt_tokens + completion_tokens,
        reasoning_tokens: if reasoning { 12 } else { 0 },
    }
}

fn reasoning_requested(body: &Value, surface: &str) -> bool {
    match surface {
        "chat" => {
            matches!(body.get("reasoning_effort").and_then(Value::as_str), Some(value) if value != "none")
        }
        "responses" => body
            .get("reasoning")
            .and_then(|r| r.get("effort"))
            .and_then(Value::as_str)
            .map(|s| !s.is_empty())
            .unwrap_or(false),
        _ => body.get("thinking").map(|v| !v.is_null()).unwrap_or(false),
    }
}

fn sse_frame(terminator: &str, event: Option<&str>, data: &Value) -> Vec<u8> {
    let mut out = String::new();
    if let Some(event) = event {
        out.push_str(&format!("event: {event}\n"));
    }
    let data_text = match data {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    out.push_str(&format!("data: {data_text}"));
    out.push_str(terminator);
    out.into_bytes()
}

/// Builds an SSE response from (bytes, delay_before_ms) chunks.
fn sse_response(chunks: Vec<(Vec<u8>, u64)>) -> Response {
    let stream = futures_util::stream::unfold(chunks.into_iter(), |mut iter| async move {
        let (bytes, delay) = iter.next()?;
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
        Some((Ok::<Bytes, std::io::Error>(Bytes::from(bytes)), iter))
    });
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONNECTION, "keep-alive")
        .body(Body::from_stream(stream))
        .expect("mock sse response")
}

fn chat_chunk(model: &str, choices: Value) -> Value {
    json!({
        "id": "chatcmpl-mock",
        "object": "chat.completion.chunk",
        "created": now_ms(),
        "model": model,
        "choices": choices,
    })
}

async fn handle_chat(state: &Arc<MockState>, body_bytes: &[u8]) -> Response {
    let body = parse_body(body_bytes);
    let control = match gate(state).await {
        Ok(control) => control,
        Err(response) => return response,
    };
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("mock-model")
        .to_string();
    let stream = body.get("stream").and_then(Value::as_bool) == Some(true);
    if stream && control.stream_no_body {
        return Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .body(Body::empty())
            .expect("204 response");
    }
    if stream && control.stream_empty200 {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .header(header::CACHE_CONTROL, "no-cache")
            .body(Body::empty())
            .expect("empty 200 response");
    }
    let include_usage = body
        .get("stream_options")
        .and_then(|o| o.get("include_usage"))
        .and_then(Value::as_bool)
        == Some(true);
    let reasoning = reasoning_requested(&body, "chat");
    let use_tool = wants_tool(&body);
    let terminator = control.frame_terminator.as_str();

    if use_tool {
        let name = tool_name(&body);
        let call = json!({"id": "call_mock_1", "type": "function", "function": {"name": name, "arguments": "{\"city\":\"Hanoi\"}"}});
        if stream {
            let mut chunks = Vec::new();
            chunks.push((sse_frame(terminator, None, &chat_chunk(&model, json!([{"index": 0, "delta": {"role": "assistant", "content": null}, "finish_reason": null}]))), 0));
            chunks.push((sse_frame(terminator, None, &chat_chunk(&model, json!([{"index": 0, "delta": {"tool_calls": [{"index": 0, "id": "call_mock_1", "type": "function", "function": {"name": name, "arguments": "{\"city\":\"Hanoi\"}"}}]}, "finish_reason": null}]))), 0));
            chunks.push((
                sse_frame(
                    terminator,
                    None,
                    &chat_chunk(
                        &model,
                        json!([{"index": 0, "delta": {}, "finish_reason": "tool_calls"}]),
                    ),
                ),
                0,
            ));
            if include_usage && !control.omit_usage {
                let chunk = json!({"id": "chatcmpl-mock", "object": "chat.completion.chunk", "created": now_ms(), "model": model, "choices": [], "usage": {"prompt_tokens": 9, "completion_tokens": 8, "total_tokens": 17}});
                chunks.push((sse_frame(terminator, None, &chunk), 0));
            }
            chunks.push((sse_frame(terminator, None, &json!("[DONE]")), 0));
            return sse_response(chunks);
        }
        return json_response(
            200,
            &json!({
                "id": "chatcmpl-mock",
                "object": "chat.completion",
                "created": now_ms(),
                "model": model,
                "choices": [{"index": 0, "message": {"role": "assistant", "content": null, "tool_calls": [call]}, "finish_reason": "tool_calls"}],
                "usage": {"prompt_tokens": 9, "completion_tokens": 8, "total_tokens": 17}
            }),
        );
    }

    let reply = reply_for(&body, "chat", &state.name);
    let usage = usage_for(&reply, reasoning, &state.name);
    if stream {
        let mut chunks: Vec<(Vec<u8>, u64)> = Vec::new();
        if control.fidelity_frames {
            chunks.push((vec![0xef, 0xbb, 0xbf], 0));
            chunks.push((vec![0x3a, 0x20, 0x80, 0x0a, 0x0a], 0));
        }
        let mut first = chat_chunk(
            &model,
            json!([{"index": 0, "delta": {"role": "assistant", "content": ""}, "finish_reason": null}]),
        );
        if control.chat_stream_x_opencode {
            first["x_opencode"] = json!({"session_id": "ses_mock_stream_should_be_stripped"});
        }
        chunks.push((sse_frame(terminator, None, &first), 0));
        if reasoning {
            chunks.push((
                sse_frame(terminator, None, &chat_chunk(&model, json!([{"index": 0, "delta": {"reasoning_content": "thinking about it"}, "finish_reason": null}]))),
                control.frame_delay_ms,
            ));
        }
        for word in reply.split(' ') {
            chunks.push((
                sse_frame(terminator, None, &chat_chunk(&model, json!([{"index": 0, "delta": {"content": format!("{word} ")}, "finish_reason": null}]))),
                control.frame_delay_ms,
            ));
        }
        chunks.push((
            sse_frame(
                terminator,
                None,
                &chat_chunk(
                    &model,
                    json!([{"index": 0, "delta": {}, "finish_reason": "stop"}]),
                ),
            ),
            0,
        ));
        if include_usage && !control.omit_usage {
            let chunk = json!({
                "id": "chatcmpl-mock",
                "object": "chat.completion.chunk",
                "created": now_ms(),
                "model": model,
                "choices": [],
                "usage": {
                    "prompt_tokens": usage.prompt_tokens,
                    "completion_tokens": usage.completion_tokens,
                    "total_tokens": usage.total_tokens,
                    "completion_tokens_details": {"reasoning_tokens": usage.reasoning_tokens},
                    "prompt_tokens_details": {"cached_tokens": 3}
                }
            });
            chunks.push((sse_frame(terminator, None, &chunk), 0));
        }
        chunks.push((sse_frame(terminator, None, &json!("[DONE]")), 0));
        return sse_response(chunks);
    }

    let mut message = Map::new();
    message.insert("role".into(), json!("assistant"));
    message.insert("content".into(), json!(reply));
    if reasoning {
        message.insert("reasoning_content".into(), json!("thought briefly"));
    }
    json_response(
        200,
        &json!({
            "id": "chatcmpl-mock",
            "object": "chat.completion",
            "created": now_ms(),
            "model": model,
            "choices": [{"index": 0, "message": Value::Object(message), "finish_reason": "stop"}],
            "usage": {
                "prompt_tokens": usage.prompt_tokens,
                "completion_tokens": usage.completion_tokens,
                "total_tokens": usage.total_tokens,
                "completion_tokens_details": {"reasoning_tokens": usage.reasoning_tokens},
                "prompt_tokens_details": {"cached_tokens": 3}
            },
            "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
        }),
    )
}

async fn handle_responses(state: &Arc<MockState>, body_bytes: &[u8]) -> Response {
    let body = parse_body(body_bytes);
    let control = match gate(state).await {
        Ok(control) => control,
        Err(response) => return response,
    };
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("mock-model")
        .to_string();
    let stream = body.get("stream").and_then(Value::as_bool) == Some(true);
    let reasoning = reasoning_requested(&body, "responses");
    let use_tool = wants_tool(&body);
    let id = "resp_mock_1";
    let terminator = control.frame_terminator.as_str();

    if use_tool {
        let name = tool_name(&body);
        let payload = json!({
            "id": id,
            "object": "response",
            "created_at": now_ms(),
            "status": "completed",
            "model": model,
            "output": [{"type": "function_call", "id": "fc_mock_1", "call_id": "call_mock_1", "name": name, "arguments": "{\"city\":\"Hanoi\"}", "status": "completed"}],
            "output_text": "",
            "usage": {"input_tokens": 9, "output_tokens": 8, "total_tokens": 17},
            "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
        });
        if stream {
            let mut created = payload.clone();
            created["status"] = json!("in_progress");
            created["output"] = json!([]);
            created["usage"] = Value::Null;
            return sse_response(vec![
                (
                    sse_frame(
                        terminator,
                        Some("response.created"),
                        &json!({"type": "response.created", "sequence_number": 0, "response": created}),
                    ),
                    0,
                ),
                (
                    sse_frame(
                        terminator,
                        Some("response.completed"),
                        &json!({"type": "response.completed", "sequence_number": 1, "response": payload}),
                    ),
                    0,
                ),
            ]);
        }
        return json_response(200, &payload);
    }

    let reply = reply_for(&body, "responses", &state.name);
    let usage = usage_for(&reply, reasoning, &state.name);
    let reasoning_payload = if reasoning {
        json!({"effort": body.get("reasoning").and_then(|r| r.get("effort")).cloned().unwrap_or(Value::Null), "summary": "brief"})
    } else {
        json!({"effort": null, "summary": null})
    };
    let payload = json!({
        "id": id,
        "object": "response",
        "created_at": now_ms(),
        "status": "completed",
        "model": model,
        "output": [{
            "id": "msg_mock_1",
            "type": "message",
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "text": reply, "annotations": []}]
        }],
        "output_text": reply,
        "reasoning": reasoning_payload,
        "usage": {
            "input_tokens": usage.prompt_tokens,
            "output_tokens": usage.completion_tokens,
            "total_tokens": usage.total_tokens,
            "input_tokens_details": {"cached_tokens": 2},
            "output_tokens_details": {"reasoning_tokens": usage.reasoning_tokens}
        },
        "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
    });
    if stream {
        let mut created = payload.clone();
        created["status"] = json!("in_progress");
        created["output"] = json!([]);
        created["usage"] = Value::Null;
        let item = payload["output"][0].clone();
        return sse_response(vec![
            (
                sse_frame(
                    terminator,
                    Some("response.created"),
                    &json!({"type": "response.created", "sequence_number": 0, "response": created}),
                ),
                0,
            ),
            (
                sse_frame(
                    terminator,
                    Some("response.output_item.added"),
                    &json!({"type": "response.output_item.added", "sequence_number": 1, "output_index": 0, "item": item}),
                ),
                0,
            ),
            (
                sse_frame(
                    terminator,
                    Some("response.output_text.delta"),
                    &json!({"type": "response.output_text.delta", "sequence_number": 2, "item_id": "msg_mock_1", "output_index": 0, "content_index": 0, "delta": reply}),
                ),
                0,
            ),
            (
                sse_frame(
                    terminator,
                    Some("response.output_text.done"),
                    &json!({"type": "response.output_text.done", "sequence_number": 3, "item_id": "msg_mock_1", "output_index": 0, "content_index": 0, "text": reply}),
                ),
                0,
            ),
            (
                sse_frame(
                    terminator,
                    Some("response.completed"),
                    &json!({"type": "response.completed", "sequence_number": 4, "response": payload}),
                ),
                0,
            ),
        ]);
    }
    json_response(200, &payload)
}

async fn handle_messages(state: &Arc<MockState>, body_bytes: &[u8]) -> Response {
    let body = parse_body(body_bytes);
    let control = match gate(state).await {
        Ok(control) => control,
        Err(response) => return response,
    };
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("mock-model")
        .to_string();
    let stream = body.get("stream").and_then(Value::as_bool) == Some(true);
    let reasoning = reasoning_requested(&body, "messages");
    let use_tool = wants_tool(&body);
    let id = "msg_mock_1";
    let terminator = control.frame_terminator.as_str();

    if use_tool {
        let name = tool_name(&body);
        let payload = json!({
            "id": id,
            "type": "message",
            "role": "assistant",
            "model": model,
            "content": [{"type": "tool_use", "id": "toolu_mock_1", "name": name, "input": {"city": "Hanoi"}}],
            "stop_reason": "tool_use",
            "stop_sequence": null,
            "usage": {"input_tokens": 9, "output_tokens": 8, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
            "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
        });
        if stream {
            let mut started = payload.clone();
            started["content"] = json!([]);
            started["usage"] = json!({"input_tokens": 9, "output_tokens": 0});
            let block = payload["content"][0].clone();
            return sse_response(vec![
                (
                    sse_frame(
                        terminator,
                        Some("message_start"),
                        &json!({"type": "message_start", "message": started}),
                    ),
                    0,
                ),
                (
                    sse_frame(
                        terminator,
                        Some("content_block_start"),
                        &json!({"type": "content_block_start", "index": 0, "content_block": block}),
                    ),
                    0,
                ),
                (
                    sse_frame(
                        terminator,
                        Some("content_block_stop"),
                        &json!({"type": "content_block_stop", "index": 0}),
                    ),
                    0,
                ),
                (
                    sse_frame(
                        terminator,
                        Some("message_delta"),
                        &json!({"type": "message_delta", "delta": {"stop_reason": "tool_use", "stop_sequence": null}, "usage": {"output_tokens": 8}}),
                    ),
                    0,
                ),
                (
                    sse_frame(
                        terminator,
                        Some("message_stop"),
                        &json!({"type": "message_stop"}),
                    ),
                    0,
                ),
            ]);
        }
        return json_response(200, &payload);
    }

    let reply = reply_for(&body, "messages", &state.name);
    let usage = usage_for(&reply, reasoning, &state.name);
    let payload = json!({
        "id": id,
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [{"type": "text", "text": reply}],
        "stop_reason": "end_turn",
        "stop_sequence": null,
        "usage": {
            "input_tokens": usage.prompt_tokens,
            "output_tokens": usage.completion_tokens,
            "cache_read_input_tokens": if reasoning { 5 } else { 0 },
            "cache_creation_input_tokens": 0
        },
        "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
    });
    if stream {
        let mut started = payload.clone();
        started["content"] = json!([]);
        started["usage"] = json!({"input_tokens": usage.prompt_tokens, "output_tokens": 0, "cache_read_input_tokens": 5, "cache_creation_input_tokens": 0});
        let mut chunks = vec![(
            sse_frame(
                terminator,
                Some("message_start"),
                &json!({"type": "message_start", "message": started}),
            ),
            0,
        )];
        if reasoning {
            chunks.push((sse_frame(terminator, Some("content_block_start"), &json!({"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": "", "signature": ""}})), 0));
            chunks.push((sse_frame(terminator, Some("content_block_delta"), &json!({"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "thinking about it"}})), 0));
            chunks.push((sse_frame(terminator, Some("content_block_delta"), &json!({"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "sig_mock"}})), 0));
            chunks.push((
                sse_frame(
                    terminator,
                    Some("content_block_stop"),
                    &json!({"type": "content_block_stop", "index": 0}),
                ),
                0,
            ));
            chunks.push((sse_frame(terminator, Some("content_block_start"), &json!({"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}})), 0));
            chunks.push((sse_frame(terminator, Some("content_block_delta"), &json!({"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": reply}})), 0));
            chunks.push((
                sse_frame(
                    terminator,
                    Some("content_block_stop"),
                    &json!({"type": "content_block_stop", "index": 1}),
                ),
                0,
            ));
        } else {
            chunks.push((sse_frame(terminator, Some("content_block_start"), &json!({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})), 0));
            chunks.push((sse_frame(terminator, Some("content_block_delta"), &json!({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": reply}})), 0));
            chunks.push((
                sse_frame(
                    terminator,
                    Some("content_block_stop"),
                    &json!({"type": "content_block_stop", "index": 0}),
                ),
                0,
            ));
        }
        chunks.push((sse_frame(terminator, Some("message_delta"), &json!({"type": "message_delta", "delta": {"stop_reason": "end_turn", "stop_sequence": null}, "usage": {"output_tokens": usage.completion_tokens}})), 0));
        chunks.push((
            sse_frame(
                terminator,
                Some("message_stop"),
                &json!({"type": "message_stop"}),
            ),
            0,
        ));
        return sse_response(chunks);
    }
    json_response(200, &payload)
}

async fn handle_embeddings(state: &Arc<MockState>, body_bytes: &[u8]) -> Response {
    let body = parse_body(body_bytes);
    if let Err(response) = gate(state).await {
        return response;
    }
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("mock-model")
        .to_string();
    let items = match body.get("input") {
        Some(Value::Array(items)) => items.len(),
        Some(Value::Null) | None => 0,
        Some(_) => 1,
    };
    let dimensions = body.get("dimensions").and_then(Value::as_u64).unwrap_or(4);
    let length = dimensions.clamp(1, 8) as usize;
    let vector: Vec<f64> = (0..length)
        .map(|index| {
            let raw = (items + index + 1) as f64 / 10.0;
            (raw * 100.0).round() / 100.0
        })
        .collect();
    let prompt_tokens = 7 + items as u64;
    json_response(
        200,
        &json!({
            "object": "list",
            "data": [{"object": "embedding", "index": 0, "embedding": vector}],
            "model": model,
            "usage": {"prompt_tokens": prompt_tokens, "total_tokens": prompt_tokens},
            "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
        }),
    )
}

async fn handle_completions(state: &Arc<MockState>, body_bytes: &[u8]) -> Response {
    let body = parse_body(body_bytes);
    let control = match gate(state).await {
        Ok(control) => control,
        Err(response) => return response,
    };
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("mock-model")
        .to_string();
    let stream = body.get("stream").and_then(Value::as_bool) == Some(true);
    let text = format!("mock completion from {}", state.name);
    let terminator = control.frame_terminator.as_str();
    if stream {
        let chunk = json!({"id": "cmpl-mock", "object": "text_completion", "created": now_ms(), "model": model, "choices": [{"text": text, "index": 0, "finish_reason": "stop"}]});
        return sse_response(vec![
            (sse_frame(terminator, None, &chunk), 0),
            (sse_frame(terminator, None, &json!("[DONE]")), 0),
        ]);
    }
    json_response(
        200,
        &json!({
            "id": "cmpl-mock",
            "object": "text_completion",
            "created": now_ms(),
            "model": model,
            "choices": [{"text": text, "index": 0, "logprobs": null, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 7, "completion_tokens": 4, "total_tokens": 11},
            "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
        }),
    )
}

async fn handle_moderations(state: &Arc<MockState>, body_bytes: &[u8]) -> Response {
    let body = parse_body(body_bytes);
    if let Err(response) = gate(state).await {
        return response;
    }
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("mock-model")
        .to_string();
    json_response(
        200,
        &json!({
            "id": "modr-mock",
            "model": model,
            "results": [{"flagged": false, "categories": {}, "category_scores": {}}],
            "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
        }),
    )
}

async fn handle_images(state: &Arc<MockState>, _body_bytes: &[u8]) -> Response {
    if let Err(response) = gate(state).await {
        return response;
    }
    json_response(
        200,
        &json!({
            "created": now_secs(),
            "data": [{"url": "https://mock.example/image.png"}],
            "x_opencode": {"session_id": "ses_mock_should_be_stripped"}
        }),
    )
}

/// Unit-level checks for the deterministic doubles (no server needed).
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_defaults_match_ts_mock() {
        let control = Control::default();
        assert_eq!(control.frame_terminator, "\n\n");
        assert_eq!(control.served, 0);
        assert_eq!(control.total, 0);
        assert_eq!(control.delay_ms, 0);
    }

    #[test]
    fn reply_markers_drive_tool_vision_reasoning_replies() {
        let ping = json!({"messages": [{"role": "user", "content": "ping"}]});
        assert_eq!(reply_for(&ping, "chat", "mockA"), "pong from mockA");
        let word = json!({"messages": [{"role": "user", "content": "Say the word: router"}]});
        assert_eq!(reply_for(&word, "chat", "mock"), "router");
        let count = json!({"messages": [{"role": "user", "content": "Count from 1 to 3."}]});
        assert_eq!(reply_for(&count, "chat", "mock"), "1, 2, 3");
        let image = json!({"messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:x"}}]}]});
        assert_eq!(reply_for(&image, "chat", "mock"), "image");
        let plain = json!({"messages": [{"role": "user", "content": "hi"}]});
        assert_eq!(
            reply_for(&plain, "messages", "mock"),
            "mock messages reply from mock"
        );
        assert_eq!(
            reply_for(&plain, "responses", "mock"),
            "mock responses reply from mock"
        );
    }

    #[test]
    fn usage_scales_with_name_and_text() {
        let named = usage_for("12345678", false, "mockA");
        assert_eq!(named.prompt_tokens, 8);
        assert_eq!(named.completion_tokens, 2);
        assert_eq!(named.total_tokens, 10);
        assert_eq!(named.reasoning_tokens, 0);
        let reasoning = usage_for("x", true, "mock");
        assert_eq!(reasoning.prompt_tokens, 7);
        assert_eq!(reasoning.completion_tokens, 1);
        assert_eq!(reasoning.reasoning_tokens, 12);
    }

    #[test]
    fn tool_detection_matches_explicit_requests_only() {
        let tools = json!([{"type": "function", "function": {"name": "get_weather"}}]);
        let plain = json!({"tools": tools, "messages": [{"role": "user", "content": "ping"}]});
        assert!(!wants_tool(&plain));
        let ask = json!({"tools": tools, "messages": [{"role": "user", "content": "What is the weather?"}]});
        assert!(wants_tool(&ask));
        assert_eq!(tool_name(&ask), "get_weather");
        let responses =
            json!({"tools": [{"type": "function", "name": "lookup"}], "input": "use the tool"});
        assert!(wants_tool(&responses));
        assert_eq!(tool_name(&responses), "lookup");
    }
}
