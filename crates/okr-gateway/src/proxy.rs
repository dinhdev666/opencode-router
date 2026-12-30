//! Proxy pipeline for all `/v1/*` generation surfaces: pass-through request forwarding,
//! rotation/failover, buffered caps, SSE streaming, timeouts, bulkhead and logging.

use crate::affinity::{
    learned_model_owner, learned_sticky_provider, remember_model_owner, remember_sticky_provider,
};
use crate::cache::{CachedResponse, ResponseCache};
use crate::forward_headers::forward_headers;
use crate::logging::{
    emit_provider_transition, new_attempt, provider_failure_state, record_request_log, NewAttempt,
    RequestLogInput,
};
use crate::normalize::{normalize_body, requested_effort_for, NormalizeOptions};
use crate::payload::{next_boundary, rewrite_sse_frame, strip_x_opencode_text};
use crate::rotation::{order_providers, parse_rotation_strategy, RotationOptions};
use crate::sse::SseParser;
use crate::state::{GatewayRequestState, GatewayState, ProviderEventState};
use crate::upstream::{
    forwarded_response_headers, parse_retry_after, parse_upstream_response_max_bytes,
    sanitize_header_value, timeout_reason, upstream_fetch, AbortHandle, BodyReadError,
    UpstreamBody, UpstreamRequest, UpstreamResponse, ERROR_BODY_MAX_BYTES,
};
use crate::usage::{empty_usage, extract_usage_from_frame, extract_usage_from_json, merge_usage};
use axum::body::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method};
use okr_core::errors::{is_retryable_status, upstream_error_from, ApiError, ErrorType};
use okr_core::models::MAX_MODEL_ID_CHARS;
use okr_core::types::{now_ms, ApiKeyRow, ModelRow, ModelSource, ProviderRow, Surface, Usage};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{mpsc, watch};

fn reset_pending(
    pending_chunks: &mut Vec<Vec<u8>>,
    pending_bytes: &mut usize,
    carry: &mut Vec<u8>,
) {
    pending_chunks.clear();
    *pending_bytes = 0;
    carry.clear();
}

fn append_pending(chunks: &mut Vec<Vec<u8>>, bytes: &mut usize, carry: &mut Vec<u8>, chunk: &[u8]) {
    chunks.push(chunk.to_vec());
    *bytes += chunk.len();
    if chunk.len() >= FRAME_BOUNDARY_CARRY_BYTES {
        *carry = chunk[chunk.len() - FRAME_BOUNDARY_CARRY_BYTES..].to_vec();
    } else {
        let mut merged = carry.clone();
        merged.extend_from_slice(chunk);
        let start = merged.len().saturating_sub(FRAME_BOUNDARY_CARRY_BYTES);
        *carry = merged[start..].to_vec();
    }
}

pub const SSE_MAX_FRAME_BYTES: usize = 1024 * 1024;
const FRAME_BOUNDARY_CARRY_BYTES: usize = 3;
const MIN_STREAM_IDLE_MS: i64 = 1_000;
const DEFAULT_STREAM_IDLE_MS: i64 = 120_000;

#[derive(Debug, Clone, Copy)]
pub struct ProxyRoute {
    pub url: &'static str,
    pub surface: Surface,
    pub upstream_path: &'static str,
    pub count_tokens: bool,
    pub buffered: bool,
    pub plain: bool,
    pub raw_multipart: bool,
}

const fn route(
    url: &'static str,
    surface: Surface,
    upstream_path: &'static str,
    count_tokens: bool,
    buffered: bool,
    plain: bool,
    raw_multipart: bool,
) -> ProxyRoute {
    ProxyRoute {
        url,
        surface,
        upstream_path,
        count_tokens,
        buffered,
        plain,
        raw_multipart,
    }
}

pub const PROXY_ROUTES: &[ProxyRoute] = &[
    route(
        "/v1/chat/completions",
        Surface::Chat,
        "/chat/completions",
        false,
        false,
        false,
        false,
    ),
    route(
        "/v1/completions",
        Surface::Chat,
        "/completions",
        false,
        false,
        true,
        false,
    ),
    route(
        "/v1/responses",
        Surface::Responses,
        "/responses",
        false,
        false,
        false,
        false,
    ),
    route(
        "/v1/responses/input_tokens",
        Surface::Responses,
        "/responses/input_tokens",
        true,
        false,
        false,
        false,
    ),
    route(
        "/v1/messages",
        Surface::Messages,
        "/messages",
        false,
        false,
        false,
        false,
    ),
    route(
        "/v1/embeddings",
        Surface::Embeddings,
        "/embeddings",
        false,
        true,
        false,
        false,
    ),
    route(
        "/v1/moderations",
        Surface::Chat,
        "/moderations",
        false,
        true,
        true,
        false,
    ),
    route(
        "/v1/images/generations",
        Surface::Chat,
        "/images/generations",
        false,
        true,
        true,
        false,
    ),
    route(
        "/v1/messages/count_tokens",
        Surface::Messages,
        "/messages/count_tokens",
        true,
        false,
        false,
        false,
    ),
    route(
        "/v1/audio/speech",
        Surface::Chat,
        "/audio/speech",
        false,
        true,
        true,
        false,
    ),
    route(
        "/v1/audio/transcriptions",
        Surface::Chat,
        "/audio/transcriptions",
        false,
        true,
        true,
        true,
    ),
    route(
        "/v1/audio/translations",
        Surface::Chat,
        "/audio/translations",
        false,
        true,
        true,
        true,
    ),
];

pub fn proxy_route_for(method: &Method, path: &str) -> Option<ProxyRoute> {
    if method != Method::POST {
        return None;
    }
    PROXY_ROUTES.iter().find(|route| route.url == path).copied()
}

pub fn body_read_failure_status(upstream_status: u16, timed_out: bool) -> u16 {
    if timed_out {
        504
    } else if upstream_status >= 400 {
        upstream_status
    } else {
        502
    }
}

pub fn smallest_cooldown_until(providers: &[ProviderRow], now: i64) -> Option<i64> {
    let mut smallest: Option<i64> = None;
    for provider in providers {
        if !provider.enabled {
            continue;
        }
        let Some(until) = provider.cooldown_until else {
            continue;
        };
        if until <= now {
            continue;
        }
        if smallest.map(|current| until < current).unwrap_or(true) {
            smallest = Some(until);
        }
    }
    smallest
}

pub fn retry_after_seconds(cooldown_until: Option<i64>, now: i64) -> i64 {
    match cooldown_until {
        None => 1,
        Some(until) => (((until - now) as f64) / 1000.0).ceil().max(1.0) as i64,
    }
}

fn is_timeout_failure(error: &ApiError) -> bool {
    error.error_type == ErrorType::TimeoutError || error.code.as_deref() == Some("upstream_timeout")
}

pub fn unsupported_parameter_name(status: u16, body: &str) -> Option<String> {
    if status != 400 || body.is_empty() {
        return None;
    }
    let parsed: Value = serde_json::from_str(body).ok()?;
    let record = parsed.as_object()?;
    let nested = record
        .get("error")
        .and_then(|v| v.as_object())
        .unwrap_or(record);
    if nested.get("code").and_then(|v| v.as_str()) != Some("unsupported_parameter") {
        return None;
    }
    let mut haystack: Vec<&str> = Vec::new();
    for value in [
        nested.get("param"),
        nested.get("message"),
        record.get("param"),
        record.get("message"),
    ] {
        if let Some(s) = value.and_then(|v| v.as_str()) {
            haystack.push(s);
        }
    }
    let joined = haystack.join(" ");
    const COMPAT_STRIP_PARAMS: &[&str] = &["prompt_cache_key"];
    COMPAT_STRIP_PARAMS
        .iter()
        .find(|param| joined.contains(**param))
        .map(|param| (*param).to_string())
}

#[derive(Debug, Clone)]
struct SurfaceOutcome {
    status: u16,
    ok: bool,
    aborted: bool,
    timed_out: bool,
    retryable: bool,
    provider_failure: bool,
    ttfb_ms: Option<i64>,
    usage: Usage,
    error_code: Option<String>,
    error_message: Option<String>,
}

#[allow(clippy::too_many_arguments)]
fn surface_failure(
    status: u16,
    retryable: bool,
    provider_failure: bool,
    error_code: &str,
    error_message: String,
    timed_out: bool,
    ttfb_ms: Option<i64>,
    usage: Usage,
) -> SurfaceOutcome {
    SurfaceOutcome {
        status,
        ok: false,
        aborted: false,
        timed_out,
        retryable,
        provider_failure,
        ttfb_ms,
        usage,
        error_code: Some(error_code.to_string()),
        error_message: Some(error_message),
    }
}

fn surface_success(status: u16, ttfb_ms: Option<i64>, usage: Usage) -> SurfaceOutcome {
    SurfaceOutcome {
        status,
        ok: true,
        aborted: false,
        timed_out: false,
        retryable: false,
        provider_failure: false,
        ttfb_ms,
        usage,
        error_code: None,
        error_message: None,
    }
}

fn surface_aborted(
    aborted: bool,
    stalled: bool,
    ttfb_ms: Option<i64>,
    usage: Usage,
) -> SurfaceOutcome {
    SurfaceOutcome {
        status: 499,
        ok: false,
        aborted,
        timed_out: false,
        retryable: false,
        provider_failure: false,
        ttfb_ms,
        usage,
        error_code: Some(
            if stalled {
                "client_stalled"
            } else {
                "client_aborted"
            }
            .to_string(),
        ),
        error_message: Some(
            if stalled {
                "Client stopped reading the response stream."
            } else {
                "Client aborted the request."
            }
            .to_string(),
        ),
    }
}

fn too_large_outcome(ttfb_ms: Option<i64>, max_bytes: i64) -> SurfaceOutcome {
    SurfaceOutcome {
        status: 502,
        ok: false,
        aborted: false,
        timed_out: false,
        retryable: false,
        provider_failure: false,
        ttfb_ms,
        usage: empty_usage(),
        error_code: Some("upstream_response_too_large".to_string()),
        error_message: Some(format!(
            "Upstream response exceeds the configured upstream_response_max_bytes limit ({max_bytes} bytes)."
        )),
    }
}

#[allow(dead_code)]
enum AttemptResult {
    Ok {
        response: UpstreamResponse,
        latency_ms: i64,
        upstream_request_id: Option<String>,
    },
    Retry {
        status: Option<u16>,
        error: ApiError,
        latency_ms: i64,
        headers: Option<HeaderMap>,
        upstream_request_id: Option<String>,
    },
    Fatal {
        status: Option<u16>,
        error: ApiError,
        latency_ms: i64,
        headers: Option<HeaderMap>,
        upstream_request_id: Option<String>,
        unsupported_param: Option<String>,
    },
    Abort {
        latency_ms: i64,
        timed_out: bool,
        error: Option<ApiError>,
    },
}

