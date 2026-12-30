use okr_core::types::now_ms;
use okr_db::Repo;
use serde_json::{json, Value};

pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

/// GET /health payload matching the TS contract.
pub fn health_payload(repo: &Repo, started_at: i64) -> Value {
    let now = now_ms();
    let providers = repo
        .list_providers()
        .map(|list| list.into_iter().filter(|p| p.enabled).count() as i64)
        .unwrap_or(0);
    let models = repo.count_enabled_models().unwrap_or(0);
    let api_keys = repo.has_active_api_key(now).unwrap_or(false);
    json!({
        "status": "ok",
        "name": "OpenCode Router",
        "version": APP_VERSION,
        "uptimeMs": (now - started_at).max(0),
        "startedAt": started_at,
        "providers": providers,
        "models": models,
        "apiKeys": api_keys
    })
}

/// GET /ready status + payload. Returns the HTTP status code and JSON body.
pub fn ready_payload(repo: &Repo, draining: bool) -> (u16, Value) {
    let mut reasons: Vec<&str> = Vec::new();
    if repo.ping().is_err() {
        reasons.push("database_unavailable");
    }
    if draining {
        reasons.push("draining");
    }
    let now = now_ms();
    let configured = match (
        repo.has_active_api_key(now),
        repo.count_enabled_models(),
        repo.list_providers(),
    ) {
        (Ok(active), Ok(models), Ok(providers)) => {
            active && models > 0 && providers.iter().any(|p| p.enabled)
        }
        _ => {
            reasons.push("configuration_unavailable");
            false
        }
    };
    if !configured && !reasons.contains(&"configuration_unavailable") {
        reasons.push("gateway_not_configured");
    }
    if reasons.is_empty() {
        (200, json!({ "ready": true }))
    } else {
        (503, json!({ "ready": false, "reasons": reasons }))
    }
}
