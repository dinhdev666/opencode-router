//! Opt-in outbound incident alerts (ported from src/admin/alerts.ts).
//! Payloads contain only sanitized metadata and are HMAC-SHA256 signed when a secret is set.

use hmac::{Hmac, Mac};
use okr_core::types::now_ms;
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::HashMap;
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
}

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
    assert_public_provider_url(&url, state.config.provider_allow_private_hosts)?;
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
    if let Err(error) = request.send().await {
        tracing::warn!(error = %error, "alert webhook delivery failed");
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
        let _ = deliver(&state, &payload).await;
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

pub fn reset_alerts_for_tests(state: &AdminState) {
    let mut alerts = state.alerts.lock().unwrap_or_else(|e| e.into_inner());
    alerts.recent.clear();
    alerts.pending = 0;
}
