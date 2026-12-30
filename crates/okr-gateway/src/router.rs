//! Axum gateway router: preflight, pre-body auth, per-key limits/quotas, models route,
//! catch-all not-found/method handling and mounting of the proxy pipeline.

use crate::auth::{authenticate, AuthFailure};
use crate::cors::{apply_cors_response_headers, preflight_headers};
use crate::logging::{
    emit_request_start, log_rejected_request, record_request_log, RequestLogInput,
};
use crate::proxy::{proxy_route_for, run_proxy_task, IncomingProxyRequest, Out, ResponseHead};
use crate::security_headers::apply_security_headers;
use crate::state::{GatewayRequestState, GatewayState, RequestStartEvent};
use axum::body::{Body, Bytes};
use axum::extract::State;
use axum::response::Response;
use axum::Router;
use chrono::{Datelike, Duration, TimeZone, Utc};
use futures_util::stream::{self, StreamExt};
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, StatusCode};
use okr_core::errors::{unknown_endpoint_message, ApiError, ErrorType};
use okr_core::models::MAX_MODEL_ID_CHARS;
use okr_core::types::{now_ms, ApiKeyRow, ModelRow, Surface};
use serde_json::{json, Map, Value};
use std::net::IpAddr;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use tokio::sync::{mpsc, watch};

pub const ROUTER_REQUEST_ID_HEADER: &str = "x-opencode-router-request-id";

/// Builds the gateway router. Mount it with merge(gateway_router(state)) (or nest it)
/// before the root fallback; it claims /v1 and /v1/* only.
pub fn gateway_router(state: GatewayState) -> Router {
    Router::new()
        .route("/v1", axum::routing::any(gateway_dispatch))
        .route("/v1/{*rest}", axum::routing::any(gateway_dispatch))
        .with_state(state)
}

struct ActiveGuard {
    counter: Arc<AtomicI64>,
    armed: bool,
}

impl ActiveGuard {
    fn new(counter: Arc<AtomicI64>) -> Self {
        counter.fetch_add(1, Ordering::SeqCst);
        Self {
            counter,
            armed: true,
        }
    }
}

impl Drop for ActiveGuard {
    fn drop(&mut self) {
        if self.armed {
            self.armed = false;
            let _ = self
                .counter
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |value| {
                    Some((value - 1).max(0))
                });
        }
    }
}

struct CancelGuard {
    tx: watch::Sender<bool>,
}

impl Drop for CancelGuard {
    fn drop(&mut self) {
        let _ = self.tx.send(true);
    }
}

struct RequestGuards {
    _active: ActiveGuard,
    _cancel: CancelGuard,
}

fn attach_guards(response: Response, guards: RequestGuards) -> Response {
    let (parts, body) = response.into_parts();
    let stream = body.into_data_stream();
    let guarded = stream::unfold((stream, guards), |(mut stream, guards)| async move {
        match stream.next().await {
            Some(Ok(chunk)) => Some((Ok::<Bytes, std::io::Error>(chunk), (stream, guards))),
            Some(Err(error)) => Some((
                Err(std::io::Error::other(error.to_string())),
                (stream, guards),
            )),
            None => {
                drop(guards);
                None
            }
        }
    });
    Response::from_parts(parts, Body::from_stream(guarded))
}

