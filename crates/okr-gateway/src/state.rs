//! Shared gateway state, repository/event/alert seams and request metadata.

use crate::cache::ResponseCache;
use crate::limits::ProviderSlots;
use crate::rotation::RotationCursor;
use crate::throttle::{IpFailureThrottle, KeyRateLimiter};
use okr_core::config::AppConfig;
use okr_core::types::*;
use std::collections::{BTreeMap, HashMap};
use std::sync::atomic::{AtomicI64, AtomicU64};
use std::sync::{Arc, Mutex};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ApiKeyUsage {
    pub requests: i64,
    pub tokens: i64,
}

/// Synchronous repository operations the gateway hot path needs. Implemented for
/// `okr_db::Repo` in `db_impl.rs`; tests use `MemoryRepo`.
pub trait GatewayRepo: Send + Sync {
    fn all_settings(&self) -> Result<BTreeMap<String, String>, String>;
    fn list_providers(&self) -> Result<Vec<ProviderRow>, String>;
    fn get_provider(&self, id: &str) -> Result<Option<ProviderRow>, String>;
    fn record_provider_success(&self, id: &str, latency_ms: i64) -> Result<bool, String>;
    fn record_provider_failure(
        &self,
        id: &str,
        status: Option<i64>,
        error: &str,
        cooldown_ms: i64,
    ) -> Result<(), String>;
    fn list_models(&self) -> Result<Vec<ModelRow>, String>;
    fn get_model(&self, id: &str) -> Result<Option<ModelRow>, String>;
    fn has_enabled_model(&self) -> Result<bool, String>;
    fn find_api_key_by_plaintext(&self, plaintext: &str) -> Result<Option<ApiKeyRow>, String>;
    fn has_active_api_key(&self, now_ms: i64) -> Result<bool, String>;
    fn touch_api_key(&self, id: &str) -> Result<(), String>;
    fn get_api_key_usage(&self, key_id: &str, period: &str) -> Result<ApiKeyUsage, String>;
    fn insert_log(&self, entry: &RequestLogRow) -> Result<(), String>;
    fn insert_attempt(&self, entry: &AttemptRow) -> Result<(), String>;
}

#[derive(Debug, Clone)]
pub struct RequestStartEvent {
    pub id: String,
    pub ts: i64,
    pub surface: Surface,
    pub model: Option<String>,
    pub stream: bool,
    pub key_name: Option<String>,
}