struct AttemptOptions<'a> {
    request_id: &'a str,
    attempt: i64,
    path: &'a str,
    timeout_ms: i64,
    cooldown_ms: i64,
    user_agent: &'a str,
    headers: &'a [(String, String)],
    raw_body: Option<&'a [u8]>,
    body: &'a Value,
    stream: bool,
    error_body_max_bytes: i64,
    model_alias: Option<String>,
}

fn insert_attempt(state: &GatewayState, row: &okr_core::types::AttemptRow) {
    if let Err(error) = state.repo.insert_attempt(row) {
        tracing::warn!(error = %error, "failed to insert gateway attempt");
    }
}

fn persist_terminal_failure(
    state: &GatewayState,
    provider: &ProviderRow,
    options: &AttemptOptions,
    failure: &ApiError,
    latency_ms: i64,
) {
    let row = new_attempt(NewAttempt {
        request_id: options.request_id.to_string(),
        provider_id: provider.id.clone(),
        provider_name: Some(provider.name.clone()),
        attempt: options.attempt,
        status: None,
        ok: false,
        error_code: Some(
            failure
                .code
                .clone()
                .unwrap_or_else(|| failure.error_type.as_str().to_string()),
        ),
        error_message: Some(failure.message.clone()),
        latency_ms: Some(latency_ms),
        upstream_request_id: None,
    });
    insert_attempt(state, &row);
    if let Err(error) = state.repo.record_provider_failure(
        &provider.id,
        None,
        &failure.message,
        options.cooldown_ms,
    ) {
        tracing::warn!(error = %error, "failed to record provider failure");
    }
    emit_provider_transition(
        state,
        provider,
        ProviderEventState::Error,
        None,
        Some(failure.message.clone()),
    );
}

async fn run_attempt(
    state: &GatewayState,
    provider: &ProviderRow,
    route: ProxyRoute,
    options: &AttemptOptions<'_>,
    abort: AbortHandle,
) -> AttemptResult {
    let started_at = now_ms();
    let body = match options.model_alias.as_deref() {
        Some(alias) if !alias.is_empty() => {
            let mut cloned = options.body.clone();
            if let Some(obj) = cloned.as_object_mut() {
                obj.insert("model".into(), Value::String(alias.to_string()));
            }
            Some(cloned)
        }
        _ => None,
    };
    let upstream_body = if let Some(body) = body {
        UpstreamBody::Json(body)
    } else if let Some(raw) = options.raw_body {
        UpstreamBody::Raw(raw.to_vec())
    } else {
        UpstreamBody::Json(options.body.clone())
    };
    let mut headers: Vec<(String, String)> = options.headers.to_vec();
    for (name, value) in &provider.headers {
        headers.push((name.clone(), value.clone()));
    }
    let request = UpstreamRequest {
        base_url: provider.base_url.clone(),
        api_key: provider.api_key.clone(),
        path: options.path.to_string(),
        method: "POST".to_string(),
        body: upstream_body,
        headers,
        timeout_ms: Some(options.timeout_ms),
        abort: abort.clone(),
        user_agent: Some(options.user_agent.to_string()),
        stream: options.stream,
        anthropic: route.surface == Surface::Messages,
    };
    let result = upstream_fetch(&state.http, request).await;
    let latency_ms = (now_ms() - started_at).max(0);
    match result {
        Ok(response) => {
            if response.is_success() {
                let upstream_request_id = response.upstream_request_id();
                return AttemptResult::Ok {
                    response,
                    latency_ms,
                    upstream_request_id,
                };
            }
            let status = response.status;
            let response_headers = forwarded_response_headers(&response.headers, Vec::new());
            let upstream_request_id = response
                .upstream_request_id()
                .map(|id| id.chars().take(200).collect::<String>());
            if (300..400).contains(&status) {
                drop(response);
                let mapped = ApiError::new(
                    ErrorType::ApiError,
                    format!(
                        "Upstream provider \"{}\" tried to redirect the request (HTTP {status}); redirects are not followed.",
                        provider.name
                    ),
                    Some("upstream_redirect".to_string()),
                    None,
                    Some(502),
                );
                let row = new_attempt(NewAttempt {
                    request_id: options.request_id.to_string(),
                    provider_id: provider.id.clone(),
                    provider_name: Some(provider.name.clone()),
                    attempt: options.attempt,
                    status: Some(status as i64),
                    ok: false,
                    error_code: Some(
                        mapped
                            .code
                            .clone()
                            .unwrap_or_else(|| mapped.error_type.as_str().to_string()),
                    ),
                    error_message: Some(mapped.message.clone()),
                    latency_ms: Some(latency_ms),
                    upstream_request_id: upstream_request_id.clone(),
                });
                insert_attempt(state, &row);
                if let Err(error) = state.repo.record_provider_failure(
                    &provider.id,
                    Some(status as i64),
                    &mapped.message,
                    options.cooldown_ms,
                ) {
                    tracing::warn!(error = %error, "failed to record provider failure");
                }
                emit_provider_transition(
                    state,
                    provider,
                    ProviderEventState::Error,
                    Some(status as i64),
                    Some(mapped.message.clone()),
                );
                return AttemptResult::Fatal {
                    status: Some(status),
                    error: mapped,
                    latency_ms,
                    headers: Some(response_headers),
                    upstream_request_id,
                    unsupported_param: None,
                };
            }
            let mut response = response;
            let read = tokio::time::timeout(
                Duration::from_millis(1_000),
                response.read_truncated_text(options.error_body_max_bytes),
            )
            .await;
            let text = match read {
                Err(_elapsed) => {
                    abort.abort("error_body_timeout");
                    drop(response);
                    let timeout_error = ApiError::new(
                        ErrorType::TimeoutError,
                        format!("Upstream provider \"{}\" timed out.", provider.name),
                        Some("upstream_timeout".to_string()),
                        None,
                        None,
                    );
                    persist_terminal_failure(state, provider, options, &timeout_error, latency_ms);
                    return AttemptResult::Abort {
                        latency_ms,
                        timed_out: true,
                        error: Some(timeout_error),
                    };
                }
                Ok(Ok(text)) => text,
                Ok(Err(BodyReadError::Aborted(reason))) => {
                    if reason == "client aborted"
                        || abort.reason().as_deref() == Some("client aborted")
                    {
                        drop(response);
                        return AttemptResult::Abort {
                            latency_ms,
                            timed_out: false,
                            error: Some(ApiError::new(
                                ErrorType::ConnectionError,
                                "Client aborted the request.",
                                Some("client_aborted".to_string()),
                                None,
                                None,
                            )),
                        };
                    }
                    if timeout_reason(Some(reason.as_str()))
                        || timeout_reason(abort.reason().as_deref())
                    {
                        drop(response);
                        let timeout_error = ApiError::new(
                            ErrorType::TimeoutError,
                            format!("Upstream provider \"{}\" timed out.", provider.name),
                            Some("upstream_timeout".to_string()),
                            None,
                            None,
                        );
                        persist_terminal_failure(
                            state,
                            provider,
                            options,
                            &timeout_error,
                            latency_ms,
                        );
                        return AttemptResult::Abort {
                            latency_ms,
                            timed_out: true,
                            error: Some(timeout_error),
                        };
                    }
                    String::new()
                }
                Ok(Err(_)) => String::new(),
            };
            drop(response);
            let mapped = upstream_error_from(
                status,
                &text,
                &provider.name,
                std::slice::from_ref(&provider.api_key),
            );
            let row = new_attempt(NewAttempt {
                request_id: options.request_id.to_string(),
                provider_id: provider.id.clone(),
                provider_name: Some(provider.name.clone()),
                attempt: options.attempt,
                status: Some(status as i64),
                ok: false,
                error_code: Some(
                    mapped
                        .code
                        .clone()
                        .unwrap_or_else(|| mapped.error_type.as_str().to_string()),
                ),
                error_message: Some(mapped.message.clone()),
                latency_ms: Some(latency_ms),
                upstream_request_id: upstream_request_id.clone(),
            });
            insert_attempt(state, &row);
            if is_retryable_status(status) {
                let parsed = parse_retry_after(
                    response_headers
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok()),
                    now_ms(),
                );
                if let Some(parsed) = &parsed {
                    if parsed.capped {
                        tracing::debug!(
                            provider_id = %provider.id,
                            retry_after = %parsed.raw,
                            capped_ms = parsed.ms,
                            "upstream Retry-After clamped"
                        );
                    }
                }
                let cooldown_ms = match parsed {
                    Some(parsed) => options.cooldown_ms.max(parsed.ms),
                    None => options.cooldown_ms,
                };
                if let Err(error) = state.repo.record_provider_failure(
                    &provider.id,
                    Some(status as i64),
                    &mapped.message,
                    cooldown_ms,
                ) {
                    tracing::warn!(error = %error, "failed to record provider failure");
                }
                emit_provider_transition(
                    state,
                    provider,
                    provider_failure_state(Some(status as i64)),
                    Some(status as i64),
                    Some(mapped.message.clone()),
                );
                if status == 429 {
                    state
                        .alerts
                        .provider_rate_limited(&provider.id, &provider.name, status as i64);
                }
                return AttemptResult::Retry {
                    status: Some(status),
                    error: mapped,
                    latency_ms,
                    headers: Some(response_headers),
                    upstream_request_id,
                };
            }
            let unsupported = unsupported_parameter_name(status, &text);
            AttemptResult::Fatal {
                status: Some(status),
                error: mapped,
                latency_ms,
                headers: Some(response_headers),
                upstream_request_id,
                unsupported_param: unsupported,
            }
        }
        Err(error) => {
            let reason = abort.reason();
            if reason.as_deref() == Some("client aborted")
                || error.code.as_deref() == Some("client_aborted")
            {
                return AttemptResult::Abort {
                    latency_ms,
                    timed_out: false,
                    error: Some(error),
                };
            }
            if timeout_reason(reason.as_deref()) || is_timeout_failure(&error) {
                persist_terminal_failure(state, provider, options, &error, latency_ms);
                return AttemptResult::Abort {
                    latency_ms,
                    timed_out: true,
                    error: Some(error),
                };
            }
            persist_terminal_failure(state, provider, options, &error, latency_ms);
            AttemptResult::Retry {
                status: None,
                error,
                latency_ms,
                headers: None,
                upstream_request_id: None,
            }
        }
    }
}

