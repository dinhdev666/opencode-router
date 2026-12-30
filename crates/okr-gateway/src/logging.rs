//! Single-row request logging, attempt rows and event emission helpers.

use crate::state::{
    GatewayRequestState, GatewayState, ProviderEvent, ProviderEventState, RequestEndEvent,
    RequestStartEvent,
};
use okr_core::crypto::uuid;
use okr_core::errors::{sanitize_error_code, sanitize_error_message, ApiError};
use okr_core::models::MAX_MODEL_ID_CHARS;
use okr_core::types::{
    now_ms, ApiKeyRow, AttemptRow, ProviderRow, ProviderStatus, RequestLogRow, Surface, Usage,
};
use std::panic::{catch_unwind, AssertUnwindSafe};

pub const MAX_LOG_USER_AGENT_CHARS: usize = 120;

pub fn emit_request_start(state: &GatewayState, event: RequestStartEvent) {
    let _ = catch_unwind(AssertUnwindSafe(|| state.events.emit_request_start(event)));
}

pub fn emit_request_end(state: &GatewayState, event: RequestEndEvent) {
    let _ = catch_unwind(AssertUnwindSafe(|| state.events.emit_request_end(event)));
}

pub fn emit_provider(state: &GatewayState, event: ProviderEvent) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        state.events.emit_provider(event.clone())
    }));
    let _ = catch_unwind(AssertUnwindSafe(|| state.alerts.provider_event(&event)));
}

pub fn provider_failure_state(status: Option<i64>) -> ProviderEventState {
    match status {
        Some(s) if s == 429 || s == 503 || s == 529 || s >= 500 => ProviderEventState::Cooldown,
        _ => ProviderEventState::Error,
    }
}

/// Emits a provider update only on a real state transition (or a lapsed cooldown).
pub fn emit_provider_transition(
    state: &GatewayState,
    previous: &ProviderRow,
    event_state: ProviderEventState,
    status: Option<i64>,
    message: Option<String>,
) {
    let now = now_ms();
    let lapsed_cooldown = previous
        .cooldown_until
        .map(|until| until <= now)
        .unwrap_or(false);
    if previous.status.as_str() == event_state.as_str() && !lapsed_cooldown {
        return;
    }
    let event = ProviderEvent {
        provider_id: previous.id.clone(),
        state: event_state,
        status,
        message,
        ts: now,
    };
    emit_provider(state, event);
}

pub fn new_attempt(input: NewAttempt) -> AttemptRow {
    AttemptRow {
        id: uuid(),
        request_id: input.request_id,
        ts: now_ms(),
        provider_id: input.provider_id,
        provider_name: input.provider_name,
        attempt: input.attempt,
        status: input.status,
        ok: input.ok,
        error_code: input
            .error_code
            .as_deref()
            .and_then(|code| sanitize_error_code(Some(code), &[])),
        error_message: input
            .error_message
            .as_deref()
            .map(|message| sanitize_error_message(message, &[])),
        latency_ms: input.latency_ms,
        upstream_request_id: input.upstream_request_id,
    }
}

pub struct NewAttempt {
    pub request_id: String,
    pub provider_id: String,
    pub provider_name: Option<String>,
    pub attempt: i64,
    pub status: Option<i64>,
    pub ok: bool,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub latency_ms: Option<i64>,
    pub upstream_request_id: Option<String>,
}

pub struct RequestLogInput {
    pub request_id: String,
    pub started_at: i64,
    pub key: Option<ApiKeyRow>,
    pub provider: Option<ProviderRow>,
    pub model: Option<String>,
    pub surface: Surface,
    pub stream: bool,
    pub status: u16,
    pub ok: bool,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub ttfb_ms: Option<i64>,
    pub usage: Option<Usage>,
    pub attempts: i64,
    pub client_ip: Option<String>,
    pub user_agent: Option<String>,
    pub upstream_request_id: Option<String>,
}

fn clamp_model(model: Option<String>) -> Option<String> {
    let model = model?;
    let cleaned: String = model
        .chars()
        .filter(|c| !((*c as u32) <= 0x1f || (*c as u32) == 0x7f))
        .collect();
    let clamped: String = cleaned.chars().take(MAX_MODEL_ID_CHARS).collect();
    if clamped.is_empty() {
        None
    } else {
        Some(clamped)
    }
}

/// Writes the single `request_logs` row and emits the paired `request:end` event.
pub fn record_request_log(state: &GatewayState, input: RequestLogInput) -> RequestLogRow {
    let usage = input.usage.unwrap_or_default();
    let secrets: Vec<String> = input
        .provider
        .as_ref()
        .map(|p| vec![p.api_key.clone()])
        .unwrap_or_default();
    let error_message = input
        .error_message
        .as_ref()
        .map(|message| sanitize_error_message(message, &secrets));
    let log = RequestLogRow {
        id: input.request_id.clone(),
        ts: input.started_at,
        key_id: input.key.as_ref().map(|k| k.id.clone()),
        key_name: input.key.as_ref().map(|k| k.name.clone()),
        provider_id: input.provider.as_ref().map(|p| p.id.clone()),
        provider_name: input.provider.as_ref().map(|p| p.name.clone()),
        model: clamp_model(input.model),
        surface: input.surface,
        stream: input.stream,
        status: input.status as i64,
        ok: input.ok,
        error_code: input
            .error_code
            .as_deref()
            .and_then(|code| sanitize_error_code(Some(code), &[])),
        error_message,
        latency_ms: Some((now_ms() - input.started_at).max(0)),
        ttfb_ms: input.ttfb_ms,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        total_tokens: usage.total_tokens,
        reasoning_tokens: usage.reasoning_tokens,
        cached_tokens: usage.cached_tokens,
        attempts: input.attempts,
        client_ip: input.client_ip,
        user_agent: input
            .user_agent
            .map(|ua| ua.chars().take(MAX_LOG_USER_AGENT_CHARS).collect()),
        upstream_request_id: input.upstream_request_id,
    };
    let _ = catch_unwind(AssertUnwindSafe(|| state.metrics.record_request(&log)));
    if let Err(error) = state.repo.insert_log(&log) {
        tracing::warn!(error = %error, request_id = %input.request_id, "failed to insert gateway request log");
    }
    emit_request_end(state, RequestEndEvent { log: log.clone() });
    log
}

/// Writes the single request-log row for a request rejected before any provider attempt.
pub fn log_rejected_request(
    state: &GatewayState,
    request_state: &mut GatewayRequestState,
    surface: Surface,
    error: &ApiError,
    emit_start: bool,
    model: Option<String>,
) {
    if emit_start {
        emit_request_start(
            state,
            RequestStartEvent {
                id: request_state.request_id.clone(),
                ts: request_state.started_at,
                surface,
                model: model.clone(),
                stream: false,
                key_name: request_state.key.as_ref().map(|k| k.name.clone()),
            },
        );
    }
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
            status: error.status,
            ok: false,
            error_code: Some(
                error
                    .code
                    .clone()
                    .unwrap_or_else(|| error.error_type.as_str().to_string()),
            ),
            error_message: Some(error.message.clone()),
            ttfb_ms: None,
            usage: None,
            attempts: 0,
            client_ip: request_state.client_ip.clone(),
            user_agent: request_state.user_agent.clone(),
            upstream_request_id: None,
        },
    );
    request_state.logged = true;
}

/// Maps a provider row status string to the event state for success transitions.
pub fn status_is_ok(status: ProviderStatus) -> bool {
    status == ProviderStatus::Ok
}
