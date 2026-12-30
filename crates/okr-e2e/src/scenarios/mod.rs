//! Scenario groups, run in order against one live harness.

use crate::harness::Harness;
use crate::report::Reporter;

pub mod admin_ops;
pub mod cors_metrics;
pub mod gateway;
pub mod health_auth;
pub mod logging;
pub mod providers_keys;
pub mod rotation;
pub mod security;

pub async fn run_all(h: &Harness, r: &mut Reporter) {
    health_auth::run(h, r).await;
    providers_keys::run(h, r).await;
    gateway::run(h, r).await;
    rotation::run(h, r).await;
    logging::run(h, r).await;
    admin_ops::run(h, r).await;
    security::run(h, r).await;
    cors_metrics::run(h, r).await;
}

/// `error.code` from a gateway/admin error body.
pub fn error_code(body: &serde_json::Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

/// `error.type` from a gateway/admin error body.
pub fn error_type(body: &serde_json::Value) -> &str {
    body["error"]["type"].as_str().unwrap_or("")
}

/// `error.message` from a gateway/admin error body.
pub fn error_message(body: &serde_json::Value) -> &str {
    body["error"]["message"].as_str().unwrap_or("")
}