fn channel_response(
    head: ResponseHead,
    rx: mpsc::Receiver<Out>,
    guards: RequestGuards,
) -> Response {
    let stream = stream::unfold((rx, guards), |(mut rx, guards)| async move {
        loop {
            match rx.recv().await {
                Some(Out::Chunk(bytes)) => {
                    return Some((Ok::<Bytes, std::io::Error>(bytes), (rx, guards)));
                }
                Some(Out::Head(_)) => continue,
                None => {
                    drop(guards);
                    return None;
                }
            }
        }
    });
    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() =
        StatusCode::from_u16(head.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    *response.headers_mut() = head.headers;
    response
}

fn header_string(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(|s| s.to_string())
}

fn client_ip(extensions: &http::Extensions, headers: &HeaderMap, state: &GatewayState) -> String {
    if let Some(crate::state::ClientIp(ip)) = extensions.get::<crate::state::ClientIp>() {
        return ip.clone();
    }
    if let Some(axum::extract::ConnectInfo(addr)) =
        extensions.get::<axum::extract::ConnectInfo<SocketAddr>>()
    {
        return addr.ip().to_string();
    }
    // Fall back to the rightmost valid X-Forwarded-For hop only when TRUST_PROXY is enabled:
    // proxies append the peer they saw, so the left of the list is client-controlled.
    if let Some(forwarded) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        for candidate in forwarded.rsplit(',') {
            let Ok(ip) = candidate.trim().parse::<IpAddr>() else {
                continue;
            };
            match &state.config.trust_proxy {
                okr_core::config::TrustProxySetting::Bool(false) => break,
                okr_core::config::TrustProxySetting::Bool(true) => return ip.to_string(),
                okr_core::config::TrustProxySetting::List(entries) => {
                    if entries.iter().any(|entry| trusted_entry_matches(ip, entry)) {
                        continue;
                    }
                    return ip.to_string();
                }
            }
        }
    }
    "unknown".to_string()
}

/// Maps a /v1/* URL onto the compatible surface used for error shapes.
pub fn surface_for_url(url: &str) -> Surface {
    let cut = [url.find('?'), url.find('#')].into_iter().flatten().min();
    let path = match cut {
        Some(index) => &url[..index],
        None => url,
    };
    if path == "/v1/models" || path.starts_with("/v1/models/") {
        return Surface::Chat;
    }
    if path == "/v1/chat" || path.starts_with("/v1/chat/") {
        return Surface::Chat;
    }
    if path == "/v1/responses" || path.starts_with("/v1/responses/") {
        return Surface::Responses;
    }
    if path == "/v1/messages" || path.starts_with("/v1/messages/") {
        return Surface::Messages;
    }
    if path == "/v1/embeddings" || path.starts_with("/v1/embeddings/") {
        return Surface::Embeddings;
    }
    Surface::Chat
}

fn known_methods_for(path: &str) -> Option<&'static [&'static str]> {
    match path {
        "/v1/chat/completions"
        | "/v1/completions"
        | "/v1/responses"
        | "/v1/responses/input_tokens"
        | "/v1/messages"
        | "/v1/messages/count_tokens"
        | "/v1/embeddings"
        | "/v1/moderations"
        | "/v1/images/generations"
        | "/v1/audio/speech"
        | "/v1/audio/transcriptions"
        | "/v1/audio/translations" => Some(&["POST"]),
        "/v1/models" => Some(&["GET", "HEAD"]),
        _ if path.starts_with("/v1/models/") => Some(&["GET", "HEAD"]),
        _ => None,
    }
}

fn route_surface_name(path: &str) -> &'static str {
    match path {
        "/v1/chat/completions"
        | "/v1/completions"
        | "/v1/moderations"
        | "/v1/images/generations"
        | "/v1/audio/speech"
        | "/v1/audio/transcriptions"
        | "/v1/audio/translations" => "chat",
        "/v1/responses" | "/v1/responses/input_tokens" => "responses",
        "/v1/messages" | "/v1/messages/count_tokens" => "messages",
        "/v1/embeddings" => "embeddings",
        "/v1/models" => "models",
        _ if path.starts_with("/v1/models/") => "models",
        _ => "chat",
    }
}

fn key_ip_allowed(key: &ApiKeyRow, client_ip: &str) -> bool {
    if key.allowed_cidrs.is_empty() {
        return true;
    }
    let Ok(ip) = client_ip.parse::<IpAddr>() else {
        return false;
    };
    key.allowed_cidrs.iter().any(|raw| {
        let trimmed = raw.trim();
        if let Ok(net) = trimmed.parse::<ipnet::IpNet>() {
            net.contains(&ip)
        } else if let Ok(single) = trimmed.parse::<IpAddr>() {
            single == ip
        } else {
            false
        }
    })
}

