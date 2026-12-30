//! /admin/api/bootstrap, /stats, /activity and the /events SSE feed
//! (ported from src/admin/stats.ts).

use axum::body::{Body, Bytes};
use axum::extract::{RawQuery, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Extension;
use okr_core::settings::SETTING_MODELS_SYNC_PROVIDER_ID;
use okr_core::types::{now_ms, SessionRow};
use okr_db::{LogQuery, RecentCounts, StatsOverview};
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::events::Subscription;
use crate::util::*;
use crate::{AdminState, DbExt};

const STATS_CACHE_TTL_MS: i64 = 2_000;
const DRAIN_TIMEOUT_MS: u64 = 15_000;
pub const MAX_EVENTS_STREAMS: usize = 32;
pub const EVENTS_HEARTBEAT_MS: u64 = 5_000;
const HEARTBEAT_WINDOW_MS: i64 = 60_000;
const HEARTBEAT_MEMO_TTL_MS: i64 = 1_000;
const EVENTS_QUEUE_LIMIT: usize = 256;

pub struct StatsCacheEntry {
    pub at: i64,
    pub overview: StatsOverview,
}

pub struct HeartbeatMemo {
    pub window_ms: i64,
    pub at: i64,
    pub requests: i64,
    pub errors: i64,
}

struct WindowConfig {
    window_ms: i64,
    bucket_ms: i64,
}

fn stats_window(name: &str) -> Option<WindowConfig> {
    match name {
        "1h" => Some(WindowConfig {
            window_ms: 3_600_000,
            bucket_ms: 60_000,
        }),
        "6h" => Some(WindowConfig {
            window_ms: 21_600_000,
            bucket_ms: 300_000,
        }),
        "24h" => Some(WindowConfig {
            window_ms: 86_400_000,
            bucket_ms: 600_000,
        }),
        "7d" => Some(WindowConfig {
            window_ms: 604_800_000,
            bucket_ms: 3_600_000,
        }),
        "30d" => Some(WindowConfig {
            window_ms: 2_592_000_000,
            bucket_ms: 21_600_000,
        }),
        _ => None,
    }
}

/** Test/ops helper: force the next /stats call to hit the database. */
pub fn clear_stats_cache(state: &AdminState) {
    state
        .stats_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

pub fn reset_event_streams(state: &AdminState) {
    state.open_streams.store(0, Ordering::SeqCst);
}

pub fn active_event_stream_count(state: &AdminState) -> usize {
    state.open_streams.load(Ordering::SeqCst)
}

/** Reserves one of the bounded SSE slots; false means the cap is reached. */
pub fn acquire_event_stream(state: &AdminState) -> bool {
    let current = state.open_streams.load(Ordering::SeqCst);
    if current >= MAX_EVENTS_STREAMS {
        return false;
    }
    if state
        .open_streams
        .compare_exchange(current, current + 1, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        return true;
    }
    acquire_event_stream(state)
}

pub fn release_event_stream(state: &AdminState) {
    loop {
        let current = state.open_streams.load(Ordering::SeqCst);
        let next = current.saturating_sub(1);
        if state
            .open_streams
            .compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            break;
        }
    }
}

/** Re-check the session row + expiry on every heartbeat. */
pub fn event_stream_authorized(state: &AdminState, session: Option<&SessionRow>) -> bool {
    let Some(session) = session else {
        return false;
    };
    if session.expires_at <= now_ms() {
        return false;
    }
    state.repo.get_session(&session.id).ok().flatten().is_some()
}

pub fn clear_heartbeat_memo(state: &AdminState) {
    *state
        .heartbeat_memo
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
}

fn cached_overview(
    state: &AdminState,
    key: &str,
    config: &WindowConfig,
    active_requests: i64,
) -> AdminResult<StatsOverview> {
    let now = now_ms();
    {
        let cache = state.stats_cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.get(key) {
            if now - cached.at < STATS_CACHE_TTL_MS {
                return Ok(cached.overview.clone());
            }
        }
    }
    let overview = state
        .repo
        .stats_overview(config.window_ms, config.bucket_ms, active_requests)
        .or500()?;
    state
        .stats_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(
            key.to_string(),
            StatsCacheEntry {
                at: now,
                overview: overview.clone(),
            },
        );
    Ok(overview)
}

fn window_from(pairs: &[(String, String)]) -> AdminResult<(String, WindowConfig)> {
    reject_repeated_query(pairs, &["window"])?;
    let requested = query_one(pairs, "window");
    match requested {
        None => Ok(("1h".to_string(), stats_window("1h").unwrap())),
        Some(name) => match stats_window(name) {
            Some(config) => Ok((name.to_string(), config)),
            None => fail(
                400,
                "invalid_request",
                "window must be one of 1h, 6h, 24h, 7d, 30d",
            ),
        },
    }
}

fn heartbeat_counts(state: &AdminState, window_ms: i64, now: i64) -> AdminResult<RecentCounts> {
    {
        let memo = state
            .heartbeat_memo
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = memo.as_ref() {
            if cached.window_ms == window_ms && now - cached.at < HEARTBEAT_MEMO_TTL_MS {
                return Ok(RecentCounts {
                    requests: cached.requests,
                    errors: cached.errors,
                });
            }
        }
    }
    let counts = state.repo.recent_counts(window_ms).or500()?;
    *state
        .heartbeat_memo
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(HeartbeatMemo {
        window_ms,
        at: now,
        requests: counts.requests,
        errors: counts.errors,
    });
    Ok(counts)
}

pub fn stats_heartbeat(state: &AdminState) -> AdminResult<Value> {
    let now = now_ms();
    let counts = heartbeat_counts(state, HEARTBEAT_WINDOW_MS, now)?;
    Ok(json!({
        "activeRequests": state.active_requests(),
        "requestsLast60s": counts.requests,
        "errorsLast60s": counts.errors,
        "ts": now,
    }))
}

/* ---------------------------------------------------------------- routes */

pub async fn bootstrap(State(state): State<AdminState>) -> AdminResult<Response> {
    let providers = state.repo.list_providers().or500()?;
    let enabled_providers = providers.iter().filter(|p| p.enabled).count();
    let keys_active = active_key_count(&state)?;
    let models_enabled = state.repo.count_enabled_models().or500()?;
    let model_count = state.repo.count_models().or500()?;
    let key_count = state.repo.count_api_keys().or500()?;
    let settings = state.repo.all_settings().or500()?;
    let (settings_view, _) = sanitize_settings(&settings);
    let sync_provider = state
        .repo
        .get_setting(SETTING_MODELS_SYNC_PROVIDER_ID)
        .or500()?
        .filter(|v| !v.is_empty());
    Ok(json_response(json!({
        "version": ADMIN_VERSION,
        "uptimeMs": now_ms() - state.started_at,
        "startedAt": state.started_at,
        "gatewayReady": enabled_providers > 0 && models_enabled > 0 && keys_active > 0,
        "hasProviders": enabled_providers > 0,
        "hasApiKeys": keys_active > 0,
        "hasModels": models_enabled > 0,
        "providerCount": providers.len(),
        "modelCount": model_count,
        "keyCount": key_count,
        "syncedAt": setting_timestamp(&state, okr_core::settings::SETTING_MODELS_SYNCED_AT),
        "syncProviderId": sync_provider,
        "activeRequests": state.active_requests(),
        "settings": settings_view,
    })))
}

pub async fn stats(
    State(state): State<AdminState>,
    RawQuery(raw_query): RawQuery,
) -> AdminResult<Response> {
    let pairs = parse_query(raw_query.as_deref());
    let (key, config) = window_from(&pairs)?;
    let active_requests = state.active_requests();
    let overview = cached_overview(&state, &key, &config, active_requests)?;
    let mut value = serde_json::to_value(&overview)
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
    let obj = value
        .as_object_mut()
        .ok_or_else(|| HttpError::new(500, "internal_error", "Internal server error"))?;
    obj.insert("activeRequests".into(), json!(active_requests));
    obj.insert(
        "health".into(),
        serde_json::to_value(build_health(&state, active_requests)?).unwrap_or(Value::Null),
    );
    obj.insert("window".into(), json!(key));
    Ok(json_response(value))
}

pub async fn activity(
    State(state): State<AdminState>,
    RawQuery(raw_query): RawQuery,
) -> AdminResult<Response> {
    let pairs = parse_query(raw_query.as_deref());
    let limit_matches: Vec<&str> = pairs
        .iter()
        .filter(|(k, _)| k == "limit")
        .map(|(_, v)| v.as_str())
        .collect();
    let limit = match limit_matches.as_slice() {
        [] => 20,
        [single] => query_int(single, "limit", 1, 500)?,
        _ => return fail(400, "invalid_request", "limit must be an integer"),
    };
    let now = now_ms();

    let log_page = state
        .repo
        .list_logs(&LogQuery {
            limit: Some(limit),
            ..Default::default()
        })
        .or500()?;
    let mut items: Vec<Value> = log_page
        .rows
        .iter()
        .map(|row| {
            json!({
                "id": row.id,
                "type": "request",
                "ts": row.ts,
                "title": format!("{} {}", row.surface, row.model.clone().unwrap_or_else(|| "unknown model".to_string())),
                "status": row.status,
                "ok": row.ok,
                "model": row.model,
                "providerName": row.provider_name,
                "keyName": row.key_name,
                "latencyMs": row.latency_ms,
                "totalTokens": row.total_tokens,
                "errorCode": row.error_code,
                "errorMessage": row.error_message,
                "stream": row.stream,
            })
        })
        .collect();

    let audit_rows = state
        .repo
        .list_audit_by_action_prefix("provider", limit)
        .or500()?;
    for item in audit_rows {
        items.push(json!({
            "id": item.id,
            "type": "provider",
            "ts": item.ts,
            "title": item.action,
            "status": null,
            "ok": true,
            "model": null,
            "providerName": item.target,
            "keyName": null,
            "latencyMs": null,
            "totalTokens": 0,
            "errorCode": null,
            "errorMessage": item.detail,
            "stream": false,
        }));
    }

    let providers = state.repo.list_providers().or500()?;
    for provider in providers {
        let Some(checked) = provider.last_checked_at else {
            continue;
        };
        if checked <= now - 7 * 24 * 60 * 60 * 1000 {
            continue;
        }
        let status = provider.status;
        items.push(json!({
            "id": format!("provider:{}:{}", provider.id, checked),
            "type": "provider",
            "ts": checked,
            "title": format!("provider {status}"),
            "status": status.as_str(),
            "ok": status.as_str() == "ok",
            "model": null,
            "providerName": provider.name,
            "keyName": null,
            "latencyMs": provider.last_latency_ms,
            "totalTokens": 0,
            "errorCode": if status.as_str() == "ok" { Value::Null } else { json!("provider_error") },
            "errorMessage": provider.last_error,
            "stream": false,
        }));
    }
    items.sort_by(|a, b| {
        let at = a.get("ts").and_then(|v| v.as_i64()).unwrap_or(0);
        let bt = b.get("ts").and_then(|v| v.as_i64()).unwrap_or(0);
        bt.cmp(&at)
    });
    items.truncate(limit as usize);
    Ok(json_response(json!({ "items": items })))
}

/* ---------------------------------------------------------------- SSE */

pub fn format_sse_frame(event: Option<&str>, data: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(event) = event {
        if !event.is_empty() {
            lines.push(format!("event: {event}"));
        }
    }
    for line in data.split('\n') {
        lines.push(format!("data: {line}"));
    }
    format!("{}\n\n", lines.join("\n"))
}

pub fn format_sse_json(event: &str, payload: &Value) -> String {
    format_sse_frame(Some(event), &payload.to_string())
}

struct StreamSlot {
    state: AdminState,
}

impl Drop for StreamSlot {
    fn drop(&mut self) {
        release_event_stream(&self.state);
    }
}

struct EventQueue {
    frames: Mutex<VecDeque<String>>,
    notify: tokio::sync::Notify,
}

impl EventQueue {
    fn new() -> Self {
        Self {
            frames: Mutex::new(VecDeque::new()),
            notify: tokio::sync::Notify::new(),
        }
    }
    fn push(&self, frame: String) {
        let mut frames = self.frames.lock().unwrap_or_else(|e| e.into_inner());
        if frames.len() >= EVENTS_QUEUE_LIMIT {
            frames.pop_front();
        }
        frames.push_back(frame);
        drop(frames);
        self.notify.notify_one();
    }
    fn pop(&self) -> Option<String> {
        self.frames
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pop_front()
    }
}

fn sse_push(queue: &EventQueue, event: &str, payload: &Value) {
    queue.push(format_sse_json(event, payload));
}

pub async fn events(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    _headers: HeaderMap,
) -> Response {
    if !acquire_event_stream(&state) {
        return HttpError::new(
            503,
            "too_many_streams",
            format!("Too many concurrent event streams (max {MAX_EVENTS_STREAMS})"),
        )
        .into_response();
    }
    let slot = StreamSlot {
        state: state.clone(),
    };
    let queue = Arc::new(EventQueue::new());
    let initial = match stats_heartbeat(&state) {
        Ok(payload) => format_sse_json("stats", &payload),
        Err(error) => return error.into_response(),
    };
    queue.push(initial);

    let mut subscriptions: Vec<Subscription> = Vec::new();
    {
        let queue = queue.clone();
        subscriptions.push(state.events.on_request_start(move |event| {
            if let Ok(payload) = serde_json::to_value(event) {
                sse_push(&queue, "request:start", &payload);
            }
        }));
    }
    {
        let queue = queue.clone();
        subscriptions.push(state.events.on_request_end(move |event| {
            if let Ok(payload) = serde_json::to_value(event) {
                sse_push(&queue, "request:end", &payload);
            }
        }));
    }
    {
        let queue = queue.clone();
        subscriptions.push(state.events.on_provider(move |event| {
            if let Ok(payload) = serde_json::to_value(event) {
                sse_push(&queue, "provider:update", &payload);
            }
        }));
    }

    let session = info.session.clone();
    let state_for_stream = state.clone();
    let stream = async_stream::stream! {
        let _slot = slot;
        let _subscriptions = subscriptions;
        let mut heartbeat = tokio::time::interval(Duration::from_millis(EVENTS_HEARTBEAT_MS));
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        heartbeat.tick().await;
        let mut heartbeat_failures = 0;
        loop {
            while let Some(frame) = queue.pop() {
                yield Ok::<Bytes, std::io::Error>(Bytes::from(frame));
            }
            tokio::select! {
                _ = heartbeat.tick() => {
                    if !event_stream_authorized(&state_for_stream, session.as_ref()) {
                        break;
                    }
                    match stats_heartbeat(&state_for_stream) {
                        Ok(payload) => {
                            queue.push(format_sse_json("stats", &payload));
                            heartbeat_failures = 0;
                        }
                        Err(error) => {
                            heartbeat_failures += 1;
                            tracing::warn!(error = %error.message, failures = heartbeat_failures, "events heartbeat failed");
                            if heartbeat_failures >= 3 {
                                break;
                            }
                        }
                    }
                }
                _ = queue.notify.notified() => {}
            }
        }
    };
    let mut response = Response::new(Body::from_stream(stream));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-transform"),
    );
    response
        .headers_mut()
        .insert(header::CONNECTION, HeaderValue::from_static("keep-alive"));
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    let _ = DRAIN_TIMEOUT_MS;
    let _ = AtomicUsize::new(0);
    response
}

#[allow(dead_code)]
fn _unused() {
    let _ = now_ms();
}
