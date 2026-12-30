pub mod bridges;
pub mod health;
pub mod healthcheck;
pub mod logging;
pub mod middleware;
pub mod request_metadata;
pub mod security;
pub mod state;
pub mod static_files;
pub mod trust_proxy;

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderValue, Method, StatusCode};
use axum::middleware as axum_middleware;
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use bridges::{AdminAlertsBridge, AdminEventBridge, AdminMetricsBridge, GatewayHooksBridge};
use okr_admin::{AdminState, EventBus};
use okr_core::config::{load_config, load_dot_env};
use okr_core::types::now_ms;
use okr_db::Repo;
use okr_gateway::router::gateway_router;
use okr_gateway::state::GatewayState;
use serde_json::json;
use state::ServerState;
use static_files::WebDist;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

async fn health_handler(State(state): State<ServerState>) -> Response {
    Json(health::health_payload(&state.admin.repo, state.started_at)).into_response()
}

async fn ready_handler(State(state): State<ServerState>) -> Response {
    let (status, payload) =
        health::ready_payload(&state.admin.repo, state.draining.load(Ordering::SeqCst));
    let mut response = Json(payload).into_response();
    *response.status_mut() =
        StatusCode::from_u16(status).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn redirect_found(location: &'static str) -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::FOUND;
    response
        .headers_mut()
        .insert(header::LOCATION, HeaderValue::from_static(location));
    response
}

fn spa_response(state: &ServerState) -> Response {
    let html = state.web.fallback_html();
    let mut response = Html(html).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn serve_asset(
    state: &ServerState,
    url_path: &str,
    file: &std::path::Path,
    accept_encoding: Option<&str>,
    if_none_match: Option<&str>,
    head_only: bool,
) -> Response {
    static_files::serve_file(
        &state.web,
        url_path,
        file,
        accept_encoding,
        if_none_match,
        head_only,
    )
    .await
}

fn asset_request_headers(req: &Request) -> (Option<String>, Option<String>, bool) {
    let accept_encoding = req
        .headers()
        .get(header::ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let if_none_match = req
        .headers()
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    (accept_encoding, if_none_match, req.method() == Method::HEAD)
}

pub(crate) fn asset_not_found() -> Response {
    let mut response =
        Json(json!({ "error": { "message": "Not found", "type": "not_found_error" } }))
            .into_response();
    *response.status_mut() = StatusCode::NOT_FOUND;
    response
}

fn admin_not_found() -> Response {
    let mut response =
        Json(json!({ "error": { "message": "Not found", "code": "not_found" } })).into_response();
    *response.status_mut() = StatusCode::NOT_FOUND;
    response
}

async fn root_redirect() -> Response {
    redirect_found("/dashboard")
}

async fn login_page(State(state): State<ServerState>) -> Response {
    spa_response(&state)
}

async fn dashboard_page(State(state): State<ServerState>, req: Request) -> Response {
    if okr_admin::resolve_session(&state.admin, req.headers()).is_none() {
        return redirect_found("/login");
    }
    spa_response(&state)
}

async fn asset_route(State(state): State<ServerState>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let trimmed = path.trim_start_matches('/');
    match state.web.resolve_static(trimmed).await {
        Some(file) => {
            let (accept_encoding, if_none_match, head_only) = asset_request_headers(&req);
            serve_asset(
                &state,
                &path,
                &file,
                accept_encoding.as_deref(),
                if_none_match.as_deref(),
                head_only,
            )
            .await
        }
        None => asset_not_found(),
    }
}

async fn root_fallback(State(state): State<ServerState>, req: Request) -> Response {
    let path = req.uri().path().to_string();
    if path == "/admin/api" || path.starts_with("/admin/api/") {
        return admin_not_found();
    }
    if path == "/login" {
        return spa_response(&state);
    }
    if path.starts_with("/assets/") {
        return asset_not_found();
    }
    if req.method() == Method::GET || req.method() == Method::HEAD {
        if let Some(file) = state.web.resolve_static(&path).await {
            let (accept_encoding, if_none_match, head_only) = asset_request_headers(&req);
            return serve_asset(
                &state,
                &path,
                &file,
                accept_encoding.as_deref(),
                if_none_match.as_deref(),
                head_only,
            )
            .await;
        }
    }
    if okr_admin::resolve_session(&state.admin, req.headers()).is_none() {
        return redirect_found("/login");
    }
    spa_response(&state)
}

pub fn build_app(state: ServerState) -> Router {
    let root = Router::new()
        .route("/", get(root_redirect))
        .route("/health", get(health_handler))
        .route("/ready", get(ready_handler))
        .route("/login", get(login_page))
        .route("/dashboard", get(dashboard_page))
        .route("/dashboard/{*rest}", get(dashboard_page))
        .route("/assets/{*rest}", get(asset_route))
        .fallback(root_fallback)
        .with_state(state.clone());

    let gateway = gateway_router(state.gateway.clone());
    let admin = okr_admin::admin_router(state.admin.clone());
    let metrics = okr_admin::metrics_router(state.admin.clone());

    root.merge(gateway)
        .merge(admin)
        .merge(metrics)
        .layer(axum_middleware::from_fn_with_state(
            state.clone(),
            request_metadata::request_metadata_middleware,
        ))
        .layer(axum_middleware::from_fn(
            middleware::security_headers_middleware,
        ))
        .layer(DefaultBodyLimit::disable())
}

pub fn build_state(config: okr_core::config::AppConfig, repo: Repo) -> ServerState {
    let started_at = now_ms();
    let active_requests = Arc::new(AtomicI64::new(0));
    let generation = Arc::new(AtomicU64::new(0));
    let bus = EventBus::new();
    let mut gateway = GatewayState::new(config.clone(), Arc::new(repo.clone()))
        .with_active_requests(active_requests.clone())
        .with_generation(generation.clone());
    let admin = AdminState::new(config.clone(), repo)
        .with_active_requests(active_requests.clone())
        .with_events(bus.clone())
        .with_started_at(started_at)
        .with_gateway_hooks(Arc::new(GatewayHooksBridge {
            gateway: gateway.clone(),
        }));
    gateway.events = Arc::new(AdminEventBridge { bus: bus.clone() });
    gateway.alerts = Arc::new(AdminAlertsBridge {
        admin: admin.clone(),
    });
    gateway.metrics = Arc::new(AdminMetricsBridge {
        admin: admin.clone(),
    });
    let web = Arc::new(WebDist::new(config.web_dist_dir.clone()));
    ServerState {
        config: Arc::new(config),
        admin,
        gateway,
        web,
        started_at,
        draining: Arc::new(AtomicBool::new(false)),
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut term = match signal(SignalKind::terminate()) {
            Ok(signal) => signal,
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

pub async fn run() -> Result<(), String> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
    let dot_env = load_dot_env(&cwd);
    if let Some(error) = &dot_env.error {
        eprintln!("Ignoring {}: {error}", dot_env.path.display());
    }
    let config = load_config()?;
    logging::init_logging(&config);
    let repo = Repo::open(&config).map_err(|e| format!("failed to open database: {e}"))?;
    let state = build_state(config.clone(), repo);
    let admin = state.admin.clone();

    okr_admin::seed_defaults(&admin)
        .map_err(|e| format!("failed to seed defaults: {}", e.message))?;
    if okr_admin::verify_dashboard_password(
        &admin,
        okr_core::settings::SHIPPED_DEFAULT_DASHBOARD_PASSWORD,
    ) {
        tracing::warn!(
            "The dashboard password is still the built-in default. Change it in Settings > Security, or set DASHBOARD_PASSWORD before the first boot."
        );
    }
    let scheduler = okr_admin::start_scheduler(&admin);

    let app = build_app(state.clone());
    let addr = format!("{}:{}", config.host, config.port);
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .map_err(|e| format!("failed to bind {addr}: {e}"))?;
    tracing::info!(
        port = config.port,
        web = %config.web_dist_dir,
        db = %config.db_path,
        "OpenCode Router ready on http://127.0.0.1:{}",
        config.port
    );

    let boot_removed = okr_admin::sweep_retention(&admin);
    if boot_removed > 0 {
        tracing::info!(removed = boot_removed, "pruned old request logs at boot");
    }
    let retention = okr_admin::start_retention_sweeper(
        admin.clone(),
        Some(Arc::new(|removed| {
            if removed > 0 {
                tracing::info!(removed, "pruned old request logs");
            }
        })),
    );

    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let mut server = Box::pin(async move {
        axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        })
        .await
    });

    tokio::select! {
        result = &mut server => {
            retention.stop();
            scheduler.stop();
            return result.map_err(|e| format!("server error: {e}"));
        }
        _ = shutdown_signal() => {
            state.draining.store(true, Ordering::SeqCst);
            retention.stop();
            scheduler.stop();
            tracing::info!(timeout_ms = 10000, "shutting down; draining in-flight requests");
            let _ = shutdown_tx.send(());
            match tokio::time::timeout(Duration::from_secs(10), &mut server).await {
                Ok(Ok(())) => tracing::info!("shutdown complete"),
                Ok(Err(error)) => tracing::error!(error = %error, "shutdown failed"),
                Err(_) => tracing::warn!(timeout_ms = 10000, "shutdown drain timed out; force-closing connections"),
            }
        }
    }
    drop(state);
    let _ = admin;
    Ok(())
}