fn trusted_entry_matches(ip: IpAddr, entry: &str) -> bool {
    let trimmed = entry.trim();
    if let Ok(parsed) = trimmed.parse::<IpAddr>() {
        return parsed == ip;
    }
    if let Ok(net) = trimmed.parse::<ipnet::IpNet>() {
        return net.contains(&ip);
    }
    false
}

/// Percent-decodes the path parameter the way the TS router (find-my-way) decodes
/// `/v1/models/:id` wildcards. Valid `%HH` UTF-8 sequences decode; malformed input keeps
/// its original text instead of failing the lookup.
fn percent_decode_path(value: &str) -> String {
    if !value.contains('%') {
        return value.to_string();
    }
    let bytes = value.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = |b: u8| -> Option<u8> {
                match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                }
            };
            if let (Some(high), Some(low)) = (hex(bytes[index + 1]), hex(bytes[index + 2])) {
                out.push((high << 4) | low);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| value.to_string())
}

fn is_anthropic_request(headers: &HeaderMap) -> bool {
    headers.get_all("anthropic-version").iter().any(|value| {
        value
            .to_str()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false)
    })
}

fn to_anthropic_model(model: &ModelRow) -> Value {
    let created_at = Utc
        .timestamp_millis_opt(model.created_at)
        .single()
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string());
    let mut obj = Map::new();
    obj.insert("type".into(), json!("model"));
    obj.insert("id".into(), json!(model.id));
    obj.insert("display_name".into(), json!(model.name));
    obj.insert("created_at".into(), json!(created_at));
    Value::Object(obj)
}

fn anthropic_envelope(models: &[ModelRow]) -> Value {
    let data: Vec<Value> = models.iter().map(to_anthropic_model).collect();
    let first_id = data
        .first()
        .and_then(|v| v.get("id"))
        .cloned()
        .unwrap_or(Value::Null);
    let last_id = data
        .last()
        .and_then(|v| v.get("id"))
        .cloned()
        .unwrap_or(Value::Null);
    let mut obj = Map::new();
    obj.insert("data".into(), Value::Array(data));
    obj.insert("first_id".into(), first_id);
    obj.insert("last_id".into(), last_id);
    obj.insert("has_more".into(), json!(false));
    obj.insert("has_next_page".into(), json!(false));
    Value::Object(obj)
}

fn to_model_object(model: &ModelRow) -> Value {
    let mut capabilities = Map::new();
    capabilities.insert("tools".into(), json!(model.capabilities.tools));
    capabilities.insert("input".into(), json!(model.capabilities.input));
    capabilities.insert("output".into(), json!(model.capabilities.output));
    capabilities.insert("temperature".into(), json!(model.capabilities.temperature));
    let mut reasoning = Map::new();
    reasoning.insert("supported".into(), json!(model.reasoning.supported));
    reasoning.insert("efforts".into(), json!(model.reasoning.efforts));
    reasoning.insert(
        "default_effort".into(),
        model
            .reasoning
            .default_effort
            .as_ref()
            .map(|v| json!(v))
            .unwrap_or(Value::Null),
    );
    let mut obj = Map::new();
    obj.insert("id".into(), json!(model.id));
    obj.insert("object".into(), json!("model"));
    obj.insert("created".into(), json!(model.created_at.div_euclid(1000)));
    obj.insert("owned_by".into(), json!("opencode-router"));
    obj.insert("name".into(), json!(model.name));
    obj.insert(
        "context_length".into(),
        model
            .context_length
            .map(|v| json!(v))
            .unwrap_or(Value::Null),
    );
    obj.insert(
        "max_output_tokens".into(),
        model
            .max_output_tokens
            .map(|v| json!(v))
            .unwrap_or(Value::Null),
    );
    obj.insert("capabilities".into(), Value::Object(capabilities));
    obj.insert("reasoning".into(), Value::Object(reasoning));
    obj.insert(
        "status".into(),
        json!(if model.enabled { "active" } else { "disabled" }),
    );
    obj.insert("enabled".into(), json!(model.enabled));
    Value::Object(obj)
}

