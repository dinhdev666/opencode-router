//! Opt-in outbound incident alerts (ported from src/admin/alerts.ts).
//! Payloads contain only sanitized metadata and are HMAC-SHA256 signed when a secret is set.

use hmac::{Hmac, Mac};
use okr_core::types::{now_ms, RequestLogRow};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::{HashMap, VecDeque};
use std::time::Duration;

use crate::events::ProviderEvent;
use crate::util::*;
use crate::AdminState;

const SEVERITY_INFO: i64 = 1;
const SEVERITY_WARN: i64 = 2;
const SEVERITY_ERROR: i64 = 3;

#[derive(Default)]
pub struct AlertState {
    pub recent: HashMap<String, i64>,
    pub pending: i64,
    pub request_window: VecDeque<(i64, bool)>,
}

const ERROR_RATE_WINDOW_MS: i64 = 5 * 60 * 1000;
const ERROR_RATE_WINDOW_MAX_SAMPLES: usize = 4_096;

fn severity_rank(value: &str) -> Option<i64> {
    match value {
        "info" => Some(SEVERITY_INFO),
        "warn" => Some(SEVERITY_WARN),
        "error" => Some(SEVERITY_ERROR),
        _ => None,
    }
}

fn min_rank(state: &AdminState) -> i64 {
    state
        .repo
        .get_setting("alert_min_severity")
        .ok()
        .flatten()
        .and_then(|v| severity_rank(&v))
        .unwrap_or(SEVERITY_WARN)
}

async fn deliver(state: &AdminState, payload: &Value) -> AdminResult<()> {
    let url = state
        .repo
        .get_setting("alert_webhook_url")
        .ok()
        .flatten()
        .unwrap_or_default();
    if url.is_empty() {
        return Ok(());
    }
    // Resolve again right before the request so a rebinding DNS record cannot slip past the
    // save-time check.
    assert_public_provider_url_resolved(&url, state.config.provider_allow_private_hosts).await?;
    let body = serde_json::to_string(payload)
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
    let secret = state
        .repo
        .get_setting("alert_webhook_secret")
        .ok()
        .flatten()
        .unwrap_or_default();
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
    let mut request = client
        .post(&url)
        .header("content-type", "application/json")
        .header("user-agent", "opencode-router-alerts/1.0")
        .timeout(Duration::from_millis(5_000))
        .body(body.clone());
    if !secret.is_empty() {
        let mut mac =
            Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac accepts any key length");
        mac.update(body.as_bytes());
        let signature = hex::encode(mac.finalize().into_bytes());
        request = request.header("x-opencode-router-signature", format!("sha256={signature}"));
    }
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            tracing::warn!(error = %error, "alert webhook delivery failed");
            return Err(HttpError::new(
                502,
                "alert_delivery_failed",
                "Alert webhook delivery failed",
            ));
        }
    };
    let status = response.status();
    if !status.is_success() {
        tracing::warn!(
            status = status.as_u16(),
            "alert webhook returned a non-2xx status"
        );
        return Err(HttpError::new(
            502,
            "alert_delivery_failed",
            format!("Alert webhook returned HTTP {}", status.as_u16()),
        ));
    }
    Ok(())
}

fn enqueue(state: &AdminState, payload: Value) {
    {
        let mut alerts = state.alerts.lock().unwrap_or_else(|e| e.into_inner());
        if alerts.pending >= 100 {
            return;
        }
        alerts.pending += 1;
    }
    let state = state.clone();
    tokio::spawn(async move {
        if let Err(error) = deliver(&state, &payload).await {
            tracing::warn!(error = %error.message, "alert webhook delivery failed");
        }
        let mut alerts = state.alerts.lock().unwrap_or_else(|e| e.into_inner());
        alerts.pending = (alerts.pending - 1).max(0);
    });
}

fn should_send(state: &AdminState, key: &str, severity: &str) -> bool {
    let url = state
        .repo
        .get_setting("alert_webhook_url")
        .ok()
        .flatten()
        .unwrap_or_default();
    if url.is_empty() {
        return false;
    }
    let rank = severity_rank(severity).unwrap_or(SEVERITY_WARN);
    if rank < min_rank(state) {
        return false;
    }
    let now = now_ms();
    let mut alerts = state.alerts.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(last) = alerts.recent.get(key) {
        if now - *last < 60_000 {
            return false;
        }
    }
    if alerts.recent.len() > 256 {
        alerts.recent.retain(|_, at| now - *at < 60_000);
    }
    alerts.recent.insert(key.to_string(), now);
    true
}

pub fn notify_provider_event(state: &AdminState, event: &ProviderEvent) {
    let severity = if event.state == "ok" { "info" } else { "warn" };
    let key = format!("provider:{}:{}", event.provider_id, event.state);
    if !should_send(state, &key, severity) {
        return;
    }
    enqueue(
        state,
        json!({
            "type": "provider.state",
            "severity": severity,
            "ts": event.ts,
            "providerId": event.provider_id,
            "state": event.state,
            "status": event.status,
        }),
    );
}

