//! Prometheus text-format metrics for a self-hosted operator (ported from src/admin/metrics.ts).

use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use okr_core::crypto::safe_equal;
use okr_core::types::{now_ms, RequestLogRow};
use serde_json::json;
use std::collections::BTreeMap;

use crate::util::{build_health, effective_provider_status, AdminResult, DbExt, HttpError};
use crate::AdminState;

const DURATION_BUCKETS_MS: [i64; 10] = [
    50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000,
];

pub const METRICS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";
pub const METRICS_WINDOW_MS: i64 = 3_600_000;
const METRICS_BUCKET_MS: i64 = 60_000;
const METRICS_TRAILING_MS: i64 = 60_000;
const METRICS_CACHE_TTL_MS: i64 = 2_000;

#[derive(Default)]
pub struct MetricsCacheEntry {
    pub at: i64,
    pub text: String,
}

#[derive(Default)]
pub struct RuntimeMetrics {
    pub requests: i64,
    pub errors: i64,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub tokens_total: i64,
    pub attempts: i64,
    pub duration_sum: i64,
    pub duration_count: i64,
    pub buckets: [i64; 10],
    pub cache_hits: i64,
}

/// Counts one gateway response-cache hit for the process-lifetime Prometheus counter.
pub fn record_cache_hit_metric(state: &AdminState) {
    let mut metrics = state
        .runtime_metrics
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    metrics.cache_hits += 1;
}

pub fn record_request_metrics(state: &AdminState, log: &RequestLogRow) {
    let mut metrics = state
        .runtime_metrics
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    metrics.requests += 1;
    if !log.ok {
        metrics.errors += 1;
    }
    metrics.tokens_in += log.input_tokens;
    metrics.tokens_out += log.output_tokens;
    metrics.tokens_total += log.total_tokens;
    metrics.attempts += log.attempts;
    let duration = log.latency_ms.unwrap_or(0).max(0);
    metrics.duration_sum += duration;
    metrics.duration_count += 1;
    for (index, bound) in DURATION_BUCKETS_MS.iter().enumerate() {
        if duration <= *bound {
            metrics.buckets[index] += 1;
        }
    }
}

pub fn reset_runtime_metrics(state: &AdminState) {
    let mut metrics = state
        .runtime_metrics
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    *metrics = RuntimeMetrics::default();
}

fn escape_label_value(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('\n', "\\n")
        .replace('"', "\\\"")
}

fn escape_help(text: &str) -> String {
    text.replace('\\', "\\\\").replace('\n', "\\n")
}

fn format_value(value: f64) -> String {
    if !value.is_finite() {
        return "0".to_string();
    }
    if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{}", value as i64)
    } else {
        let text = format!("{value}");
        text
    }
}

struct MetricSample {
    labels: BTreeMap<String, String>,
    value: f64,
}

impl MetricSample {
    fn bare(value: f64) -> Self {
        Self {
            labels: BTreeMap::new(),
            value,
        }
    }
    fn labeled(labels: &[(&str, &str)], value: f64) -> Self {
        Self {
            labels: labels
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect(),
            value,
        }
    }
}

fn render_labels(labels: &BTreeMap<String, String>) -> String {
    if labels.is_empty() {
        return String::new();
    }
    let inner: Vec<String> = labels
        .iter()
        .map(|(name, value)| format!("{name}=\"{}\"", escape_label_value(value)))
        .collect();
    format!("{{{}}}", inner.join(","))
}

fn render_metric(
    lines: &mut Vec<String>,
    name: &str,
    metric_type: &str,
    help: &str,
    samples: &[MetricSample],
) {
    lines.push(format!("# HELP {name} {}", escape_help(help)));
    lines.push(format!("# TYPE {name} {metric_type}"));
    for sample in samples {
        lines.push(format!(
            "{name}{} {}",
            render_labels(&sample.labels),
            format_value(sample.value)
        ));
    }
}