fn json_response(
    status: u16,
    body: &Value,
    extra_headers: Vec<(&str, String)>,
    head_only: bool,
) -> Response {
    let bytes = serde_json::to_vec(body).unwrap_or_else(|_| b"{}".to_vec());
    let len = bytes.len();
    let mut response = Response::new(if head_only {
        Body::empty()
    } else {
        Body::from(bytes)
    });
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let headers = response.headers_mut();
    headers.insert("content-type", HeaderValue::from_static("application/json"));
    if let Ok(value) = HeaderValue::from_str(&len.to_string()) {
        headers.insert("content-length", value);
    }
    for (name, value) in extra_headers {
        if let (Ok(n), Ok(v)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            headers.insert(n, v);
        }
    }
    response
}

fn apply_common_headers(
    state: &GatewayState,
    request_headers: &HeaderMap,
    response: &mut Response,
) {
    apply_security_headers(response.headers_mut());
    apply_cors_response_headers(
        &state.config.gateway_cors_origins,
        request_headers,
        response.headers_mut(),
    );
}

fn error_response(
    error: &ApiError,
    surface: Surface,
    request_id: &str,
    extra: Vec<(&str, String)>,
) -> Response {
    let mut headers: Vec<(&str, String)> = vec![(ROUTER_REQUEST_ID_HEADER, request_id.to_string())];
    headers.extend(extra);
    json_response(error.status, &error.to_json(surface), headers, false)
}

fn error_log_row(
    state: &GatewayState,
    request_state: &mut GatewayRequestState,
    surface: Surface,
    error: &ApiError,
    emit_start: bool,
    model: Option<String>,
) {
    log_rejected_request(state, request_state, surface, error, emit_start, model);
}

async fn finish_models(
    state: &GatewayState,
    request_state: &mut GatewayRequestState,
    surface: Surface,
    status: u16,
    ok: bool,
    model: Option<String>,
    error: Option<&ApiError>,
) {
    request_state.logged = true;
    record_request_log(
        state,
        RequestLogInput {
            request_id: request_state.request_id.clone(),
            started_at: request_state.started_at,
            key: request_state.key.clone(),
            provider: None,
            model,
            surface,
            stream: false,
            status,
            ok,
            error_code: error.map(|e| {
                e.code
                    .clone()
                    .unwrap_or_else(|| e.error_type.as_str().to_string())
            }),
            error_message: error.map(|e| e.message.clone()),
            ttfb_ms: None,
            usage: None,
            attempts: 0,
            client_ip: request_state.client_ip.clone(),
            user_agent: request_state.user_agent.clone(),
            upstream_request_id: None,
        },
    );
}