#[derive(Debug, Clone)]
pub struct RequestEndEvent {
    pub log: RequestLogRow,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderEventState {
    Ok,
    Cooldown,
    Error,
}

impl ProviderEventState {
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderEventState::Ok => "ok",
            ProviderEventState::Cooldown => "cooldown",
            ProviderEventState::Error => "error",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ProviderEvent {
    pub provider_id: String,
    pub state: ProviderEventState,
    pub status: Option<i64>,
    pub message: Option<String>,
    pub ts: i64,
}

/// Event-bus seam implemented by `okr-admin` / `okr-server`.
pub trait GatewayEvents: Send + Sync {
    fn emit_request_start(&self, event: RequestStartEvent);
    fn emit_request_end(&self, event: RequestEndEvent);
    fn emit_provider(&self, event: ProviderEvent);
}

pub trait GatewayAlerts: Send + Sync {
    fn provider_event(&self, _event: &ProviderEvent) {}
    fn all_providers_failed(&self, _status: u16, _message: &str) {}
    fn key_quota_exhausted(
        &self,
        _key_id: &str,
        _key_name: &str,
        _period: &str,
        _retry_after_seconds: i64,
    ) {
    }
    fn key_rate_limited(&self, _key_id: &str, _key_name: &str, _retry_after_seconds: i64) {}
    fn provider_rate_limited(&self, _provider_id: &str, _provider_name: &str, _status: i64) {}
}

pub trait GatewayMetrics: Send + Sync {
    fn record_request(&self, _log: &RequestLogRow) {}
    fn record_cache_hit(&self) {}
}

#[derive(Default)]
pub struct NoopEvents;
impl GatewayEvents for NoopEvents {
    fn emit_request_start(&self, _: RequestStartEvent) {}
    fn emit_request_end(&self, _: RequestEndEvent) {}
    fn emit_provider(&self, _: ProviderEvent) {}
}
#[derive(Default)]
pub struct NoopAlerts;
impl GatewayAlerts for NoopAlerts {}
#[derive(Default)]
pub struct NoopMetrics;
impl GatewayMetrics for NoopMetrics {}

#[derive(Debug, Clone, Default)]
pub struct AffinityState {
    pub model_owner: Vec<(String, String, i64)>,
    pub sticky: Vec<(String, String, i64)>,
}

/// Client IP resolved by the server (TRUST_PROXY aware) and carried as a request extension.
#[derive(Debug, Clone)]
pub struct ClientIp(pub String);

#[derive(Clone)]
pub struct GatewayState {
    pub config: Arc<AppConfig>,
    pub repo: Arc<dyn GatewayRepo>,
    pub events: Arc<dyn GatewayEvents>,
    pub alerts: Arc<dyn GatewayAlerts>,
    pub metrics: Arc<dyn GatewayMetrics>,
    pub active_requests: Arc<AtomicI64>,
    pub generation: Arc<AtomicU64>,
    pub http: reqwest::Client,
    pub throttle: Arc<Mutex<IpFailureThrottle>>,
    pub key_limiter: Arc<Mutex<KeyRateLimiter>>,
    pub touch_cache: Arc<Mutex<HashMap<String, i64>>>,
    pub rotation: Arc<Mutex<RotationCursor>>,
    pub affinity: Arc<Mutex<AffinityState>>,
    pub response_cache: Arc<Mutex<ResponseCache>>,
    pub provider_slots: Arc<ProviderSlots>,
    pub started_at: i64,
}

impl GatewayState {
    pub fn new(config: AppConfig, repo: Arc<dyn GatewayRepo>) -> Self {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            config: Arc::new(config),
            repo,
            events: Arc::new(NoopEvents),
            alerts: Arc::new(NoopAlerts),
            metrics: Arc::new(NoopMetrics),
            active_requests: Arc::new(AtomicI64::new(0)),
            generation: Arc::new(AtomicU64::new(0)),
            http,
            throttle: Arc::new(Mutex::new(IpFailureThrottle::default())),
            key_limiter: Arc::new(Mutex::new(KeyRateLimiter::default())),
            touch_cache: Arc::new(Mutex::new(HashMap::new())),
            rotation: Arc::new(Mutex::new(RotationCursor::default())),
            affinity: Arc::new(Mutex::new(AffinityState::default())),
            response_cache: Arc::new(Mutex::new(ResponseCache::default())),
            provider_slots: Arc::new(ProviderSlots::default()),
            started_at: now_ms(),
        }
    }

    pub fn with_events(mut self, events: Arc<dyn GatewayEvents>) -> Self {
        self.events = events;
        self
    }
    pub fn with_alerts(mut self, alerts: Arc<dyn GatewayAlerts>) -> Self {
        self.alerts = alerts;
        self
    }
    pub fn with_metrics(mut self, metrics: Arc<dyn GatewayMetrics>) -> Self {
        self.metrics = metrics;
        self
    }
    pub fn with_active_requests(mut self, active: Arc<AtomicI64>) -> Self {
        self.active_requests = active;
        self
    }
    pub fn with_generation(mut self, generation: Arc<AtomicU64>) -> Self {
        self.generation = generation;
        self
    }
}

/// Per-request state produced before the body is read.
#[derive(Debug, Clone)]
pub struct GatewayRequestState {
    pub request_id: String,
    pub started_at: i64,
    pub key: Option<ApiKeyRow>,
    pub logged: bool,
    pub raw_body: Option<Arc<Vec<u8>>>,
    pub client_ip: Option<String>,
    pub user_agent: Option<String>,
}

impl GatewayRequestState {
    pub fn new(
        request_id: String,
        started_at: i64,
        client_ip: Option<String>,
        user_agent: Option<String>,
    ) -> Self {
        Self {
            request_id,
            started_at,
            key: None,
            logged: false,
            raw_body: None,
            client_ip,
            user_agent,
        }
    }
}