/* ------------------------------------------------------------------ responder */

pub enum Out {
    Head(ResponseHead),
    Chunk(Bytes),
}

#[derive(Debug, Clone)]
pub struct ResponseHead {
    pub status: u16,
    pub headers: HeaderMap,
}

struct Responder {
    tx: mpsc::Sender<Out>,
    head_sent: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SendFailure {
    Closed,
    Timeout,
}

impl Responder {
    async fn head(&mut self, status: u16, headers: HeaderMap) -> bool {
        if self.head_sent {
            return true;
        }
        self.head_sent = true;
        self.tx
            .send(Out::Head(ResponseHead { status, headers }))
            .await
            .is_ok()
    }

    async fn chunk(&self, bytes: Bytes) -> bool {
        if bytes.is_empty() {
            return true;
        }
        self.tx.send(Out::Chunk(bytes)).await.is_ok()
    }

    async fn chunk_timeout(&self, bytes: Bytes, timeout: Duration) -> Result<(), SendFailure> {
        if bytes.is_empty() {
            return Ok(());
        }
        match tokio::time::timeout(timeout, self.tx.send(Out::Chunk(bytes))).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(SendFailure::Closed),
            Err(_) => Err(SendFailure::Timeout),
        }
    }

    async fn error(
        &mut self,
        surface: Surface,
        error: &ApiError,
        request_id: &str,
        extra: Vec<(String, String)>,
    ) -> bool {
        let body = serde_json::to_vec(&error.to_json(surface)).unwrap_or_else(|_| b"{}".to_vec());
        let mut headers = HeaderMap::new();
        for (name, value) in extra {
            if let (Ok(n), Ok(v)) = (
                HeaderName::from_bytes(name.as_bytes()),
                HeaderValue::from_str(&value),
            ) {
                headers.insert(n, v);
            }
        }
        headers.insert("content-type", HeaderValue::from_static("application/json"));
        if let Ok(value) = HeaderValue::from_str(&body.len().to_string()) {
            headers.insert("content-length", value);
        }
        if let Ok(value) = HeaderValue::from_str(request_id) {
            headers.insert("x-opencode-router-request-id", value);
        }
        let head_ok = self.head(error.status, headers).await;
        if !head_ok {
            return false;
        }
        self.chunk(Bytes::from(body)).await
    }
}

fn router_headers(
    provider: &ProviderRow,
    request_id: &str,
    attempts: i64,
) -> Vec<(String, String)> {
    vec![
        (
            "x-opencode-router-provider".into(),
            sanitize_header_value(&provider.id),
        ),
        (
            "x-opencode-router-name".into(),
            sanitize_header_value(&provider.name),
        ),
        (
            "x-opencode-router-request-id".into(),
            sanitize_header_value(request_id),
        ),
        ("x-opencode-router-attempts".into(), attempts.to_string()),
    ]
}

fn append_overrides(headers: HeaderMap, overrides: Vec<(String, String)>) -> HeaderMap {
    let mut headers = headers;
    for (name, value) in overrides {
        if let (Ok(n), Ok(v)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            headers.insert(n, v);
        }
    }
    headers
}

/* ---------------------------------------------------------------- passthrough */

struct BufferedResponse {
    status: u16,
    headers: HeaderMap,
    body: Vec<u8>,
}

#[allow(clippy::too_many_arguments)]
async fn json_surface(
    request_id: &str,
    provider: &ProviderRow,
    mut upstream: UpstreamResponse,
    request_started_at: i64,
    header_latency_ms: i64,
    max_bytes: i64,
    extract_usage: bool,
    attempts: i64,
) -> (SurfaceOutcome, Option<BufferedResponse>) {
    let mut ttfb_ms: Option<i64> = None;
    if upstream
        .header_str("content-type")
        .unwrap_or_default()
        .to_ascii_lowercase()
        .contains("text/event-stream")
    {
        let status = upstream.status;
        drop(upstream);
        return (
            surface_failure(
                502,
                true,
                true,
                "upstream_unexpected_stream",
                format!(
                    "Upstream provider \"{}\" answered HTTP {status} with an event stream but the client requested a JSON response.",
                    provider.name
                ),
                false,
                Some(header_latency_ms),
                empty_usage(),
            ),
            None,
        );
    }
    let read = {
        let mut on_first = || {
            if ttfb_ms.is_none() {
                ttfb_ms = Some((now_ms() - request_started_at).max(0));
            }
        };
        upstream
            .read_capped_body(max_bytes, Some(&mut on_first))
            .await
    };
    let buffer = match read {
        Ok(buffer) => {
            if ttfb_ms.is_none() {
                ttfb_ms = Some(header_latency_ms);
            }
            buffer
        }
        Err(error) => {
            let ttfb = ttfb_ms.or(Some(header_latency_ms));
            if upstream.abort.reason().as_deref() == Some("client aborted") {
                return (surface_aborted(true, false, ttfb, empty_usage()), None);
            }
            if matches!(error, BodyReadError::TooLarge(_)) {
                return (too_large_outcome(ttfb, max_bytes), None);
            }
            let timed_out = timeout_reason(upstream.abort.reason().as_deref());
            let message = match &error {
                BodyReadError::Aborted(reason) => reason.clone(),
                BodyReadError::Read(message) => message.clone(),
                BodyReadError::TooLarge(_) => String::new(),
            };
            return (
                surface_failure(
                    body_read_failure_status(upstream.status, timed_out),
                    true,
                    true,
                    if timed_out {
                        "upstream_timeout"
                    } else {
                        "upstream_body_failed"
                    },
                    message,
                    timed_out,
                    ttfb,
                    empty_usage(),
                ),
                None,
            );
        }
    };
    let decoded = String::from_utf8_lossy(&buffer).into_owned();
    let (body_text, stripped_changed) = strip_x_opencode_text(&decoded);
    let body_bytes: Vec<u8> = if stripped_changed {
        body_text.clone().into_bytes()
    } else {
        buffer
    };
    if max_bytes > 0 && body_bytes.len() as i64 > max_bytes {
        return (
            too_large_outcome(ttfb_ms.or(Some(header_latency_ms)), max_bytes),
            None,
        );
    }
    let parsed = serde_json::from_str::<Value>(&body_text);
    if parsed.is_err() {
        let status = upstream.status;
        drop(upstream);
        return (
            surface_failure(
                502,
                true,
                true,
                "upstream_unexpected_stream",
                format!(
                    "Upstream provider \"{}\" answered HTTP {status} with a body that is not valid JSON.",
                    provider.name
                ),
                false,
                ttfb_ms.or(Some(header_latency_ms)),
                empty_usage(),
            ),
            None,
        );
    }
    let usage = if extract_usage {
        match &parsed {
            Ok(value) => merge_usage(empty_usage(), &extract_usage_from_json(Some(value))),
            Err(_) => empty_usage(),
        }
    } else {
        empty_usage()
    };
    let content_type = upstream
        .header_str("content-type")
        .unwrap_or_else(|| "application/json".to_string());
    let mut overrides: Vec<(String, String)> = vec![
        ("content-type".into(), content_type),
        ("content-length".into(), body_bytes.len().to_string()),
    ];
    overrides.extend(router_headers(provider, request_id, attempts));
    let headers = append_overrides(
        forwarded_response_headers(&upstream.headers, Vec::new()),
        overrides,
    );
    let status = upstream.status;
    drop(upstream);
    let ttfb = ttfb_ms.or(Some(header_latency_ms));
    (
        surface_success(status, ttfb, usage),
        Some(BufferedResponse {
            status,
            headers,
            body: body_bytes,
        }),
    )
}