fn check_key_quota(
    state: &GatewayState,
    key: &ApiKeyRow,
) -> Result<Option<(&'static str, i64)>, String> {
    let now = Utc::now();
    let day = format!("day:{:04}-{:02}-{:02}", now.year(), now.month(), now.day());
    let month = format!("month:{:04}-{:02}", now.year(), now.month());
    let day_usage = state.repo.get_api_key_usage(&key.id, &day)?;
    let month_usage = state.repo.get_api_key_usage(&key.id, &month)?;
    let now_ms_val = now.timestamp_millis();
    let tomorrow = (now.date_naive() + Duration::days(1))
        .and_hms_opt(0, 0, 0)
        .map(|naive| Utc.from_utc_datetime(&naive).timestamp_millis())
        .unwrap_or(now_ms_val);
    let next_month = if now.month() == 12 {
        chrono::NaiveDate::from_ymd_opt(now.year() + 1, 1, 1)
    } else {
        chrono::NaiveDate::from_ymd_opt(now.year(), now.month() + 1, 1)
    }
    .and_then(|date| date.and_hms_opt(0, 0, 0))
    .map(|naive| Utc.from_utc_datetime(&naive).timestamp_millis())
    .unwrap_or(now_ms_val);
    let seconds_until = |target: i64| -> i64 {
        let delta = target - now_ms_val;
        ((delta as f64) / 1000.0).ceil().max(1.0) as i64
    };
    if key.daily_request_limit > 0 && day_usage.requests >= key.daily_request_limit {
        return Ok(Some(("daily request", seconds_until(tomorrow))));
    }
    if key.daily_token_limit > 0 && day_usage.tokens >= key.daily_token_limit {
        return Ok(Some(("daily token", seconds_until(tomorrow))));
    }
    if key.monthly_token_limit > 0 && month_usage.tokens >= key.monthly_token_limit {
        return Ok(Some(("monthly token", seconds_until(next_month))));
    }
    Ok(None)
}