pub fn notify_all_providers_failed(state: &AdminState, status: i64, message: &str) {
    let key = format!("all_providers_failed:{status}");
    if !should_send(state, &key, "error") {
        return;
    }
    let message: String = message.chars().take(200).collect();
    enqueue(
        state,
        json!({
            "type": "all_providers_failed",
            "severity": "error",
            "ts": now_ms(),
            "status": status,
            "message": message,
        }),
    );
}

pub async fn send_test_alert(state: &AdminState) -> AdminResult<()> {
    deliver(
        state,
        &json!({
            "type": "test",
            "severity": "info",
            "ts": now_ms(),
            "message": "OpenCode Router alert webhook test",
        }),
    )
    .await
}

fn event_enabled(state: &AdminState, key: &str, fallback: bool) -> bool {
    state.repo.get_bool(key).unwrap_or(fallback)
}

pub fn notify_key_quota_exhausted(
    state: &AdminState,
    key_id: &str,
    key_name: &str,
    period: &str,
    retry_after_seconds: i64,
) {
    if !event_enabled(state, "alert_event_quota", true) {
        return;
    }
    let key = format!("key.quota.exhausted:{key_id}:{period}");
    if !should_send(state, &key, "error") {
        return;
    }
    enqueue(
        state,
        json!({
            "type": "key.quota.exhausted",
            "severity": "error",
            "ts": now_ms(),
            "keyId": key_id,
            "keyName": key_name,
            "period": period,
            "retryAfterSeconds": retry_after_seconds,
        }),
    );
}

pub fn notify_key_rate_limited(
    state: &AdminState,
    key_id: &str,
    key_name: &str,
    retry_after_seconds: i64,
) {
    if !event_enabled(state, "alert_event_rate_limit", true) {
        return;
    }
    let key = format!("key.rate_limited:{key_id}");
    if !should_send(state, &key, "warn") {
        return;
    }
    enqueue(
        state,
        json!({
            "type": "key.rate_limited",
            "severity": "warn",
            "ts": now_ms(),
            "keyId": key_id,
            "keyName": key_name,
            "retryAfterSeconds": retry_after_seconds,
        }),
    );
}

pub fn notify_provider_rate_limited(
    state: &AdminState,
    provider_id: &str,
    provider_name: &str,
    status: i64,
) {
    if !event_enabled(state, "alert_event_rate_limit", true) {
        return;
    }
    let key = format!("provider.rate_limited:{provider_id}:{status}");
    if !should_send(state, &key, "warn") {
        return;
    }
    enqueue(
        state,
        json!({
            "type": "provider.rate_limited",
            "severity": "warn",
            "ts": now_ms(),
            "providerId": provider_id,
            "providerName": provider_name,
            "status": status,
        }),
    );
}

/** Tracks the rolling 5-minute error rate and alerts once it exceeds the configured percent. */
pub fn observe_request(state: &AdminState, log: &RequestLogRow) {
    let threshold = state
        .repo
        .get_int("alert_error_rate_threshold_percent", 0)
        .unwrap_or(0);
    if threshold <= 0 {
        return;
    }
    let now = now_ms();
    let (total, errors) = {
        let mut alerts = state.alerts.lock().unwrap_or_else(|e| e.into_inner());
        while alerts
            .request_window
            .front()
            .is_some_and(|(ts, _)| now - *ts > ERROR_RATE_WINDOW_MS)
        {
            alerts.request_window.pop_front();
        }
        alerts.request_window.push_back((now, !log.ok));
        while alerts.request_window.len() > ERROR_RATE_WINDOW_MAX_SAMPLES {
            alerts.request_window.pop_front();
        }
        let total = alerts.request_window.len() as i64;
        let errors = alerts
            .request_window
            .iter()
            .filter(|(_, failed)| *failed)
            .count() as i64;
        (total, errors)
    };
    if total == 0 || errors * 100 <= threshold * total {
        return;
    }
    if !should_send(state, "request.error_rate", "warn") {
        return;
    }
    enqueue(
        state,
        json!({
            "type": "request.error_rate",
            "severity": "warn",
            "ts": now,
            "windowMs": ERROR_RATE_WINDOW_MS,
            "sampleCount": total,
            "errorCount": errors,
            "errorRatePercent": (errors * 100 / total),
            "thresholdPercent": threshold,
        }),
    );
}

pub fn reset_alerts_for_tests(state: &AdminState) {
    let mut alerts = state.alerts.lock().unwrap_or_else(|e| e.into_inner());
    alerts.recent.clear();
    alerts.pending = 0;
    alerts.request_window.clear();
}