#[allow(clippy::too_many_arguments)]
async fn stream_surface(
    responder: &mut Responder,
    request_id: &str,
    provider: &ProviderRow,
    mut upstream: UpstreamResponse,
    attempts: i64,
    request_started_at: i64,
    abort: &AbortHandle,
    idle_ms: i64,
) -> SurfaceOutcome {
    let mut usage = empty_usage();
    let mut ttfb_ms: Option<i64> = None;
    let mut aborted = false;
    let mut timed_out = false;
    let mut frame_too_large = false;
    let mut ok = true;
    let mut error_code: Option<String> = None;
    let mut error_message: Option<String> = None;
    let mut headers_written = false;
    let mut complete_frames: usize = 0;
    let mut empty_stream = false;
    let mut stalled = false;
    let mut write_failed = false;

    let raw_content_type = upstream.header_str("content-type");
    if !raw_content_type
        .as_deref()
        .unwrap_or("")
        .to_ascii_lowercase()
        .contains("text/event-stream")
    {
        let status = upstream.status;
        drop(upstream);
        return surface_failure(
            502,
            true,
            true,
            "upstream_not_streaming",
            format!(
                "Upstream provider \"{}\" answered HTTP {status} with \"{}\" instead of an SSE stream.",
                provider.name,
                raw_content_type.as_deref().unwrap_or("no content-type")
            ),
            false,
            None,
            usage,
        );
    }
    if upstream.status == 204 {
        let status = upstream.status;
        drop(upstream);
        return surface_failure(
            502,
            true,
            true,
            "upstream_not_streaming",
            format!(
                "Upstream provider \"{}\" answered HTTP {status} without a streaming body.",
                provider.name
            ),
            false,
            None,
            usage,
        );
    }

    let upstream_status = upstream.status;
    let mut abort_rx = abort.subscribe();
    let mut pending_chunks: Vec<Vec<u8>> = Vec::new();
    let mut pending_bytes: usize = 0;
    let mut carry: Vec<u8> = Vec::new();
    let mut sse = SseParser::new();
    let idle = Duration::from_millis(idle_ms.max(MIN_STREAM_IDLE_MS) as u64);

    loop {
        let read = upstream
            .next_chunk_with_idle(&mut abort_rx, Some(idle_ms))
            .await;
        match read {
            Err(BodyReadError::Aborted(reason)) => {
                if reason == "client aborted" || abort.reason().as_deref() == Some("client aborted")
                {
                    aborted = true;
                    break;
                }
                if reason == "idle timeout" || timeout_reason(Some(reason.as_str())) {
                    timed_out = true;
                    ok = false;
                    error_code = Some("upstream_timeout".into());
                    error_message = Some("Upstream stream idle timeout.".into());
                    break;
                }
                ok = false;
                error_code = Some(
                    if headers_written {
                        "stream_error"
                    } else {
                        "upstream_body_failed"
                    }
                    .into(),
                );
                error_message = Some(reason);
                break;
            }
            Err(BodyReadError::Read(message)) => {
                ok = false;
                error_code = Some(
                    if headers_written {
                        "stream_error"
                    } else {
                        "upstream_body_failed"
                    }
                    .into(),
                );
                error_message = Some(message);
                break;
            }
            Err(BodyReadError::TooLarge(_)) => {
                frame_too_large = true;
                abort.abort("upstream_frame_too_large");
                break;
            }
            Ok(None) => break,
            Ok(Some(chunk)) => {
                if ttfb_ms.is_none() {
                    ttfb_ms = Some((now_ms() - request_started_at).max(0));
                }
                if abort.reason().as_deref() == Some("client aborted") {
                    aborted = true;
                    break;
                }
                if chunk.is_empty() {
                    continue;
                }
                let incoming: &[u8] = &chunk;
                let mut probe = carry.clone();
                probe.extend_from_slice(incoming);
                if next_boundary(&probe).is_none() {
                    append_pending(
                        &mut pending_chunks,
                        &mut pending_bytes,
                        &mut carry,
                        incoming,
                    );
                    if pending_bytes > SSE_MAX_FRAME_BYTES {
                        frame_too_large = true;
                        abort.abort("upstream_frame_too_large");
                        break;
                    }
                    continue;
                }
                let mut merged: Vec<u8> = Vec::with_capacity(pending_bytes + incoming.len());
                for part in &pending_chunks {
                    merged.extend_from_slice(part);
                }
                merged.extend_from_slice(incoming);
                reset_pending(&mut pending_chunks, &mut pending_bytes, &mut carry);
                let mut offset = 0usize;
                let mut stop_outer = false;
                while let Some((index, length)) = next_boundary(&merged[offset..]) {
                    let end = offset + index;
                    let frame = &merged[offset..end];
                    let delimiter = &merged[end..end + length];
                    let decoded_frame = String::from_utf8_lossy(frame).into_owned();
                    for message in sse.push(&format!("{decoded_frame}\n\n")) {
                        usage = merge_usage(usage, &extract_usage_from_frame(Some(&message.data)));
                    }
                    if !headers_written {
                        let mut overrides: Vec<(String, String)> = vec![
                            (
                                "content-type".into(),
                                "text/event-stream; charset=utf-8".into(),
                            ),
                            ("cache-control".into(), "no-cache".into()),
                            ("connection".into(), "keep-alive".into()),
                            ("x-accel-buffering".into(), "no".into()),
                        ];
                        overrides.extend(router_headers(provider, request_id, attempts));
                        let headers = append_overrides(
                            forwarded_response_headers(&upstream.headers, Vec::new()),
                            overrides,
                        );
                        if !responder.head(upstream_status, headers).await {
                            write_failed = true;
                            stop_outer = true;
                            break;
                        }
                        headers_written = true;
                    }
                    let rewritten = rewrite_sse_frame(&decoded_frame);
                    let bytes = if rewritten == decoded_frame {
                        Bytes::copy_from_slice(frame)
                    } else {
                        Bytes::from(rewritten.into_bytes())
                    };
                    let mut out = Vec::with_capacity(bytes.len() + delimiter.len());
                    out.extend_from_slice(&bytes);
                    out.extend_from_slice(delimiter);
                    match responder.chunk_timeout(Bytes::from(out), idle).await {
                        Ok(()) => {}
                        Err(SendFailure::Timeout) => {
                            stalled = true;
                            abort.abort("client stalled");
                            stop_outer = true;
                            break;
                        }
                        Err(SendFailure::Closed) => {
                            aborted = true;
                            stop_outer = true;
                            break;
                        }
                    }
                    complete_frames += 1;
                    offset = end + length;
                }
                if stop_outer {
                    break;
                }
                if offset < merged.len() {
                    append_pending(
                        &mut pending_chunks,
                        &mut pending_bytes,
                        &mut carry,
                        &merged[offset..],
                    );
                }
                if pending_bytes > SSE_MAX_FRAME_BYTES {
                    frame_too_large = true;
                    abort.abort("upstream_frame_too_large");
                    break;
                }
            }
        }
    }

    if frame_too_large {
        // Nothing was written when the cap tripped before the first complete frame.
    } else if !aborted && !stalled && !timed_out && ok && !write_failed {
        if abort.reason().as_deref() == Some("client aborted") {
            aborted = true;
        } else if !headers_written && complete_frames == 0 {
            empty_stream = true;
        } else {
            if !headers_written {
                let mut overrides: Vec<(String, String)> = vec![
                    (
                        "content-type".into(),
                        "text/event-stream; charset=utf-8".into(),
                    ),
                    ("cache-control".into(), "no-cache".into()),
                    ("connection".into(), "keep-alive".into()),
                    ("x-accel-buffering".into(), "no".into()),
                ];
                overrides.extend(router_headers(provider, request_id, attempts));
                let headers = append_overrides(
                    forwarded_response_headers(&upstream.headers, Vec::new()),
                    overrides,
                );
                if responder.head(upstream_status, headers).await {
                    headers_written = true;
                } else {
                    write_failed = true;
                }
            }
            if headers_written && !aborted {
                if pending_bytes > 0 {
                    let pending: Vec<u8> = pending_chunks
                        .iter()
                        .flat_map(|c| c.iter().copied())
                        .collect();
                    let text = String::from_utf8_lossy(&pending).into_owned();
                    for message in sse.push(&format!("{text}\n\n")) {
                        usage = merge_usage(usage, &extract_usage_from_frame(Some(&message.data)));
                    }
                    let rewritten = rewrite_sse_frame(&text);
                    let bytes = if rewritten == text {
                        Bytes::from(pending)
                    } else {
                        Bytes::from(rewritten.into_bytes())
                    };
                    let _ = responder.chunk(bytes).await;
                }
                for message in sse.flush() {
                    usage = merge_usage(usage, &extract_usage_from_frame(Some(&message.data)));
                }
            }
        }
    }

    if frame_too_large {
        return surface_failure(
            502,
            false,
            true,
            "upstream_frame_too_large",
            format!("Upstream SSE frame exceeded {SSE_MAX_FRAME_BYTES} bytes without a frame delimiter."),
            false,
            ttfb_ms,
            usage,
        );
    }
    if empty_stream {
        return surface_failure(
            502,
            true,
            true,
            "upstream_not_streaming",
            format!(
                "Upstream provider \"{}\" closed the event stream without sending a frame.",
                provider.name
            ),
            false,
            ttfb_ms,
            usage,
        );
    }
    if write_failed {
        return surface_failure(
            502,
            false,
            false,
            "response_write_failed",
            "Failed to write the response to the client.".to_string(),
            false,
            ttfb_ms,
            usage,
        );
    }
    if aborted || stalled {
        return surface_aborted(aborted, stalled, ttfb_ms, usage);
    }
    if timed_out {
        return surface_failure(
            504,
            !headers_written,
            true,
            "upstream_timeout",
            "Upstream stream idle timeout.".to_string(),
            true,
            ttfb_ms,
            usage,
        );
    }
    if !ok {
        return surface_failure(
            if headers_written {
                upstream_status
            } else {
                502
            },
            !headers_written,
            true,
            error_code.as_deref().unwrap_or("stream_error"),
            error_message
                .unwrap_or_else(|| "The upstream stream could not be forwarded.".to_string()),
            false,
            ttfb_ms,
            usage,
        );
    }
    surface_success(upstream_status, ttfb_ms, usage)
}

/* -------------------------------------------------------------------- handler */

fn setting_bool(settings: &BTreeMap<String, String>, key: &str, fallback: bool) -> bool {
    match settings.get(key) {
        None => fallback,
        Some(value) => value == "true",
    }
}

fn setting_int(settings: &BTreeMap<String, String>, key: &str, fallback: i64) -> i64 {
    let Some(raw) = settings.get(key) else {
        return fallback;
    };
    let text = raw.trim();
    if text.is_empty() {
        return fallback;
    }
    let bytes = text.as_bytes();
    let start = if bytes.first() == Some(&b'-') { 1 } else { 0 };
    if start == bytes.len() || !bytes[start..].iter().all(|b| b.is_ascii_digit()) {
        return fallback;
    }
    match text.parse::<i64>() {
        Ok(parsed) if (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&parsed) => parsed,
        _ => fallback,
    }
}

/// `BODY_LIMIT=0` would otherwise reject every non-empty body; config validation rejects it
/// upstream, and the gateway falls back to the documented default as defence in depth.
pub fn effective_body_limit(configured: u64) -> u64 {
    if configured == 0 {
        128 * 1024 * 1024
    } else {
        configured
    }
}

async fn read_body_raw(body: axum::body::Body, limit: u64) -> Result<Vec<u8>, ApiError> {
    use http_body_util::BodyExt;
    let mut body = body;
    let mut raw: Vec<u8> = Vec::new();
    loop {
        let frame = body.frame().await;
        let Some(frame) = frame else { break };
        let frame = match frame {
            Ok(frame) => frame,
            Err(_) => {
                return Err(api_invalid(
                    "Request body could not be read.",
                    "invalid_request",
                ))
            }
        };
        if let Ok(data) = frame.into_data() {
            if data.is_empty() {
                continue;
            }
            if raw.len() as u64 + data.len() as u64 > limit {
                return Err(ApiError::new(
                    ErrorType::InvalidRequestError,
                    format!(
                        "Request body is too large; the configured body limit (BODY_LIMIT) is {limit} bytes."
                    ),
                    Some("payload_too_large".to_string()),
                    None,
                    Some(413),
                ));
            }
            raw.extend_from_slice(&data);
        }
    }
    if raw.is_empty() {
        return Err(api_invalid("Request body is required.", "invalid_request"));
    }
    Ok(raw)
}

async fn read_json_body(body: axum::body::Body, limit: u64) -> Result<(Value, Vec<u8>), ApiError> {
    let raw = read_body_raw(body, limit).await?;
    let parsed: Value = match serde_json::from_slice(&raw) {
        Ok(value) => value,
        Err(_) => {
            return Err(api_invalid(
                "Request body is not valid JSON.",
                "invalid_request",
            ))
        }
    };
    if !parsed.is_object() {
        return Err(api_invalid(
            "Request body must be a JSON object.",
            "invalid_request",
        ));
    }
    Ok((parsed, raw))
}

