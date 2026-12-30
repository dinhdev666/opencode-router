//! Axum router assembly for /admin/api/* and /metrics (ported from src/admin/index.ts + server route).

use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::middleware;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde_json::json;

use crate::util::json_response;
use crate::{
    auth, diagnostics, keys, logs, metrics, models, providers, settings, stats, transfer,
    AdminState,
};

async fn diagnostics_handler(State(state): State<AdminState>) -> Response {
    let report = diagnostics::build_diagnostics_async(&state).await;
    match serde_json::to_value(report) {
        Ok(value) => json_response(value),
        Err(_) => crate::util::HttpError::new(500, "internal_error", "Internal server error")
            .into_response(),
    }
}

async fn admin_not_found() -> Response {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": { "message": "Not found", "code": "not_found" } })),
    )
        .into_response()
}

/** Router for the /admin/api scope (session guard + CSRF + per-route body caps). */
pub fn admin_router(state: AdminState) -> Router {
    let api: Router<AdminState> = Router::new()
        // Public routes
        .route("/login", post(auth::login))
        .route("/logout", post(auth::logout))
        .route("/session", get(auth::session_info))
        // Bootstrap / stats / SSE
        .route("/bootstrap", get(stats::bootstrap))
        .route("/stats", get(stats::stats))
        .route("/events", get(stats::events))
        .route("/activity", get(stats::activity))
        .route("/diagnostics", get(diagnostics_handler))
        // Providers
        .route(
            "/providers",
            get(providers::list_providers).post(providers::create_provider),
        )
        .route("/providers/test", post(providers::test_provider_draft))
        .route("/providers/test-model", post(providers::test_model_draft))
        .route(
            "/providers/{id}",
            patch(providers::update_provider).delete(providers::delete_provider),
        )
        .route("/providers/{id}/test", post(providers::test_provider_saved))
        .route(
            "/providers/{id}/test-model",
            post(providers::test_model_saved),
        )
        .route("/providers/{id}/sync-models", post(providers::sync_models))
        // Models
        .route(
            "/models",
            get(models::list_models).post(models::create_model),
        )
        .route("/models/bulk", post(models::bulk_models))
        .route("/models/sync", post(models::sync_models))
        .route(
            "/models/{*id}",
            patch(models::patch_model).delete(models::delete_model),
        )
        // API keys
        .route("/keys", get(keys::list_keys).post(keys::create_key))
        .route(
            "/keys/{id}",
            patch(keys::patch_key).delete(keys::delete_key),
        )
        .route("/keys/{id}/revoke", post(keys::revoke_key))
        .route("/keys/{id}/rotate", post(keys::rotate_key))
        // Logs
        .route(
            "/logs",
            get(logs::list_logs).delete(logs::clear_logs_handler),
        )
        .route("/logs/export", get(logs::export_logs))
        .route("/logs/prune", post(logs::prune_logs_handler))
        .route("/logs/{id}", get(logs::get_log))
        // Settings / sessions / secrets / alerts / audit
        .route(
            "/settings",
            get(settings::get_settings).patch(settings::patch_settings),
        )
        .route("/settings/password", post(settings::change_password))
        .route(
            "/settings/sessions",
            axum::routing::delete(settings::delete_other_sessions),
        )
        .route(
            "/settings/sessions/{id}",
            axum::routing::delete(settings::delete_session),
        )
        .route("/settings/rotate-secret", post(settings::rotate_secret))
        .route("/settings/export", post(transfer::export))
        .route("/settings/import", post(transfer::import))
        .route("/alerts/test", post(settings::test_alert))
        .route("/audit", get(settings::list_audit))
        .route("/audit/export", get(settings::export_audit))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            auth::admin_auth_middleware,
        ))
        .method_not_allowed_fallback(admin_not_found)
        .fallback(admin_not_found);

    Router::new()
        .nest("/admin/api", api)
        .with_state(state)
        .layer(DefaultBodyLimit::disable())
}

/** Router exposing GET /metrics; mount at the server root alongside /health. */
pub fn metrics_router(state: AdminState) -> Router {
    Router::new()
        .route("/metrics", get(metrics::metrics_handler))
        .with_state(state)
}