/// Main gateway dispatcher. Handles every /v1 and /v1/* request.
pub async fn gateway_dispatch(
    State(state): State<GatewayState>,
    request: Request<Body>,
) -> Response {
    let (parts, body) = request.into_parts();
    let method = parts.method;
    let uri = parts.uri;
    let headers = parts.headers;
    let extensions = parts.extensions;
    let path = uri.path().to_string();
    let query = uri.query().map(|q| q.to_string());
    let full_url = match &query {
        Some(q) => format!("{path}?{q}"),
        None => path.clone(),
    };
    let surface = surface_for_url(&full_url);

    // CORS preflight is answered before auth, counting and logging (SPEC §2.8).
    if method == Method::OPTIONS {
        if let Some(preflight) = preflight_headers(&state.config.gateway_cors_origins, &headers) {
            let mut response = Response::new(Body::empty());
            *response.status_mut() = StatusCode::NO_CONTENT;
            for (name, value) in preflight {
                if let (Ok(n), Ok(v)) = (
                    HeaderName::from_bytes(name.as_bytes()),
                    HeaderValue::from_str(&value),
                ) {
                    response.headers_mut().insert(n, v);
                }
            }
            apply_security_headers(response.headers_mut());
            return response;
        }
    }

    let guards_active = ActiveGuard::new(state.active_requests.clone());
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let guards = RequestGuards {
        _active: guards_active,
        _cancel: CancelGuard { tx: cancel_tx },
    };

    let client_ip = client_ip(&extensions, &headers, &state);
    let user_agent = header_string(&headers, "user-agent");
    let mut request_state = GatewayRequestState::new(
        okr_core::crypto::uuid(),
        now_ms(),
        Some(client_ip.clone()),
        user_agent,
    );

    // Mandatory pre-body authentication.
    let key = match authenticate(&state, &headers) {
        Ok(key) => key,
        Err(AuthFailure::Internal(detail)) => {
            tracing::error!(error = %detail, request_id = %request_state.request_id, "gateway authentication failed unexpectedly");
            let masked = ApiError::new(
                ErrorType::ApiError,
                "Internal server error.",
                Some("internal_error".to_string()),
                None,
                Some(500),
            );
            error_log_row(&state, &mut request_state, surface, &masked, true, None);
            let mut response =
                error_response(&masked, surface, &request_state.request_id, Vec::new());
            apply_common_headers(&state, &headers, &mut response);
            return attach_guards(response, guards);
        }
        Err(AuthFailure::Verdict(verdict)) => {
            let throttle_key = client_ip.clone();
            let verdict_throttle = {
                let mut throttle = state.throttle.lock().unwrap_or_else(|e| e.into_inner());
                throttle.consume(&throttle_key)
            };
            if let crate::throttle::ThrottleVerdict::Denied {
                retry_after_seconds,
            } = verdict_throttle
            {
                let error = ApiError::new(
                    ErrorType::RateLimitError,
                    "Too many unauthenticated requests from this address. Try again shortly.",
                    Some("too_many_requests".to_string()),
                    None,
                    Some(429),
                );
                let mut response = error_response(
                    &error,
                    surface,
                    &request_state.request_id,
                    vec![("retry-after", retry_after_seconds.to_string())],
                );
                apply_common_headers(&state, &headers, &mut response);
                return attach_guards(response, guards);
            }
            error_log_row(&state, &mut request_state, surface, &verdict, true, None);
            let mut response =
                error_response(&verdict, surface, &request_state.request_id, Vec::new());
            apply_common_headers(&state, &headers, &mut response);
            return attach_guards(response, guards);
        }
    };
    request_state.key = Some(key.clone());

    if !key_ip_allowed(&key, &client_ip) {
        let error = ApiError::new(
            ErrorType::PermissionError,
            format!("This API key is not allowed to be used from IP address \"{client_ip}\"."),
            Some("ip_not_allowed".to_string()),
            None,
            Some(403),
        );
        error_log_row(&state, &mut request_state, surface, &error, true, None);
        let mut response = error_response(&error, surface, &request_state.request_id, Vec::new());
        apply_common_headers(&state, &headers, &mut response);
        return attach_guards(response, guards);
    }
    if !key.allowed_surfaces.is_empty() {
        let route_surface = route_surface_name(&path);
        if !key
            .allowed_surfaces
            .iter()
            .any(|allowed| allowed.trim() == route_surface)
        {
            let error = ApiError::new(
                ErrorType::PermissionError,
                format!("This API key is not allowed to use the {route_surface} surface."),
                Some("surface_not_allowed".to_string()),
                None,
                Some(403),
            );
            error_log_row(&state, &mut request_state, surface, &error, true, None);
            let mut response =
                error_response(&error, surface, &request_state.request_id, Vec::new());
            apply_common_headers(&state, &headers, &mut response);
            return attach_guards(response, guards);
        }
    }

    // C3: per-key request budget before body parsing.
    let budget = {
        let mut limiter = state.key_limiter.lock().unwrap_or_else(|e| e.into_inner());
        limiter.consume(&key.id, key.rate_limit_rpm)
    };
    if !budget.allowed {
        state
            .alerts
            .key_rate_limited(&key.id, &key.name, budget.retry_after_seconds);
        let error = ApiError::new(
            ErrorType::RateLimitError,
            format!(
                "Request limit reached for this API key ({} requests/minute). Retry in {}s.",
                key.rate_limit_rpm, budget.retry_after_seconds
            ),
            Some("rate_limit_exceeded".to_string()),
            None,
            Some(429),
        );
        error_log_row(&state, &mut request_state, surface, &error, true, None);
        let mut response = error_response(
            &error,
            surface,
            &request_state.request_id,
            vec![("retry-after", budget.retry_after_seconds.to_string())],
        );
        apply_common_headers(&state, &headers, &mut response);
        return attach_guards(response, guards);
    }

    match check_key_quota(&state, &key) {
        Ok(Some((period, retry_after_seconds))) => {
            state
                .alerts
                .key_quota_exhausted(&key.id, &key.name, period, retry_after_seconds);
            let error = ApiError::new(
                ErrorType::RateLimitError,
                format!("The {period} quota for this API key is exhausted. Retry in {retry_after_seconds}s."),
                Some("quota_exceeded".to_string()),
                None,
                Some(429),
            );
            error_log_row(&state, &mut request_state, surface, &error, true, None);
            let mut response = error_response(
                &error,
                surface,
                &request_state.request_id,
                vec![("retry-after", retry_after_seconds.to_string())],
            );
            apply_common_headers(&state, &headers, &mut response);
            return attach_guards(response, guards);
        }
        Ok(None) => {}
        Err(detail) => {
            tracing::error!(error = %detail, request_id = %request_state.request_id, "gateway quota lookup failed");
            let masked = ApiError::new(
                ErrorType::ApiError,
                "Internal server error.",
                Some("internal_error".to_string()),
                None,
                Some(500),
            );
            error_log_row(&state, &mut request_state, surface, &masked, true, None);
            let mut response =
                error_response(&masked, surface, &request_state.request_id, Vec::new());
            apply_common_headers(&state, &headers, &mut response);
            return attach_guards(response, guards);
        }
    }

    emit_request_start(
        &state,
        RequestStartEvent {
            id: request_state.request_id.clone(),
            ts: request_state.started_at,
            surface,
            model: None,
            stream: false,
            key_name: Some(key.name.clone()),
        },
    );

    // Proxy routes: run the pipeline in a task while the response body streams chunks.
    if let Some(route) = proxy_route_for(&method, &path) {
        let (tx, mut rx) = mpsc::channel::<Out>(2);
        let task_state = state.clone();
        let task_request_state = request_state.clone();
        let incoming = IncomingProxyRequest {
            body,
            headers: headers.clone(),
            path: path.clone(),
            query: query.clone(),
        };
        tokio::spawn(async move {
            run_proxy_task(
                task_state,
                task_request_state,
                incoming,
                route,
                tx,
                cancel_rx,
            )
            .await;
        });
        let first = rx.recv().await;
        let Some(Out::Head(head)) = first else {
            let error = ApiError::new(
                ErrorType::ApiError,
                "Internal server error.",
                Some("internal_error".to_string()),
                None,
                Some(500),
            );
            let mut response =
                error_response(&error, surface, &request_state.request_id, Vec::new());
            apply_common_headers(&state, &headers, &mut response);
            return attach_guards(response, guards);
        };
        let mut response = channel_response(head, rx, guards);
        apply_common_headers(&state, &headers, &mut response);
        return response;
    }

    // Models routes (GET/HEAD).
    let is_models_list = path == "/v1/models";
    let is_model_get = path.starts_with("/v1/models/");
    if (method == Method::GET || method == Method::HEAD) && (is_models_list || is_model_get) {
        let head_only = method == Method::HEAD;
        let allowed_models = key.allowed_models.clone();
        let is_allowed =
            |id: &str| allowed_models.is_empty() || allowed_models.iter().any(|m| m == id);
        if is_models_list {
            let models = match state.repo.list_models() {
                Ok(models) => models,
                Err(detail) => {
                    tracing::error!(error = %detail, request_id = %request_state.request_id, "gateway models list failed");
                    let error = ApiError::new(
                        ErrorType::ApiError,
                        "Internal server error.",
                        Some("internal_error".to_string()),
                        None,
                        Some(500),
                    );
                    error_log_row(
                        &state,
                        &mut request_state,
                        Surface::Chat,
                        &error,
                        false,
                        None,
                    );
                    let mut response = error_response(
                        &error,
                        Surface::Chat,
                        &request_state.request_id,
                        Vec::new(),
                    );
                    apply_common_headers(&state, &headers, &mut response);
                    return attach_guards(response, guards);
                }
            };
            let enabled: Vec<ModelRow> = models
                .into_iter()
                .filter(|model| model.enabled && is_allowed(&model.id))
                .collect();
            finish_models(
                &state,
                &mut request_state,
                Surface::Chat,
                200,
                true,
                None,
                None,
            )
            .await;
            let body_json = if is_anthropic_request(&headers) {
                anthropic_envelope(&enabled)
            } else {
                let mut obj = Map::new();
                obj.insert("object".into(), json!("list"));
                obj.insert(
                    "data".into(),
                    Value::Array(enabled.iter().map(to_model_object).collect()),
                );
                Value::Object(obj)
            };
            let mut response = json_response(
                200,
                &body_json,
                vec![(ROUTER_REQUEST_ID_HEADER, request_state.request_id.clone())],
                head_only,
            );
            apply_common_headers(&state, &headers, &mut response);
            return attach_guards(response, guards);
        }
        let requested_id = percent_decode_path(path.strip_prefix("/v1/models/").unwrap_or(""))
            .trim()
            .to_string();
        let logged_id: String = requested_id.chars().take(MAX_MODEL_ID_CHARS).collect();
        let model = if requested_id.is_empty() {
            None
        } else {
            match state.repo.get_model(&requested_id) {
                Ok(model) => model,
                Err(detail) => {
                    tracing::error!(error = %detail, request_id = %request_state.request_id, "gateway model lookup failed");
                    let error = ApiError::new(
                        ErrorType::ApiError,
                        "Internal server error.",
                        Some("internal_error".to_string()),
                        None,
                        Some(500),
                    );
                    error_log_row(
                        &state,
                        &mut request_state,
                        Surface::Chat,
                        &error,
                        false,
                        None,
                    );
                    let mut response = error_response(
                        &error,
                        Surface::Chat,
                        &request_state.request_id,
                        Vec::new(),
                    );
                    apply_common_headers(&state, &headers, &mut response);
                    return attach_guards(response, guards);
                }
            }
        };
        let allowed = is_allowed(&requested_id);
        let found = model.filter(|m| m.enabled && allowed);
        match found {
            None => {
                let error = ApiError::new(
                    ErrorType::NotFoundError,
                    format!(
                        "The model \"{logged_id}\" does not exist or is not enabled. Add or enable it in the dashboard (Models tab)."
                    ),
                    Some("model_not_found".to_string()),
                    Some("model".to_string()),
                    None,
                );
                finish_models(
                    &state,
                    &mut request_state,
                    Surface::Chat,
                    error.status,
                    false,
                    Some(logged_id),
                    Some(&error),
                )
                .await;
                let mut response =
                    error_response(&error, Surface::Chat, &request_state.request_id, Vec::new());
                apply_common_headers(&state, &headers, &mut response);
                attach_guards(response, guards)
            }
            Some(model) => {
                finish_models(
                    &state,
                    &mut request_state,
                    Surface::Chat,
                    200,
                    true,
                    Some(model.id.clone()),
                    None,
                )
                .await;
                let body_json = if is_anthropic_request(&headers) {
                    to_anthropic_model(&model)
                } else {
                    to_model_object(&model)
                };
                let mut response = json_response(
                    200,
                    &body_json,
                    vec![(ROUTER_REQUEST_ID_HEADER, request_state.request_id.clone())],
                    head_only,
                );
                apply_common_headers(&state, &headers, &mut response);
                attach_guards(response, guards)
            }
        }
    } else if let Some(allowed) = known_methods_for(&path) {
        let allow = allowed.join(", ");
        let error = ApiError::new(
            ErrorType::InvalidRequestError,
            format!(
                "{} is not allowed on {path}; supported method(s): {allow}.",
                method.as_str()
            ),
            Some("method_not_allowed".to_string()),
            None,
            Some(405),
        );
        error_log_row(&state, &mut request_state, surface, &error, false, None);
        let mut response = error_response(
            &error,
            surface,
            &request_state.request_id,
            vec![("allow", allow)],
        );
        apply_common_headers(&state, &headers, &mut response);
        attach_guards(response, guards)
    } else {
        let message = unknown_endpoint_message(method.as_str(), &full_url);
        let error = ApiError::new(
            ErrorType::NotFoundError,
            message,
            Some("unknown_endpoint".to_string()),
            None,
            None,
        );
        error_log_row(&state, &mut request_state, surface, &error, false, None);
        let mut response = error_response(&error, surface, &request_state.request_id, Vec::new());
        apply_common_headers(&state, &headers, &mut response);
        attach_guards(response, guards)
    }
}
