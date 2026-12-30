//! Admin API and operations: Axum router/handlers for /admin/api/*, /metrics helper,
//! scheduler, retention, seeding, SSE event bus and snapshot export/import.
//! Ported from src/admin/*.ts and src/core/{seed,retention,events}.ts.

pub mod alerts;
pub mod auth;
pub mod config_gen;
pub mod diagnostics;
pub mod events;
pub mod keys;
pub mod logs;
pub mod metrics;
pub mod models;
pub mod providers;
pub mod retention;
pub mod router;
pub mod scheduler;
pub mod seed;
pub mod session;
pub mod settings;
pub mod stats;
pub mod sync;
pub mod transfer;
pub mod util;

pub use alerts::{
    notify_all_providers_failed, notify_key_quota_exhausted, notify_key_rate_limited,
    notify_provider_event, notify_provider_rate_limited, observe_request, reset_alerts_for_tests,
    send_test_alert,
};
pub use auth::{
    check_login_rate_limit, finish_login_attempt, record_login_failure, reserve_login_attempt,
    reset_login_attempts, LOGIN_GLOBAL_MAX_ATTEMPTS, LOGIN_MAX_ATTEMPTS,
};
pub use config_gen::{bump_config_generation, current_config_generation};
pub use diagnostics::{build_diagnostics, build_diagnostics_async, DiagnosticsReport};
pub use events::{EventBus, ProviderEvent, RequestEndEvent, RequestStartEvent, Subscription};
pub use metrics::{
    record_cache_hit_metric, record_request_metrics, render_prometheus_metrics,
    reset_runtime_metrics, METRICS_CONTENT_TYPE, METRICS_WINDOW_MS,
};
pub use retention::{
    checkpoint_wal, ms_until_next_local_midnight, start_retention_sweeper, sweep_retention,
    RetentionSweeper, WalCheckpointOutcome, WalCheckpointResult,
};
pub use router::{admin_router, metrics_router};
pub use scheduler::{
    get_scheduler_status, reset_scheduler_status, start_scheduler, SchedulerHandle, SchedulerStatus,
};
pub use seed::{
    migrate_legacy_defaults, prune_logs, seed_defaults, set_dashboard_password,
    verify_dashboard_password, verify_dashboard_password_async,
};
pub use session::{
    build_session_cookie, clear_session_cookie_header, create_session, is_secure_request,
    parse_session_cookie, resolve_session, resolve_session_headers, resolve_session_with_cookie,
    session_cookie_from_headers, set_session_cookie_header, sign_session, SESSION_COOKIE,
};
pub use stats::{
    acquire_event_stream, active_event_stream_count, clear_heartbeat_memo, clear_stats_cache,
    event_stream_authorized, format_sse_frame, format_sse_json, release_event_stream,
    reset_event_streams, stats_heartbeat, EVENTS_HEARTBEAT_MS, MAX_EVENTS_STREAMS,
};
pub use sync::{
    probe_and_record, probe_max_bytes, probe_provider, record_probe_success,
    run_provider_sync_route, sync_all_enabled_providers, ProviderProbe, ProviderSyncOutcome,
    SyncAllResult, SyncResult,
};
pub use transfer::{
    build_snapshot, decrypt_snapshot_envelope, encrypt_snapshot_json, parse_snapshot,
    reset_transfer_attempts, transfer_attempt_count, TRANSFER_MAX_ATTEMPTS, TRANSFER_WINDOW_MS,
};
pub use util::{AdminResult, DbExt, HttpError, RequestInfo};