fn normalization_required(
    surface: Surface,
    body: &Value,
    model: Option<&ModelRow>,
    options: NormalizeOptions,
) -> bool {
    if let Some(Value::String(model_id)) = body.get("model") {
        let trimmed = model_id.trim();
        if model_id != trimmed && !trimmed.is_empty() {
            return true;
        }
    }
    if options.count_tokens && body.get("stream").is_some() {
        return true;
    }
    let reasons_on = surface != Surface::Embeddings && !options.plain;
    if let Some(model) = model.filter(|_| reasons_on) {
        if !model.reasoning.supported {
            if ["reasoning_effort", "reasoning", "thinking"]
                .iter()
                .any(|key| body.get(*key).is_some())
            {
                return true;
            }
        } else if requested_effort_for(surface, body).is_some() {
            return true;
        }
    }
    if surface == Surface::Chat
        && !options.plain
        && !options.count_tokens
        && body.get("stream").and_then(|v| v.as_bool()) == Some(true)
    {
        let existing = body.get("stream_options").and_then(|v| v.as_object());
        let include_usage_present = existing
            .map(|options| options.contains_key("include_usage"))
            .unwrap_or(false);
        if !include_usage_present {
            return true;
        }
    }
    false
}

fn api_invalid(message: &str, code: &str) -> ApiError {
    ApiError::invalid_request(message, Some(code.to_string()))
}

pub struct IncomingProxyRequest {
    pub body: axum::body::Body,
    pub headers: HeaderMap,
    pub path: String,
    pub query: Option<String>,
}

#[allow(clippy::too_many_arguments)]
fn finalize_proxy_log(
    state: &GatewayState,
    request_state: &mut GatewayRequestState,
    request_id: &str,
    started_at: i64,
    key: &Option<ApiKeyRow>,
    provider: Option<ProviderRow>,
    model: Option<String>,
    surface: Surface,
    stream: bool,
    status: u16,
    ok: bool,
    error_code: Option<String>,
    error_message: Option<String>,
    ttfb_ms: Option<i64>,
    usage: Usage,
    attempts: i64,
    client_ip: &Option<String>,
    user_agent: &Option<String>,
    upstream_request_id: Option<String>,
) {
    request_state.logged = true;
    record_request_log(
        state,
        RequestLogInput {
            request_id: request_id.to_string(),
            started_at,
            key: key.clone(),
            provider,
            model,
            surface,
            stream,
            status,
            ok,
            error_code,
            error_message,
            ttfb_ms,
            usage: Some(usage),
            attempts,
            client_ip: client_ip.clone(),
            user_agent: user_agent.clone(),
            upstream_request_id,
        },
    );
}

#[allow(clippy::too_many_arguments)]
async fn fail_and_log(
    state: &GatewayState,
    request_state: &mut GatewayRequestState,
    responder: &mut Responder,
    error: &ApiError,
    surface: Surface,
    request_id: &str,
    model: Option<String>,
    provider: Option<ProviderRow>,
    attempts: i64,
    terminal_upstream_headers: Option<HeaderMap>,
    extra_headers: Vec<(String, String)>,
    stream: bool,
    ttfb_ms: Option<i64>,
    usage: Usage,
    upstream_request_id: Option<String>,
) {
    request_state.logged = true;
    if error
        .code
        .as_deref()
        .map(|code| code.starts_with("all_providers_"))
        .unwrap_or(false)
    {
        state
            .alerts
            .all_providers_failed(error.status, &error.message);
    }
    record_request_log(
        state,
        RequestLogInput {
            request_id: request_id.to_string(),
            started_at: request_state.started_at,
            key: request_state.key.clone(),
            provider: provider.clone(),
            model,
            surface,
            stream,
            status: error.status,
            ok: false,
            error_code: Some(
                error
                    .code
                    .clone()
                    .unwrap_or_else(|| error.error_type.as_str().to_string()),
            ),
            error_message: Some(error.message.clone()),
            ttfb_ms,
            usage: Some(usage),
            attempts,
            client_ip: request_state.client_ip.clone(),
            user_agent: request_state.user_agent.clone(),
            upstream_request_id,
        },
    );
    if !responder.head_sent {
        // Explicit headers (e.g. the clamped aggregate retry-after) win over relayed
        // upstream headers, matching TS reply.header precedence.
        let mut extra: Vec<(String, String)> = extra_headers;
        if let Some(headers) = &terminal_upstream_headers {
            for (name, value) in headers.iter() {
                if let Ok(value) = value.to_str() {
                    let name = name.as_str().to_string();
                    if !extra.iter().any(|(n, _)| n == &name) {
                        extra.push((name, value.to_string()));
                    }
                }
            }
        }
        if let Some(provider) = &provider {
            extra.extend(router_headers(provider, request_id, attempts));
        }
        let _ = responder.error(surface, error, request_id, extra).await;
    }
}

fn record_surface_failure(
    state: &GatewayState,
    provider: &ProviderRow,
    outcome: &SurfaceOutcome,
    cooldown_ms: i64,
) {
    let status = if outcome.timed_out
        || outcome.error_code.as_deref() == Some("stream_error")
        || outcome.error_code.as_deref() == Some("upstream_frame_too_large")
    {
        None
    } else {
        Some(outcome.status as i64)
    };
    let message = outcome
        .error_message
        .clone()
        .unwrap_or_else(|| "The upstream response could not be forwarded.".to_string());
    if let Err(error) =
        state
            .repo
            .record_provider_failure(&provider.id, status, &message, cooldown_ms)
    {
        tracing::warn!(error = %error, "failed to record provider failure");
    }
    emit_provider_transition(
        state,
        provider,
        provider_failure_state(status),
        status,
        Some(message),
    );
}

fn rand_unit() -> f64 {
    use rand::Rng;
    rand::thread_rng().gen_range(0.0..1.0)
}

/// Per-attempt abort handle bridged from the request-wide client-cancel handle, so an
/// attempt-level timeout never poisons failover for the next provider.
struct AttemptAbort {
    handle: AbortHandle,
    bridge: tokio::task::JoinHandle<()>,
}

impl AttemptAbort {
    fn new(client_abort: &AbortHandle) -> Self {
        let (handle, _) = AbortHandle::new();
        let attempt = handle.clone();
        let client = client_abort.clone();
        let bridge = tokio::spawn(async move {
            let mut rx = client.subscribe();
            loop {
                if *rx.borrow() {
                    attempt.abort("client aborted");
                    return;
                }
                if rx.changed().await.is_err() {
                    return;
                }
            }
        });
        Self { handle, bridge }
    }
}

impl Drop for AttemptAbort {
    fn drop(&mut self) {
        self.bridge.abort();
    }
}

