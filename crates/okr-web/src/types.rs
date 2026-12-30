//! Mirrors the admin API contract (docs/SPEC.md §3). Unknown fields are ignored so
//! additive backend fields never break the dashboard.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub const STATUS_WINDOWS: [&str; 5] = ["1h", "6h", "24h", "7d", "30d"];
pub const SURFACES: [&str; 4] = ["chat", "responses", "messages", "embeddings"];
pub const EFFORT_LEVELS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
pub const IO_MODALITIES: [&str; 5] = ["text", "image", "audio", "video", "pdf"];
pub const DEFAULT_MODEL_CAPABILITIES: ModelCapabilities = ModelCapabilities {
    tools: true,
    input: Vec::new(),
    output: Vec::new(),
    temperature: true,
};
pub const DEFAULT_MODEL_REASONING: ModelReasoning = ModelReasoning {
    supported: false,
    efforts: Vec::new(),
    default_effort: None,
};

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key_masked: String,
    pub has_api_key: bool,
    pub enabled: bool,
    pub priority: i64,
    pub status: String,
    pub cooldown_until: Option<f64>,
    pub last_error: Option<String>,
    pub last_checked_at: Option<f64>,
    pub last_latency_ms: Option<f64>,
    pub success_count: u64,
    pub failure_count: u64,
    pub created_at: f64,
    pub updated_at: f64,
    pub header_names: Vec<String>,
    pub model_aliases: HashMap<String, String>,
    pub max_concurrency: u32,
    pub weight: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelCapabilities {
    pub tools: bool,
    pub input: Vec<String>,
    pub output: Vec<String>,
    pub temperature: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelReasoning {
    pub supported: bool,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelRow {
    pub id: String,
    pub name: String,
    pub provider_id: Option<String>,
    pub context_length: Option<f64>,
    pub max_output_tokens: Option<f64>,
    pub capabilities: ModelCapabilities,
    pub reasoning: ModelReasoning,
    pub enabled: bool,
    pub source: String,
    pub created_at: f64,
    pub updated_at: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ApiKeyUsageDay {
    pub requests: u64,
    pub tokens: u64,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ApiKeyUsageMonth {
    pub tokens: u64,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ApiKeyUsage {
    pub day: ApiKeyUsageDay,
    pub month: ApiKeyUsageMonth,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ApiKey {
    pub id: String,
    pub name: String,
    pub prefix: String,
    pub suffix: String,
    pub enabled: bool,
    pub request_count: u64,
    pub last_used_at: Option<f64>,
    pub created_at: f64,
    pub revoked_at: Option<f64>,
    pub rate_limit_rpm: u64,
    pub allowed_models: Vec<String>,
    pub allowed_cidrs: Vec<String>,
    pub allowed_surfaces: Vec<String>,
    pub expires_at: Option<f64>,
    pub daily_request_limit: u64,
    pub daily_token_limit: u64,
    pub monthly_token_limit: u64,
    pub usage: Option<ApiKeyUsage>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RequestLog {
    pub id: String,
    pub ts: f64,
    pub key_id: Option<String>,
    pub key_name: Option<String>,
    pub provider_id: Option<String>,
    pub provider_name: Option<String>,
    pub model: Option<String>,
    pub surface: String,
    pub stream: bool,
    pub status: i64,
    pub ok: bool,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub latency_ms: Option<f64>,
    pub ttfb_ms: Option<f64>,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub reasoning_tokens: u64,
    pub cached_tokens: u64,
    pub attempts: u64,
    pub client_ip: Option<String>,
    pub user_agent: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Attempt {
    pub id: String,
    pub request_id: String,
    pub ts: f64,
    pub provider_id: String,
    pub provider_name: Option<String>,
    pub attempt: u32,
    pub status: Option<i64>,
    pub ok: bool,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub latency_ms: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionInfo {
    pub id: String,
    pub created_at: f64,
    pub expires_at: f64,
    pub last_seen_at: f64,
    pub client_ip: Option<String>,
    pub user_agent: Option<String>,
    pub current: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AuditItem {
    pub id: String,
    pub ts: f64,
    pub actor: String,
    pub action: String,
    pub target: Option<String>,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AuditListResponse {
    pub items: Vec<AuditItem>,
    pub total: u64,
    pub limit: u32,
    pub offset: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StatsSeriesPoint {
    pub t: f64,
    pub requests: u64,
    pub errors: u64,
    pub tokens: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StatsTotals {
    pub requests: u64,
    pub ok: u64,
    pub errors: u64,
    pub success_rate: f64,
    pub streaming: u64,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub tokens_total: u64,
    pub reasoning_tokens: u64,
    pub cached_tokens: u64,
    pub avg_latency_ms: f64,
    pub p50_latency_ms: f64,
    pub p95_latency_ms: f64,
    pub avg_ttfb_ms: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderHealth {
    pub id: String,
    pub name: String,
    pub status: String,
    pub enabled: bool,
    pub cooldown_until: Option<f64>,
    pub last_latency_ms: Option<f64>,
    pub success_count: u64,
    pub failure_count: u64,
    pub last_error: Option<String>,
    pub last_checked_at: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StatsHealth {
    pub status: String,
    pub active_requests: u32,
    pub providers: Vec<ProviderHealth>,
    pub models_enabled: u32,
    pub keys_active: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ModelStat {
    pub model: String,
    pub requests: u64,
    pub tokens: u64,
    pub errors: u64,
    pub avg_latency_ms: f64,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderStat {
    pub provider_id: String,
    pub provider_name: String,
    pub requests: u64,
    pub errors: u64,
    pub avg_latency_ms: f64,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SurfaceStat {
    pub surface: String,
    pub requests: u64,
    pub errors: u64,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct KeyStat {
    pub key_id: String,
    pub key_name: String,
    pub requests: u64,
    pub tokens: u64,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StatusStat {
    pub status: i64,
    pub requests: u64,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RecentError {
    pub ts: f64,
    pub model: Option<String>,
    pub provider_name: Option<String>,
    pub status: i64,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct StatsResponse {
    pub window: String,
    pub window_ms: f64,
    pub active_requests: u32,
    pub requests_last60s: u64,
    pub errors_last60s: u64,
    pub totals: StatsTotals,
    pub series: Vec<StatsSeriesPoint>,
    pub by_model: Vec<ModelStat>,
    pub by_provider: Vec<ProviderStat>,
    pub by_surface: Vec<SurfaceStat>,
    pub by_key: Vec<KeyStat>,
    pub by_status: Vec<StatusStat>,
    pub recent_errors: Vec<RecentError>,
    pub health: StatsHealth,
}

pub type SettingsValues = HashMap<String, String>;

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Bootstrap {
    pub version: String,
    pub uptime_ms: f64,
    pub started_at: f64,
    pub gateway_ready: bool,
    pub has_providers: bool,
    pub has_api_keys: bool,
    pub has_models: bool,
    pub provider_count: u64,
    pub model_count: u64,
    pub key_count: u64,
    pub synced_at: Option<f64>,
    pub sync_provider_id: Option<String>,
    pub active_requests: u32,
    pub settings: HashMap<String, serde_json::Value>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsResponse {
    pub settings: HashMap<String, serde_json::Value>,
    pub sessions: Vec<SessionInfo>,
    pub db_path: String,
    pub data_dir: String,
    pub version: String,
    pub uptime_ms: f64,
    pub started_at: Option<f64>,
    pub synced_at: Option<f64>,
    pub sync_provider_id: Option<String>,
    pub counts: HashMap<String, u64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsPatchResponse {
    pub settings: HashMap<String, serde_json::Value>,
    pub changed: Vec<String>,
    pub ignored: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ImportCounts {
    pub settings: u64,
    pub providers: u64,
    pub models: u64,
    pub api_keys: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SettingsImportResult {
    pub ok: bool,
    pub imported: ImportCounts,
    pub sessions_revoked: u64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ActivityItem {
    pub id: String,
    pub r#type: String,
    pub ts: f64,
    pub title: String,
    pub status: Option<i64>,
    pub ok: bool,
    pub model: Option<String>,
    pub provider_name: Option<String>,
    pub key_name: Option<String>,
    pub latency_ms: Option<f64>,
    pub total_tokens: u64,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub stream: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LogListResponse {
    pub logs: Vec<RequestLog>,
    pub total: u64,
    pub limit: u32,
    pub offset: u32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LogDetailResponse {
    pub log: RequestLog,
    pub attempts: Vec<Attempt>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncProviderOutcome {
    pub provider_id: String,
    pub provider_name: String,
    pub ok: bool,
    pub warning: Option<String>,
    pub error: Option<String>,
    pub added: u64,
    pub updated: u64,
    pub removed: u64,
    pub total: u64,
    pub latency_ms: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncResult {
    pub added: u64,
    pub updated: u64,
    pub removed: u64,
    pub total: u64,
    pub provider_id: Option<String>,
    pub synced_at: Option<f64>,
    pub latency_ms: Option<f64>,
    pub warning: Option<String>,
    pub providers: Option<Vec<SyncProviderOutcome>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DiagnosticCheck {
    pub id: String,
    pub status: String,
    pub detail: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DiagnosticsScheduler {
    pub running: bool,
    pub last_sync_at: Option<f64>,
    pub last_sync_error: Option<String>,
    pub next_sync_in_ms: Option<f64>,
    pub last_recovery_at: Option<f64>,
    pub last_backup_at: Option<f64>,
    pub last_backup_error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DiagnosticsStorage {
    pub db_path: String,
    pub wal_size_bytes: Option<f64>,
    pub db_size_bytes: Option<f64>,
    pub busy_timeout_ms: Option<f64>,
    pub log_rows: Option<f64>,
    pub attempt_rows: Option<f64>,
    pub session_rows: Option<f64>,
    pub oldest_log_ts: Option<f64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DiagnosticsResponse {
    pub scheduler: DiagnosticsScheduler,
    pub storage: DiagnosticsStorage,
    pub checks: Vec<DiagnosticCheck>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TestResult {
    pub ok: bool,
    pub status: Option<i64>,
    pub latency_ms: Option<f64>,
    pub models: u32,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LoginResponse {
    pub ok: bool,
    pub expires_at: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RotateSecretResponse {
    pub ok: bool,
    pub secret: String,
    pub sessions_revoked: serde_json::Value,
    pub notes: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct SessionResponse {
    pub authenticated: bool,
    pub expires_at: Option<f64>,
    pub version: String,
    pub uptime_ms: f64,
    pub started_at: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct LiveStats {
    pub active_requests: u32,
    pub requests_last60s: u64,
    pub errors_last60s: u64,
    pub at: f64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RequestStartEvent {
    pub id: String,
    pub ts: f64,
    pub surface: String,
    pub model: Option<String>,
    pub stream: bool,
    pub key_name: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct RequestEndEvent {
    pub log: Option<RequestLog>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProviderUpdateEvent {
    pub provider_id: String,
    pub state: String,
    pub status: Option<i64>,
    pub message: Option<String>,
    pub ts: f64,
}