use okr_core::config::AppConfig;
use okr_db::Repo;
use std::collections::HashMap;
use std::sync::atomic::{AtomicI64, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

/** Gateway-side process state that must be reset when configuration is replaced. */
pub trait GatewayHooks: Send + Sync {
    fn reset_rotation_cursor(&self) {}
    fn reset_key_rate_limiter(&self) {}
    fn reset_auth_failure_throttle(&self) {}
    fn reset_api_key_touch_throttle(&self) {}
    fn reset_model_affinity(&self) {}
    /** Called when a gateway key is deleted (forget any in-memory rate limiter bucket). */
    fn forget_key(&self, _key_id: &str) {}
}

#[derive(Default)]
pub struct NoopGatewayHooks;

impl GatewayHooks for NoopGatewayHooks {}

pub struct AdminStateInner {
    pub config: AppConfig,
    pub repo: Repo,
    pub events: EventBus,
    pub started_at: i64,
    pub active_requests: Arc<AtomicI64>,
    pub gateway_hooks: Arc<dyn GatewayHooks>,
    pub login: Mutex<auth::LoginState>,
    pub session_touch: Mutex<HashMap<String, i64>>,
    pub transfer: Mutex<transfer::TransferLimiter>,
    pub stats_cache: Mutex<HashMap<String, stats::StatsCacheEntry>>,
    pub heartbeat_memo: Mutex<Option<stats::HeartbeatMemo>>,
    pub open_streams: AtomicUsize,
    pub metrics_cache: Mutex<Option<metrics::MetricsCacheEntry>>,
    pub runtime_metrics: Mutex<metrics::RuntimeMetrics>,
    pub scheduler: Mutex<scheduler::SchedulerRuntime>,
    pub alerts: Mutex<alerts::AlertState>,
    pub stream_generation: AtomicU64,
}

/** Cheaply cloneable admin context shared by every route and background task. */
#[derive(Clone)]
pub struct AdminState {
    inner: Arc<AdminStateInner>,
}

impl std::ops::Deref for AdminState {
    type Target = AdminStateInner;
    fn deref(&self) -> &Self::Target {
        &self.inner
    }
}

impl AdminState {
    pub fn new(config: AppConfig, repo: Repo) -> Self {
        Self {
            inner: Arc::new(AdminStateInner {
                config,
                repo,
                events: EventBus::new(),
                started_at: okr_core::types::now_ms(),
                active_requests: Arc::new(AtomicI64::new(0)),
                gateway_hooks: Arc::new(NoopGatewayHooks),
                login: Mutex::new(auth::LoginState::default()),
                session_touch: Mutex::new(HashMap::new()),
                transfer: Mutex::new(transfer::TransferLimiter::default()),
                stats_cache: Mutex::new(HashMap::new()),
                heartbeat_memo: Mutex::new(None),
                open_streams: AtomicUsize::new(0),
                metrics_cache: Mutex::new(None),
                runtime_metrics: Mutex::new(metrics::RuntimeMetrics::default()),
                scheduler: Mutex::new(scheduler::SchedulerRuntime::default()),
                alerts: Mutex::new(alerts::AlertState::default()),
                stream_generation: AtomicU64::new(0),
            }),
        }
    }

    pub fn with_active_requests(self, counter: Arc<AtomicI64>) -> Self {
        // Replace the inner state with a fresh Arc holding the shared counter.
        let old = self.inner;
        let config = old.config.clone();
        let repo = old.repo.clone();
        let events = old.events.clone();
        let started_at = old.started_at;
        let gateway_hooks = old.gateway_hooks.clone();
        let login = Mutex::new(auth::LoginState::default());
        let session_touch = Mutex::new(HashMap::new());
        let transfer = Mutex::new(transfer::TransferLimiter::default());
        let stats_cache = Mutex::new(HashMap::new());
        let heartbeat_memo = Mutex::new(None);
        let metrics_cache = Mutex::new(None);
        let runtime_metrics = Mutex::new(metrics::RuntimeMetrics::default());
        let scheduler = Mutex::new(scheduler::SchedulerRuntime::default());
        let alerts = Mutex::new(alerts::AlertState::default());
        Self {
            inner: Arc::new(AdminStateInner {
                config,
                repo,
                events,
                started_at,
                active_requests: counter,
                gateway_hooks,
                login,
                session_touch,
                transfer,
                stats_cache,
                heartbeat_memo,
                open_streams: AtomicUsize::new(0),
                metrics_cache,
                runtime_metrics,
                scheduler,
                alerts,
                stream_generation: AtomicU64::new(0),
            }),
        }
    }

    pub fn with_gateway_hooks(mut self, hooks: Arc<dyn GatewayHooks>) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.gateway_hooks = hooks;
        }
        self
    }

    pub fn with_events(mut self, events: EventBus) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.events = events;
        }
        self
    }

    pub fn with_started_at(mut self, started_at: i64) -> Self {
        if let Some(inner) = Arc::get_mut(&mut self.inner) {
            inner.started_at = started_at;
        }
        self
    }

    pub fn events(&self) -> EventBus {
        self.events.clone()
    }

    pub fn config(&self) -> &AppConfig {
        &self.config
    }

    pub fn repo(&self) -> &Repo {
        &self.repo
    }

    pub fn active_requests(&self) -> i64 {
        self.active_requests.load(Ordering::SeqCst)
    }

    pub fn inc_active_requests(&self) {
        self.active_requests.fetch_add(1, Ordering::SeqCst);
    }

    pub fn dec_active_requests(&self) {
        loop {
            let current = self.active_requests.load(Ordering::SeqCst);
            let next = (current - 1).max(0);
            if self
                .active_requests
                .compare_exchange(current, next, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                break;
            }
        }
    }

    pub fn reset_gateway_state_after_import(&self) {
        self.gateway_hooks.reset_rotation_cursor();
        self.gateway_hooks.reset_key_rate_limiter();
        self.gateway_hooks.reset_auth_failure_throttle();
        self.gateway_hooks.reset_api_key_touch_throttle();
        self.gateway_hooks.reset_model_affinity();
    }
}