/// Runs the whole proxy pipeline for one request, sending head/chunks through `tx`.
pub async fn run_proxy_task(
    state: GatewayState,
    mut request_state: GatewayRequestState,
    incoming: IncomingProxyRequest,
    route: ProxyRoute,
    tx: mpsc::Sender<Out>,
    mut cancel_rx: watch::Receiver<bool>,
) {
    let mut responder = Responder {
        tx,
        head_sent: false,
    };
    let request_id = request_state.request_id.clone();
    let started_at = request_state.started_at;
    let surface = route.surface;
    let key = request_state.key.clone();
    let client_ip = request_state.client_ip.clone();
    let user_agent = request_state.user_agent.clone();
    let mut model_id: Option<String> = None;
    let mut stream = false;
    let mut provider: Option<ProviderRow> = None;
    let mut attempts: i64 = 0;
    let mut usage = empty_usage();
    let mut ttfb_ms: Option<i64> = None;
    let mut log_status: u16 = 200;
    let mut log_ok = false;
    let mut log_error_code: Option<String> = None;
    let mut log_error_message: Option<String> = None;
    let mut upstream_request_id: Option<String> = None;
    let mut terminal_upstream_headers: Option<HeaderMap> = None;

    let client_abort = AbortHandle::new().0;
    let abort_for_watch = client_abort.clone();
    let watch_task = tokio::spawn(async move {
        loop {
            if *cancel_rx.borrow() {
                abort_for_watch.abort("client aborted");
                return;
            }
            if cancel_rx.changed().await.is_err() {
                return;
            }
        }
    });

    let result: Result<(), ()> = async {
        let body_limit = effective_body_limit(state.config.body_limit);
        let (body, raw) = if route.raw_multipart {
            match read_body_raw(incoming.body, body_limit).await {
                Ok(raw) => (Value::Object(serde_json::Map::new()), raw),
                Err(error) => {
                    fail_and_log(
                        &state,
                        &mut request_state,
                        &mut responder,
                        &error,
                        surface,
                        &request_id,
                        None,
                        None,
                        0,
                        None,
                        Vec::new(),
                        false,
                        None,
                        empty_usage(),
                        None,
                    )
                    .await;
                    return Ok(());
                }
            }
        } else {
            match read_json_body(incoming.body, body_limit).await {
            Ok(value) => value,
            Err(error) => {
                fail_and_log(
                    &state,
                    &mut request_state,
                    &mut responder,
                    &error,
                    surface,
                    &request_id,
                    None,
                    None,
                    0,
                    None,
                    Vec::new(),
                    false,
                    None,
                    empty_usage(),
                    None,
                )
                .await;
                return Ok(());
            }
            }
        };
        let raw = Arc::new(raw);
        request_state.raw_body = Some(raw.clone());
        let body_obj = body.as_object().cloned().unwrap_or_default();

        let invalid_model = |message: String, code: &str| {
            ApiError::new(
                ErrorType::InvalidRequestError,
                message,
                Some(code.to_string()),
                Some("model".to_string()),
                None,
            )
        };

        let trimmed_model: String;
        if route.raw_multipart {
            trimmed_model = String::new();
        } else {
        let requested = body_obj.get("model").and_then(|v| v.as_str());
        trimmed_model = match requested {
            Some(value) if !value.trim().is_empty() => value.trim().to_string(),
            _ => {
                let error = invalid_model("Missing required field \"model\".".to_string(), "model_required");
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, None, None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
        };
        if trimmed_model.chars().any(|c| (c as u32) <= 0x1f || (c as u32) == 0x7f) {
            let error = invalid_model("Field \"model\" must not contain control characters.".to_string(), "invalid_request");
            fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, None, None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
            return Ok(());
        }
        if trimmed_model.chars().count() > MAX_MODEL_ID_CHARS {
            let error = invalid_model(
                format!("Field \"model\" must be at most {MAX_MODEL_ID_CHARS} characters."),
                "invalid_request",
            );
            fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, None, None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
            return Ok(());
        }
        model_id = Some(trimmed_model.clone());
        if let Some(stream_value) = body_obj.get("stream") {
            if !stream_value.is_boolean() {
                let error = ApiError::new(
                    ErrorType::InvalidRequestError,
                    "Field \"stream\" must be a boolean when present.",
                    Some("invalid_stream".to_string()),
                    Some("stream".to_string()),
                    None,
                );
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
        }
        if surface == Surface::Chat {
            if let Some(options_value) = body_obj.get("stream_options") {
                if !options_value.is_object() {
                    let error = ApiError::new(
                        ErrorType::InvalidRequestError,
                        "Field \"stream_options\" must be an object when present.",
                        Some("invalid_stream_options".to_string()),
                        Some("stream_options".to_string()),
                        None,
                    );
                    fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                    return Ok(());
                }
            }
        }
        let body_stream = body_obj.get("stream").and_then(|v| v.as_bool()) == Some(true);
        stream = !(route.count_tokens || route.buffered) && body_stream;
        }

        let settings = match state.repo.all_settings() {
            Ok(settings) => settings,
            Err(error) => {
                tracing::error!(error = %error, "gateway settings read failed");
                return Err(());
            }
        };
        let allow_unknown = setting_bool(&settings, "model_allow_unknown", false);
        let providers: Vec<ProviderRow> = match state.repo.list_providers() {
            Ok(providers) => providers.into_iter().filter(|p| p.enabled).collect(),
            Err(error) => {
                tracing::error!(error = %error, "gateway provider list failed");
                return Err(());
            }
        };
        if providers.is_empty() {
            let error = ApiError::new(
                ErrorType::ApiError,
                "No provider is configured or enabled. Add a provider in the dashboard (Providers tab).",
                Some("no_provider_configured".to_string()),
                None,
                Some(503),
            );
            fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
            return Ok(());
        }
        let model: Option<ModelRow> = if route.raw_multipart {
            None
        } else {
        let model_row = match state.repo.get_model(&trimmed_model) {
            Ok(row) => row,
            Err(error) => {
                tracing::error!(error = %error, "gateway model lookup failed");
                return Err(());
            }
        };
        let model = model_row.filter(|m| m.enabled);
        if model.is_none() && !allow_unknown {
            let has_enabled = state.repo.has_enabled_model().unwrap_or(false);
            if !has_enabled {
                let error = ApiError::new(
                    ErrorType::ApiError,
                    "No models are enabled. Sync or enable models in the dashboard (Models tab).",
                    Some("no_models_configured".to_string()),
                    None,
                    Some(503),
                );
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            let error = ApiError::new(
                ErrorType::NotFoundError,
                format!("Model \"{trimmed_model}\" is not available. Add or enable it in the dashboard (Models tab), or set model_allow_unknown=true."),
                Some("model_not_found".to_string()),
                Some("model".to_string()),
                None,
            );
            fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
            return Ok(());
        }
        let allowed_models = key.as_ref().map(|k| k.allowed_models.clone()).unwrap_or_default();
        if !allowed_models.is_empty() && !allowed_models.iter().any(|m| m == &trimmed_model) {
            let error = ApiError::new(
                ErrorType::PermissionError,
                format!("This API key is not allowed to use model \"{trimmed_model}\"."),
                Some("model_not_allowed".to_string()),
                Some("model".to_string()),
                Some(403),
            );
            fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), None, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
            return Ok(());
        }
        model
        };

        let normalize_options = NormalizeOptions {
            count_tokens: route.count_tokens,
            plain: route.plain,
        };
        let normalized = if route.raw_multipart
            || !normalization_required(surface, &body, model.as_ref(), normalize_options)
        {
            None
        } else {
            Some(normalize_body(
                surface,
                &body,
                model.as_ref(),
                normalize_options,
            ))
        };
        let normalized_changed = normalized.as_ref().map(|n| n.changed).unwrap_or(false);
        let normalized_body: &Value = normalized.as_ref().map(|n| &n.body).unwrap_or(&body);
        let use_raw = !normalized_changed;
        let upstream_path = match &incoming.query {
            Some(query) => format!("{}?{}", route.upstream_path, query),
            None => route.upstream_path.to_string(),
        };
        let cooldown_ms = setting_int(&settings, "provider_cooldown_ms", 60_000).max(0);
        let max_retries = setting_int(&settings, "max_retries", 3).max(1);
        let timeout_ms = setting_int(&settings, "request_timeout_ms", 600_000).max(1_000);
        let total_timeout_ms = setting_int(&settings, "request_total_timeout_ms", 900_000).max(0);
        let request_deadline_at = if total_timeout_ms > 0 {
            started_at.saturating_add(total_timeout_ms)
        } else {
            i64::MAX / 4
        };
        let remaining_request_ms = || -> i64 { (request_deadline_at - now_ms()).max(0) };
        let stream_idle_ms = setting_int(&settings, "stream_idle_timeout_ms", DEFAULT_STREAM_IDLE_MS)
            .max(MIN_STREAM_IDLE_MS);
        let upstream_user_agent = settings
            .get("upstream_user_agent")
            .cloned()
            .unwrap_or_else(|| "opencode-router/1.0".to_string());
        let upstream_response_max_bytes =
            parse_upstream_response_max_bytes(settings.get("upstream_response_max_bytes").map(|s| s.as_str()));
        let upstream_error_body_max_bytes = if upstream_response_max_bytes > 0 {
            upstream_response_max_bytes.min(ERROR_BODY_MAX_BYTES as i64)
        } else {
            ERROR_BODY_MAX_BYTES as i64
        };
        let strategy = parse_rotation_strategy(settings.get("rotation_strategy").map(|s| s.as_str()));
        let mut request_headers = forward_headers(&incoming.headers, !stream || route.count_tokens);
        if route.raw_multipart {
            if let Some(value) = incoming
                .headers
                .get("content-type")
                .and_then(|value| value.to_str().ok())
            {
                request_headers.retain(|(name, _)| name != "content-type");
                request_headers.push(("content-type".to_string(), value.to_string()));
            }
        }

        let cache_ttl_ms = setting_int(&settings, "response_cache_ttl_ms", 60_000).max(0);
        let cache_max_entries =
            setting_int(&settings, "response_cache_max_entries", 256).max(0) as usize;
        let cache_bypass = incoming.headers.get_all("cache-control").iter().any(|value| {
            value
                .to_str()
                .map(|text| text.to_ascii_lowercase().contains("no-store"))
                .unwrap_or(false)
        });
        let cache_key = if setting_bool(&settings, "response_cache_enabled", false)
            && !stream
            && !route.count_tokens
            && !route.raw_multipart
            && !cache_bypass
            && cache_ttl_ms > 0
            && cache_max_entries > 0
        {
            let cache_path = match &incoming.query {
                Some(query) => format!("{}?{}", incoming.path, query),
                None => incoming.path.clone(),
            };
            let normalized_bytes = serde_json::to_vec(normalized_body).unwrap_or_default();
            Some(ResponseCache::key(
                "POST",
                &cache_path,
                &trimmed_model,
                &normalized_bytes,
            ))
        } else {
            None
        };
        if let Some(cache_key_value) = &cache_key {
            let cached = {
                let mut cache = state
                    .response_cache
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                cache.get(cache_key_value, now_ms())
            };
            if let Some(entry) = cached {
                let mut headers = entry.headers.clone();
                if let Ok(value) = HeaderValue::from_str(&request_id) {
                    headers.insert("x-opencode-router-request-id", value);
                }
                headers.insert("x-opencode-router-cache", HeaderValue::from_static("hit"));
                if let Ok(value) = HeaderValue::from_str("0") {
                    headers.insert("x-opencode-router-attempts", value);
                }
                if !responder.head(entry.status, headers).await {
                    let error = ApiError::new(
                        ErrorType::ApiError,
                        "Failed to write the response to the client.",
                        Some("response_write_failed".to_string()),
                        None,
                        Some(502),
                    );
                    fail_and_log(
                        &state,
                        &mut request_state,
                        &mut responder,
                        &error,
                        surface,
                        &request_id,
                        model_id.clone(),
                        Some(entry.provider.clone()),
                        0,
                        None,
                        Vec::new(),
                        false,
                        Some(0),
                        entry.usage,
                        None,
                    )
                    .await;
                    return Ok(());
                }
                state.metrics.record_cache_hit();
                finalize_proxy_log(
                    &state,
                    &mut request_state,
                    &request_id,
                    started_at,
                    &key,
                    Some(entry.provider.clone()),
                    model_id.clone(),
                    surface,
                    false,
                    entry.status,
                    true,
                    None,
                    None,
                    Some(0),
                    entry.usage,
                    0,
                    &client_ip,
                    &user_agent,
                    None,
                );
                let _ = responder.chunk(entry.body).await;
                return Ok(());
            }
        }

        let synced_owner_provider_id = model
            .as_ref()
            .filter(|m| m.source == ModelSource::Sync)
            .and_then(|m| m.provider_id.clone());
        let owner_provider_id = match &synced_owner_provider_id {
            None => None,
            Some(_) => {
                let affinity = state.affinity.lock().unwrap_or_else(|e| e.into_inner());
                learned_model_owner(&affinity, &trimmed_model, now_ms())
            }
        };
        let sticky_header = incoming
            .headers
            .get("x-opencode-router-sticky")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        let sticky_raw = match body_obj.get("prompt_cache_key").and_then(|v| v.as_str()) {
            Some(value) if !value.trim().is_empty() => Some(format!("cache:{}", value.trim())),
            _ => match sticky_header {
                Some(value) if !value.trim().is_empty() => Some(format!("header:{}", value.trim())),
                _ => None,
            },
        };
        let sticky_key = if route.raw_multipart {
            None
        } else {
            sticky_raw.map(|raw| format!("{trimmed_model}:{raw}"))
        };
        let sticky_provider_id = match &sticky_key {
            None => None,
            Some(key) => {
                let affinity = state.affinity.lock().unwrap_or_else(|e| e.into_inner());
                learned_sticky_provider(&affinity, key, now_ms())
            }
        };
        let rotation_options = RotationOptions {
            owner_provider_id: owner_provider_id.clone(),
            sticky_provider_id: sticky_provider_id.clone(),
        };
        let rotation = {
            let mut cursor = state.rotation.lock().unwrap_or_else(|e| e.into_inner());
            order_providers(&providers, now_ms(), strategy, &rotation_options, &mut cursor, rand_unit)
        };
        let mut ordered = rotation.candidates;
        let mut last_status: Option<u16> = None;
        let mut last_error: Option<ApiError> = None;
        let mut fatal_error: Option<ApiError> = None;
        let mut mismatch_error: Option<ApiError> = None;
        let mut last_attempt_provider: Option<ProviderRow> = None;
        let mut every_failure_rate_limited = true;
        let mut every_failure_timeout = true;
        let mut common_failure_code: Option<String> = None;
        let mut common_failure_code_stable = true;
        let mut aborted = false;
        let mut compat_retry_done = false;
        let mut index = 0usize;

        let note_failure_code = |code: Option<&str>,
                                  common: &mut Option<String>,
                                  stable: &mut bool| {
            let normalized = code.unwrap_or("api_error").to_string();
            if common.is_none() {
                *common = Some(normalized);
            } else if common.as_deref() != Some(normalized.as_str()) {
                *stable = false;
            }
        };

        while index < ordered.len() {
            let candidate = ordered[index].clone();
            if attempts >= max_retries {
                break;
            }
            if client_abort.aborted() {
                aborted = true;
                break;
            }
            let fresh = match state.repo.get_provider(&candidate.id) {
                Ok(Some(row)) if row.enabled => row,
                _ => {
                    index += 1;
                    continue;
                }
            };
            if !rotation.cooldown_fallback {
                if let Some(until) = fresh.cooldown_until {
                    if until > now_ms() {
                        index += 1;
                        continue;
                    }
                }
            }
            if remaining_request_ms() <= 0 {
                let error = ApiError::new(
                    ErrorType::TimeoutError,
                    "The whole-request deadline was exceeded.",
                    Some("request_timeout".to_string()),
                    None,
                    Some(504),
                );
                let provider_now = last_attempt_provider.clone();
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), provider_now, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            last_attempt_provider = Some(fresh.clone());
            let Some(_release) = state.provider_slots.acquire(&fresh.id, fresh.max_concurrency) else {
                every_failure_rate_limited = false;
                every_failure_timeout = false;
                last_status = Some(503);
                last_error = Some(ApiError::new(
                    ErrorType::OverloadedError,
                    format!("Provider \"{}\" is at its concurrency limit.", fresh.name),
                    Some("provider_busy".to_string()),
                    None,
                    Some(503),
                ));
                note_failure_code(Some("provider_busy"), &mut common_failure_code, &mut common_failure_code_stable);
                index += 1;
                continue;
            };
            attempts += 1;
            let attempt_abort = AttemptAbort::new(&client_abort);
            let attempt_timeout = timeout_ms.min(remaining_request_ms().max(1));
            let model_alias = fresh.model_aliases.get(&trimmed_model).cloned();
            let options = AttemptOptions {
                request_id: &request_id,
                attempt: attempts,
                path: &upstream_path,
                timeout_ms: attempt_timeout,
                cooldown_ms,
                user_agent: &upstream_user_agent,
                headers: &request_headers,
                raw_body: if use_raw { Some(raw.as_slice()) } else { None },
                body: normalized_body,
                stream,
                error_body_max_bytes: upstream_error_body_max_bytes,
                model_alias: model_alias.clone(),
            };
            let mut attempt =
                run_attempt(&state, &fresh, route, &options, attempt_abort.handle.clone()).await;

            let reject_param = match &attempt {
                AttemptResult::Fatal { unsupported_param, .. } => unsupported_param.clone(),
                _ => None,
            };
            if !compat_retry_done {
                if let Some(reject_param) = reject_param.clone() {
                    if normalized_body.get(&reject_param).is_some() {
                        compat_retry_done = true;
                        if remaining_request_ms() <= 0 {
                            let error = ApiError::new(
                                ErrorType::TimeoutError,
                                "The whole-request deadline was exceeded.",
                                Some("request_timeout".to_string()),
                                None,
                                Some(504),
                            );
                            let provider_now = last_attempt_provider.clone();
                            fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), provider_now, attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                            return Ok(());
                        }
                        let mut compat_body = normalized_body.clone();
                        if let Some(obj) = compat_body.as_object_mut() {
                            obj.remove(&reject_param);
                        }
                        tracing::debug!(
                            provider_id = %fresh.id,
                            request_id = %request_id,
                            param = %reject_param,
                            dropped_for_retry = true,
                            "upstream rejected a droppable parameter; retrying once without it"
                        );
                        attempts += 1;
                        let compat_options = AttemptOptions {
                            request_id: &request_id,
                            attempt: attempts,
                            path: &upstream_path,
                            timeout_ms: timeout_ms.min(remaining_request_ms().max(1)),
                            cooldown_ms,
                            user_agent: &upstream_user_agent,
                            headers: &request_headers,
                            raw_body: None,
                            body: &compat_body,
                            stream,
                            error_body_max_bytes: upstream_error_body_max_bytes,
                            model_alias: model_alias.clone(),
                        };
                        attempt = run_attempt(
                            &state,
                            &fresh,
                            route,
                            &compat_options,
                            attempt_abort.handle.clone(),
                        )
                        .await;
                    }
                }
            }

            match attempt {
                AttemptResult::Abort { timed_out, error, .. } => {
                    if timed_out {
                        last_status = None;
                        last_error = error.clone();
                        every_failure_rate_limited = false;
                        note_failure_code(
                            error
                                .as_ref()
                                .and_then(|e| e.code.as_deref())
                                .or_else(|| error.as_ref().map(|e| e.error_type.as_str())),
                            &mut common_failure_code,
                            &mut common_failure_code_stable,
                        );
                        index += 1;
                        continue;
                    }
                    aborted = true;
                    break;
                }
                AttemptResult::Ok { response, latency_ms, upstream_request_id: attempt_upstream_id } => {
                    if let Some(id) = attempt_upstream_id {
                        upstream_request_id = Some(id);
                    }
                    let (outcome, pending_response) = if stream {
                        (
                            stream_surface(
                                &mut responder,
                                &request_id,
                                &fresh,
                                response,
                                attempts,
                                started_at,
                                &attempt_abort.handle,
                                stream_idle_ms,
                            )
                            .await,
                            None,
                        )
                    } else {
                        json_surface(
                            &request_id,
                            &fresh,
                            response,
                            started_at,
                            latency_ms,
                            upstream_response_max_bytes,
                            !route.count_tokens,
                            attempts,
                        )
                        .await
                    };
                    usage = outcome.usage;
                    ttfb_ms = outcome.ttfb_ms;
                    log_status = outcome.status;
                    log_ok = outcome.ok;
                    log_error_code = outcome.error_code.clone();
                    log_error_message = outcome.error_message.clone();

                    if outcome.ok {
                        if let Some(pending) = &pending_response {
                            if !responder.head(pending.status, pending.headers.clone()).await {
                                let error = ApiError::new(
                                    ErrorType::ApiError,
                                    "Failed to write the response to the client.",
                                    Some("response_write_failed".to_string()),
                                    None,
                                    Some(502),
                                );
                                fail_and_log(
                                    &state,
                                    &mut request_state,
                                    &mut responder,
                                    &error,
                                    surface,
                                    &request_id,
                                    model_id.clone(),
                                    Some(fresh.clone()),
                                    attempts,
                                    None,
                                    Vec::new(),
                                    stream,
                                    ttfb_ms,
                                    usage,
                                    upstream_request_id.clone(),
                                )
                                .await;
                                return Ok(());
                            }
                        }
                        if attempts > 1 {
                            let row = new_attempt(NewAttempt {
                                request_id: request_id.clone(),
                                provider_id: fresh.id.clone(),
                                provider_name: Some(fresh.name.clone()),
                                attempt: attempts,
                                status: Some(outcome.status as i64),
                                ok: true,
                                error_code: None,
                                error_message: None,
                                latency_ms: Some(latency_ms),
                                upstream_request_id: upstream_request_id.clone(),
                            });
                            insert_attempt(&state, &row);
                        }
                        let healthy = state
                            .repo
                            .record_provider_success(&fresh.id, (now_ms() - started_at).max(0))
                            .unwrap_or(false);
                        if healthy {
                            emit_provider_transition(
                                &state,
                                &fresh,
                                ProviderEventState::Ok,
                                Some(outcome.status as i64),
                                None,
                            );
                        }
                        if let Some(sticky) = &sticky_key {
                            let mut affinity = state.affinity.lock().unwrap_or_else(|e| e.into_inner());
                            remember_sticky_provider(&mut affinity, sticky, &fresh.id, now_ms());
                        }
                        provider = Some(fresh.clone());
                        if let Some(key) = &cache_key {
                            if let Some(pending) = &pending_response {
                                let now = now_ms();
                                let entry = CachedResponse {
                                    status: pending.status,
                                    headers: pending.headers.clone(),
                                    body: Bytes::from(pending.body.clone()),
                                    usage: outcome.usage,
                                    provider: fresh.clone(),
                                    expires_at: now + cache_ttl_ms,
                                };
                                let mut cache = state
                                    .response_cache
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner());
                                cache.insert(key.clone(), entry, cache_max_entries, now);
                            }
                        }
                        finalize_proxy_log(
                            &state,
                            &mut request_state,
                            &request_id,
                            started_at,
                            &key,
                            provider.clone(),
                            model_id.clone(),
                            surface,
                            stream,
                            outcome.status,
                            true,
                            None,
                            None,
                            ttfb_ms,
                            usage,
                            attempts,
                            &client_ip,
                            &user_agent,
                            upstream_request_id.clone(),
                        );
                        if let Some(pending) = pending_response {
                            let _ = responder.chunk(Bytes::from(pending.body)).await;
                        }
                        return Ok(());
                    }

                    if outcome.aborted {
                        provider = Some(fresh.clone());
                        let error = ApiError::new(
                            ErrorType::ConnectionError,
                            "Client aborted the request.",
                            Some("client_aborted".to_string()),
                            None,
                            Some(499),
                        );
                        fail_and_log(
                            &state,
                            &mut request_state,
                            &mut responder,
                            &error,
                            surface,
                            &request_id,
                            model_id.clone(),
                            provider.clone(),
                            attempts,
                            terminal_upstream_headers.clone(),
                            Vec::new(),
                            stream,
                            ttfb_ms,
                            usage,
                            upstream_request_id.clone(),
                        )
                        .await;
                        return Ok(());
                    }

                    let row = new_attempt(NewAttempt {
                        request_id: request_id.clone(),
                        provider_id: fresh.id.clone(),
                        provider_name: Some(fresh.name.clone()),
                        attempt: attempts,
                        status: if outcome.timed_out { None } else { Some(outcome.status as i64) },
                        ok: false,
                        error_code: outcome.error_code.clone(),
                        error_message: outcome.error_message.clone(),
                        latency_ms: Some(latency_ms),
                        upstream_request_id: upstream_request_id.clone(),
                    });
                    insert_attempt(&state, &row);
                    if outcome.provider_failure {
                        record_surface_failure(&state, &fresh, &outcome, cooldown_ms);
                    }
                    let surface_error = ApiError::new(
                        if outcome.timed_out { ErrorType::TimeoutError } else { ErrorType::ApiError },
                        outcome
                            .error_message
                            .clone()
                            .unwrap_or_else(|| "The upstream response could not be forwarded.".to_string()),
                        outcome.error_code.clone(),
                        None,
                        Some(outcome.status),
                    );
                    last_status = Some(outcome.status);
                    last_error = Some(surface_error.clone());
                    every_failure_rate_limited = false;
                    if !outcome.timed_out {
                        every_failure_timeout = false;
                    }
                    note_failure_code(
                        outcome.error_code.as_deref(),
                        &mut common_failure_code,
                        &mut common_failure_code_stable,
                    );
                    if outcome.retryable && !responder.head_sent {
                        index += 1;
                        continue;
                    }
                    provider = Some(fresh.clone());
                    if responder.head_sent {
                        finalize_proxy_log(
                            &state,
                            &mut request_state,
                            &request_id,
                            started_at,
                            &key,
                            provider.clone(),
                            model_id.clone(),
                            surface,
                            stream,
                            outcome.status,
                            false,
                            log_error_code.clone(),
                            log_error_message.clone(),
                            ttfb_ms,
                            usage,
                            attempts,
                            &client_ip,
                            &user_agent,
                            upstream_request_id.clone(),
                        );
                        return Ok(());
                    }
                    fail_and_log(
                        &state,
                        &mut request_state,
                        &mut responder,
                        &surface_error,
                        surface,
                        &request_id,
                        model_id.clone(),
                        provider.clone(),
                        attempts,
                        terminal_upstream_headers.clone(),
                        Vec::new(),
                        stream,
                        ttfb_ms,
                        usage,
                        upstream_request_id.clone(),
                    )
                    .await;
                    return Ok(());
                }
                AttemptResult::Retry { status, error, headers: fail_headers, upstream_request_id: attempt_upstream_id, .. } => {
                    if fail_headers.is_some() {
                        terminal_upstream_headers = fail_headers;
                    }
                    if let Some(id) = attempt_upstream_id {
                        upstream_request_id = Some(id);
                    }
                    last_status = status;
                    last_error = Some(error.clone());
                    if status != Some(429) {
                        every_failure_rate_limited = false;
                    }
                    if status.is_some() || !is_timeout_failure(&error) {
                        every_failure_timeout = false;
                    }
                    note_failure_code(
                        error.code.as_deref().or(Some(error.error_type.as_str())),
                        &mut common_failure_code,
                        &mut common_failure_code_stable,
                    );
                    index += 1;
                }
                AttemptResult::Fatal { status, error, headers: fail_headers, upstream_request_id: attempt_upstream_id, .. } => {
                    if fail_headers.is_some() {
                        terminal_upstream_headers = fail_headers;
                    }
                    if let Some(id) = attempt_upstream_id {
                        upstream_request_id = Some(id);
                    }
                    last_status = status;
                    last_error = Some(error.clone());
                    if status != Some(429) {
                        every_failure_rate_limited = false;
                    }
                    if status.is_some() || !is_timeout_failure(&error) {
                        every_failure_timeout = false;
                    }
                    note_failure_code(
                        error.code.as_deref().or(Some(error.error_type.as_str())),
                        &mut common_failure_code,
                        &mut common_failure_code_stable,
                    );
                    if status == Some(404)
                        && synced_owner_provider_id.is_some()
                        && Some(fresh.id.clone()) != synced_owner_provider_id
                    {
                        mismatch_error = Some(error);
                        let owner_id = synced_owner_provider_id.clone().unwrap();
                        {
                            let mut affinity = state.affinity.lock().unwrap_or_else(|e| e.into_inner());
                            remember_model_owner(&mut affinity, &trimmed_model, &owner_id, now_ms());
                        }
                        if let Some(owner_position) = ordered
                            .iter()
                            .enumerate()
                            .position(|(position, entry)| position > index && entry.id == owner_id)
                        {
                            if owner_position > index + 1 {
                                let owner = ordered.remove(owner_position);
                                ordered.insert(index + 1, owner);
                            }
                        }
                        index += 1;
                        continue;
                    }
                    fatal_error = Some(error);
                    provider = Some(fresh.clone());
                    break;
                }
            }
        }
        let _ = &mut last_error;

        if provider.is_none() {
            if aborted {
                let error = ApiError::new(
                    ErrorType::ConnectionError,
                    "Client aborted the request.",
                    Some("client_aborted".to_string()),
                    None,
                    Some(499),
                );
                fail_and_log(
                    &state,
                    &mut request_state,
                    &mut responder,
                    &error,
                    surface,
                    &request_id,
                    model_id.clone(),
                    None,
                    attempts,
                    terminal_upstream_headers.clone(),
                    Vec::new(),
                    stream,
                    ttfb_ms,
                    usage,
                    upstream_request_id.clone(),
                )
                .await;
                return Ok(());
            }
            if let Some(fatal) = fatal_error.clone() {
                fail_and_log(&state, &mut request_state, &mut responder, &fatal, surface, &request_id, model_id.clone(), last_attempt_provider.clone(), attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            let last_is_mismatch = match (&mismatch_error, &last_error) {
                (Some(mismatch), Some(last)) => {
                    mismatch.message == last.message
                        && mismatch.status == last.status
                        && mismatch.code == last.code
                }
                _ => false,
            };
            if last_is_mismatch {
                let error = mismatch_error.clone().unwrap();
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), last_attempt_provider.clone(), attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            if attempts > 0 && every_failure_rate_limited && last_status == Some(429) {
                let cooldown_until = state
                    .repo
                    .list_providers()
                    .ok()
                    .and_then(|providers| smallest_cooldown_until(&providers, now_ms()));
                let retry_after = retry_after_seconds(cooldown_until, now_ms());
                let extra = vec![
                    ("retry-after".to_string(), retry_after.to_string()),
                    (
                        "x-opencode-router-cooldown-until".to_string(),
                        cooldown_until.unwrap_or_else(|| now_ms() + retry_after * 1000).to_string(),
                    ),
                ];
                let error = ApiError::new(
                    ErrorType::RateLimitError,
                    "All providers are rate limited (HTTP 429). Try again shortly.",
                    Some("all_providers_rate_limited".to_string()),
                    None,
                    Some(429),
                );
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), last_attempt_provider.clone(), attempts, terminal_upstream_headers.clone(), extra, stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            if attempts > 0 && every_failure_timeout {
                let error = ApiError::new(
                    ErrorType::TimeoutError,
                    last_error
                        .as_ref()
                        .map(|e| e.message.clone())
                        .unwrap_or_else(|| "Every provider timed out.".to_string()),
                    Some("upstream_timeout".to_string()),
                    None,
                    Some(504),
                );
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), last_attempt_provider.clone(), attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            if attempts == 0
                && common_failure_code_stable
                && common_failure_code.as_deref() == Some("provider_busy")
            {
                let error = last_error.clone().unwrap_or_else(|| {
                    ApiError::new(
                        ErrorType::OverloadedError,
                        "Every provider is at its concurrency limit.",
                        Some("provider_busy".to_string()),
                        None,
                        Some(503),
                    )
                });
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), last_attempt_provider.clone(), attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            if attempts > 0
                && common_failure_code_stable
                && common_failure_code.as_deref() == Some("invalid_provider_credentials")
            {
                let error = ApiError::new(
                    ErrorType::ApiError,
                    last_error
                        .as_ref()
                        .map(|e| e.message.clone())
                        .unwrap_or_else(|| "Provider credentials are invalid".to_string()),
                    Some("invalid_provider_credentials".to_string()),
                    None,
                    Some(502),
                );
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), last_attempt_provider.clone(), attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            if attempts > 0
                && common_failure_code_stable
                && matches!(
                    common_failure_code.as_deref(),
                    Some("upstream_body_failed" | "upstream_not_streaming" | "upstream_unexpected_stream")
                )
            {
                let code = common_failure_code.clone().unwrap();
                let status = match last_status {
                    Some(s) if s >= 400 => s,
                    _ => 502,
                };
                let error = ApiError::new(
                    ErrorType::ApiError,
                    last_error
                        .as_ref()
                        .map(|e| e.message.clone())
                        .unwrap_or_else(|| "The upstream response could not be forwarded.".to_string()),
                    Some(code),
                    None,
                    Some(status),
                );
                fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), last_attempt_provider.clone(), attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
                return Ok(());
            }
            let status = match last_status {
                Some(s) if s >= 400 => s,
                _ => last_error.as_ref().map(|e| e.status).unwrap_or(502),
            };
            let error = ApiError::new(
                last_error.as_ref().map(|e| e.error_type).unwrap_or(ErrorType::ApiError),
                last_error
                    .as_ref()
                    .map(|e| e.message.clone())
                    .unwrap_or_else(|| "No provider could serve the request; every provider is cooling down.".to_string()),
                Some("all_providers_failed".to_string()),
                None,
                Some(status),
            );
            fail_and_log(&state, &mut request_state, &mut responder, &error, surface, &request_id, model_id.clone(), last_attempt_provider.clone(), attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
            return Ok(());
        }

        if let Some(fatal) = fatal_error {
            fail_and_log(&state, &mut request_state, &mut responder, &fatal, surface, &request_id, model_id.clone(), provider.clone(), attempts, terminal_upstream_headers.clone(), Vec::new(), stream, ttfb_ms, usage, upstream_request_id.clone()).await;
            return Ok(());
        }
        finalize_proxy_log(
            &state,
            &mut request_state,
            &request_id,
            started_at,
            &key,
            provider.clone(),
            model_id.clone(),
            surface,
            stream,
            log_status,
            log_ok,
            log_error_code.clone(),
            log_error_message.clone(),
            ttfb_ms,
            usage,
            attempts,
            &client_ip,
            &user_agent,
            upstream_request_id.clone(),
        );
        Ok(())
    }
    .await;

    watch_task.abort();
    if result.is_err() {
        let error =
            ApiError::internal("Internal server error.", Some("internal_error".to_string()));
        fail_and_log(
            &state,
            &mut request_state,
            &mut responder,
            &error,
            surface,
            &request_id,
            model_id.clone(),
            provider.clone(),
            attempts,
            None,
            Vec::new(),
            stream,
            ttfb_ms,
            usage,
            upstream_request_id.clone(),
        )
        .await;
    }
}