fn build_prometheus_metrics(state: &AdminState, now: i64) -> AdminResult<String> {
    let mut lines: Vec<String> = Vec::new();
    let active_requests = state.active_requests();
    let overview = state
        .repo
        .stats_overview(METRICS_WINDOW_MS, METRICS_BUCKET_MS, active_requests)
        .or500()?;
    let trailing = state.repo.recent_counts(METRICS_TRAILING_MS).or500()?;
    let mut providers = state.repo.list_providers().or500()?;
    providers.sort_by(|a, b| a.id.cmp(&b.id));
    let health = build_health(state, active_requests)?;
    let window_secs = METRICS_WINDOW_MS / 1000;

    render_metric(
        &mut lines,
        "opencode_router_up",
        "gauge",
        "Always 1 while the router process is serving.",
        &[MetricSample::bare(1.0)],
    );
    let gateway_ready = health.providers.iter().any(|p| p.enabled)
        && health.models_enabled > 0
        && health.keys_active > 0;
    render_metric(
        &mut lines,
        "opencode_router_gateway_ready",
        "gauge",
        "1 when at least one enabled provider, one enabled model and one active API key exist, i.e. the gateway will serve /v1/* traffic.",
        &[MetricSample::bare(if gateway_ready { 1.0 } else { 0.0 })],
    );
    render_metric(
        &mut lines,
        "opencode_router_providers_disabled",
        "gauge",
        "Configured providers that are currently disabled.",
        &[MetricSample::bare(
            providers.iter().filter(|p| !p.enabled).count() as f64,
        )],
    );
    render_metric(
        &mut lines,
        "opencode_router_uptime_seconds",
        "gauge",
        "Seconds since the router process started.",
        &[MetricSample::bare(
            ((now - state.started_at) as f64 / 1000.0).max(0.0),
        )],
    );
    render_metric(
        &mut lines,
        "opencode_router_active_requests",
        "gauge",
        "Gateway requests currently in flight (matches /health and the dashboard).",
        &[MetricSample::bare(active_requests as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_requests_last_60s",
        "gauge",
        "Request log rows written in the trailing 60 seconds.",
        &[MetricSample::bare(trailing.requests as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_errors_last_60s",
        "gauge",
        "Failed request log rows written in the trailing 60 seconds.",
        &[MetricSample::bare(trailing.errors as f64)],
    );

    let mut by_surface = overview.by_surface.clone();
    by_surface.sort_by_key(|a| a.surface.to_string());
    render_metric(
        &mut lines,
        "opencode_router_requests",
        "gauge",
        &format!("Requests logged in the trailing {window_secs}s, by surface."),
        &by_surface
            .iter()
            .map(|e| {
                MetricSample::labeled(&[("surface", &e.surface.to_string())], e.requests as f64)
            })
            .collect::<Vec<_>>(),
    );
    render_metric(
        &mut lines,
        "opencode_router_request_errors",
        "gauge",
        &format!("Failed requests in the trailing {window_secs}s, by surface."),
        &by_surface
            .iter()
            .map(|e| MetricSample::labeled(&[("surface", &e.surface.to_string())], e.errors as f64))
            .collect::<Vec<_>>(),
    );
    let mut by_status = overview.by_status.clone();
    by_status.sort_by_key(|e| e.status);
    render_metric(
        &mut lines,
        "opencode_router_responses",
        "gauge",
        &format!("Responses in the trailing {window_secs}s, by HTTP status."),
        &by_status
            .iter()
            .map(|e| MetricSample::labeled(&[("status", &e.status.to_string())], e.requests as f64))
            .collect::<Vec<_>>(),
    );
    render_metric(
        &mut lines,
        "opencode_router_tokens",
        "gauge",
        &format!(
            "Tokens in the trailing {window_secs}s, by kind. Cached and reasoning tokens are subsets of input/output, never added to them."
        ),
        &[
            MetricSample::labeled(&[("kind", "input")], overview.totals.tokens_in as f64),
            MetricSample::labeled(&[("kind", "output")], overview.totals.tokens_out as f64),
            MetricSample::labeled(&[("kind", "cached")], overview.totals.cached_tokens as f64),
            MetricSample::labeled(&[("kind", "reasoning")], overview.totals.reasoning_tokens as f64),
            MetricSample::labeled(&[("kind", "total")], overview.totals.tokens_total as f64),
        ],
    );
    render_metric(
        &mut lines,
        "opencode_router_latency_ms",
        "gauge",
        &format!("Request latency in the trailing {window_secs}s (quantiles plus the mean)."),
        &[
            MetricSample::labeled(
                &[("quantile", "0.5")],
                overview.totals.p50_latency_ms as f64,
            ),
            MetricSample::labeled(
                &[("quantile", "0.95")],
                overview.totals.p95_latency_ms as f64,
            ),
            MetricSample::labeled(
                &[("quantile", "avg")],
                overview.totals.avg_latency_ms as f64,
            ),
        ],
    );
    render_metric(
        &mut lines,
        "opencode_router_ttfb_ms_avg",
        "gauge",
        &format!("Mean time to first byte in the trailing {window_secs}s."),
        &[MetricSample::bare(overview.totals.avg_ttfb_ms as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_success_rate",
        "gauge",
        &format!("Successful-request ratio in the trailing {window_secs}s (0..1)."),
        &[MetricSample::bare(overview.totals.success_rate)],
    );

    render_metric(
        &mut lines,
        "opencode_router_providers_enabled",
        "gauge",
        "Enabled providers.",
        &[MetricSample::bare(
            providers.iter().filter(|p| p.enabled).count() as f64,
        )],
    );
    render_metric(
        &mut lines,
        "opencode_router_providers_total",
        "gauge",
        "Configured providers.",
        &[MetricSample::bare(providers.len() as f64)],
    );
    let mut health_samples = Vec::new();
    for provider in &providers {
        let effective = effective_provider_status(provider, now);
        for status in ["ok", "cooldown", "error", "unknown"] {
            health_samples.push(MetricSample::labeled(
                &[
                    ("provider", &provider.id),
                    ("name", &provider.name),
                    ("status", status),
                ],
                if effective.as_str() == status {
                    1.0
                } else {
                    0.0
                },
            ));
        }
    }
    render_metric(
        &mut lines,
        "opencode_router_provider_health",
        "gauge",
        "1 for the provider's current status label, 0 for the others.",
        &health_samples,
    );
    render_metric(
        &mut lines,
        "opencode_router_provider_cooldown_seconds",
        "gauge",
        "Seconds until the provider leaves cooldown (0 when it is not cooling down).",
        &providers
            .iter()
            .map(|provider| {
                MetricSample::labeled(
                    &[("provider", &provider.id), ("name", &provider.name)],
                    provider
                        .cooldown_until
                        .map(|until| ((until - now) as f64 / 1000.0).max(0.0))
                        .unwrap_or(0.0),
                )
            })
            .collect::<Vec<_>>(),
    );
    render_metric(
        &mut lines,
        "opencode_router_provider_success_total",
        "counter",
        "Successful upstream calls recorded for the provider since the database was created.",
        &providers
            .iter()
            .map(|provider| {
                MetricSample::labeled(
                    &[("provider", &provider.id), ("name", &provider.name)],
                    provider.success_count as f64,
                )
            })
            .collect::<Vec<_>>(),
    );
    render_metric(
        &mut lines,
        "opencode_router_provider_failure_total",
        "counter",
        "Failed upstream calls recorded for the provider since the database was created.",
        &providers
            .iter()
            .map(|provider| {
                MetricSample::labeled(
                    &[("provider", &provider.id), ("name", &provider.name)],
                    provider.failure_count as f64,
                )
            })
            .collect::<Vec<_>>(),
    );
    let mut by_provider = overview.by_provider.clone();
    by_provider.sort_by(|a, b| a.provider_id.cmp(&b.provider_id));
    render_metric(
        &mut lines,
        "opencode_router_provider_requests",
        "gauge",
        &format!("Requests served by the provider in the trailing {window_secs}s."),
        &by_provider
            .iter()
            .map(|entry| {
                MetricSample::labeled(
                    &[
                        ("provider", &entry.provider_id),
                        ("name", &entry.provider_name),
                    ],
                    entry.requests as f64,
                )
            })
            .collect::<Vec<_>>(),
    );
    render_metric(
        &mut lines,
        "opencode_router_provider_latency_ms_avg",
        "gauge",
        &format!("Mean upstream latency per provider in the trailing {window_secs}s."),
        &by_provider
            .iter()
            .map(|entry| {
                MetricSample::labeled(
                    &[
                        ("provider", &entry.provider_id),
                        ("name", &entry.provider_name),
                    ],
                    entry.avg_latency_ms as f64,
                )
            })
            .collect::<Vec<_>>(),
    );

    render_metric(
        &mut lines,
        "opencode_router_models_enabled",
        "gauge",
        "Enabled models in the registry.",
        &[MetricSample::bare(
            state.repo.count_enabled_models().or500()? as f64,
        )],
    );
    render_metric(
        &mut lines,
        "opencode_router_models_total",
        "gauge",
        "Models in the registry.",
        &[MetricSample::bare(state.repo.count_models().or500()? as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_keys_total",
        "gauge",
        "Gateway API keys (enabled, disabled and revoked).",
        &[MetricSample::bare(
            state.repo.count_api_keys().or500()? as f64
        )],
    );
    render_metric(
        &mut lines,
        "opencode_router_sessions_active",
        "gauge",
        "Unexpired dashboard sessions.",
        &[MetricSample::bare(
            state.repo.count_active_sessions(now_ms()).or500()? as f64,
        )],
    );
    let counts = state.repo.table_counts().or500()?.as_map();
    render_metric(
        &mut lines,
        "opencode_router_storage_rows",
        "gauge",
        "Rows currently stored per table (subject to the configured retention windows).",
        &counts
            .iter()
            .map(|(table, rows)| MetricSample::labeled(&[("table", table)], *rows as f64))
            .collect::<Vec<_>>(),
    );

    let runtime = state
        .runtime_metrics
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    render_metric(
        &mut lines,
        "opencode_router_requests_total",
        "counter",
        "Completed gateway requests in this process.",
        &[MetricSample::bare(runtime.requests as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_request_errors_total",
        "counter",
        "Failed gateway requests in this process.",
        &[MetricSample::bare(runtime.errors as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_tokens_input_total",
        "counter",
        "Input tokens observed by completed requests.",
        &[MetricSample::bare(runtime.tokens_in as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_tokens_output_total",
        "counter",
        "Output tokens observed by completed requests.",
        &[MetricSample::bare(runtime.tokens_out as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_tokens_total",
        "counter",
        "Total tokens observed by completed requests.",
        &[MetricSample::bare(runtime.tokens_total as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_upstream_attempts_total",
        "counter",
        "Upstream attempts made by completed requests.",
        &[MetricSample::bare(runtime.attempts as f64)],
    );
    render_metric(
        &mut lines,
        "opencode_router_response_cache_hits_total",
        "counter",
        "Gateway responses served from the optional response cache in this process.",
        &[MetricSample::bare(runtime.cache_hits as f64)],
    );
    lines.push(
        "# HELP opencode_router_request_duration_ms Request duration in milliseconds.".to_string(),
    );
    lines.push("# TYPE opencode_router_request_duration_ms histogram".to_string());
    for (index, bound) in DURATION_BUCKETS_MS.iter().enumerate() {
        lines.push(format!(
            "opencode_router_request_duration_ms_bucket{{le=\"{bound}\"}} {}",
            runtime.buckets[index]
        ));
    }
    lines.push(format!(
        "opencode_router_request_duration_ms_bucket{{le=\"+Inf\"}} {}",
        runtime.duration_count
    ));
    lines.push(format!(
        "opencode_router_request_duration_ms_sum {}",
        runtime.duration_sum
    ));
    lines.push(format!(
        "opencode_router_request_duration_ms_count {}",
        runtime.duration_count
    ));
    Ok(format!("{}\n", lines.join("\n")))
}

/**
 * Renders the whole exposition. An explicitly supplied clock renders unconditionally and
 * bypasses the short render cache (keeps tests deterministic).
 */
pub fn render_prometheus_metrics(state: &AdminState, now: Option<i64>) -> AdminResult<String> {
    let at = now.unwrap_or_else(now_ms);
    if now.is_none() {
        let cache = state
            .metrics_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.as_ref() {
            let age = at - cached.at;
            if (0..METRICS_CACHE_TTL_MS).contains(&age) {
                return Ok(cached.text.clone());
            }
        }
    }
    let text = build_prometheus_metrics(state, at)?;
    *state
        .metrics_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(MetricsCacheEntry {
        at,
        text: text.clone(),
    });
    Ok(text)
}

/* ---------------------------------------------------------------- GET /metrics */

fn metrics_auth_error(message: &str, code: &str, status: u16) -> Response {
    let mut response = (
        StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
        Json(json!({
            "error": { "message": message, "code": code }
        })),
    )
        .into_response();
    if status == 401 {
        response.headers_mut().insert(
            header::WWW_AUTHENTICATE,
            HeaderValue::from_static("Bearer realm=\"opencode-router-metrics\""),
        );
    }
    response
}

/** Opt-in Prometheus scrape endpoint; mount at GET /metrics. */
pub async fn metrics_handler(State(state): State<AdminState>, headers: HeaderMap) -> Response {
    let Some(expected) = state.config.metrics_token.clone() else {
        return metrics_auth_error("Not found", "not_found", 404);
    };
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|raw| {
            let trimmed = raw.trim();
            if trimmed.len() < 7 {
                return None;
            }
            let (prefix, rest) = trimmed.split_at(7);
            if prefix.eq_ignore_ascii_case("bearer ") {
                let token = rest.trim();
                if token.is_empty() {
                    None
                } else {
                    Some(token.to_string())
                }
            } else {
                None
            }
        });
    let raw_token = headers
        .get("x-metrics-token")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());
    let provided = bearer.or(raw_token);
    let Some(provided) = provided else {
        return metrics_auth_error("Invalid or missing metrics token.", "unauthorized", 401);
    };
    if !safe_equal(&provided, &expected) {
        return metrics_auth_error("Invalid or missing metrics token.", "unauthorized", 401);
    }
    match render_prometheus_metrics(&state, None) {
        Ok(text) => {
            let mut response = Response::new(axum::body::Body::from(text));
            response.headers_mut().insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static(METRICS_CONTENT_TYPE),
            );
            response
                .headers_mut()
                .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
            response
        }
        Err(error) => error.into_response(),
    }
}

#[allow(dead_code)]
fn _unused(_: &HttpError) {}
