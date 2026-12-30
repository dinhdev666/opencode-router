//! Public data structures returned and accepted by [`crate::Repo`].

use okr_core::types::{
    ApiKeyRow, AuditRow, ModelCapabilities, ModelReasoning, ModelRow, ProviderRow, ProviderStatus,
    RequestLogRow, Surface,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotData {
    pub settings: BTreeMap<String, String>,
    pub providers: Vec<ProviderRow>,
    pub models: Vec<ModelRow>,
    pub api_keys: Vec<ApiKeyRow>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotCounts {
    pub settings: i64,
    pub providers: i64,
    pub models: i64,
    pub api_keys: i64,
}

#[derive(Debug, Clone, Default)]
pub struct NewProvider {
    pub id: Option<String>,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub enabled: Option<bool>,
    pub priority: Option<i64>,
    pub headers: Option<BTreeMap<String, String>>,
    pub model_aliases: Option<BTreeMap<String, String>>,
    pub max_concurrency: Option<i64>,
    pub weight: Option<i64>,
}

impl NewProvider {
    pub fn new(
        name: impl Into<String>,
        base_url: impl Into<String>,
        api_key: impl Into<String>,
    ) -> Self {
        Self {
            name: name.into(),
            base_url: base_url.into(),
            api_key: api_key.into(),
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ProviderPatch {
    pub name: Option<String>,
    pub base_url: Option<String>,
    pub api_key: Option<String>,
    pub enabled: Option<bool>,
    pub priority: Option<i64>,
    pub status: Option<ProviderStatus>,
    pub cooldown_until: Option<Option<i64>>,
    pub last_error: Option<Option<String>>,
    pub headers: Option<BTreeMap<String, String>>,
    pub model_aliases: Option<BTreeMap<String, String>>,
    pub max_concurrency: Option<i64>,
    pub weight: Option<i64>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DeleteProviderResult {
    pub deleted: bool,
    pub models_removed: i64,
}

#[derive(Debug, Clone)]
pub struct ModelUpsert {
    pub id: String,
    pub name: Option<String>,
    pub provider_id: Option<Option<String>>,
    pub context_length: Option<Option<i64>>,
    pub max_output_tokens: Option<Option<i64>>,
    pub capabilities: Option<ModelCapabilities>,
    pub reasoning: Option<ModelReasoning>,
    pub enabled: Option<bool>,
    pub source: Option<okr_core::types::ModelSource>,
}

impl ModelUpsert {
    pub fn new(id: impl Into<String>) -> Self {
        Self {
            id: id.into(),
            name: None,
            provider_id: None,
            context_length: None,
            max_output_tokens: None,
            capabilities: None,
            reasoning: None,
            enabled: None,
            source: None,
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ModelPatch {
    pub name: Option<String>,
    pub enabled: Option<bool>,
    pub context_length: Option<Option<i64>>,
    pub max_output_tokens: Option<Option<i64>>,
    pub capabilities: Option<ModelCapabilities>,
    pub reasoning: Option<ModelReasoning>,
}

#[derive(Debug, Clone)]
pub struct UpsertResult {
    pub row: ModelRow,
    pub created: bool,
}

#[derive(Debug, Clone)]
pub struct CreatedApiKey {
    pub row: ApiKeyRow,
    pub plaintext: String,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyUsage {
    pub requests: i64,
    pub tokens: i64,
}

#[derive(Debug, Clone, Default)]
pub struct ApiKeyPatch {
    pub name: Option<String>,
    pub enabled: Option<bool>,
    pub revoked: Option<bool>,
    pub rate_limit_rpm: Option<i64>,
    pub allowed_models: Option<Vec<String>>,
    pub expires_at: Option<Option<i64>>,
    pub daily_request_limit: Option<i64>,
    pub daily_token_limit: Option<i64>,
    pub monthly_token_limit: Option<i64>,
    pub allowed_cidrs: Option<Vec<String>>,
    pub allowed_surfaces: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default)]
pub struct LogQuery {
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    pub surface: Option<Surface>,
    pub model: Option<String>,
    pub provider_id: Option<String>,
    pub key_id: Option<String>,
    pub ok: Option<bool>,
    pub stream: Option<bool>,
    pub search: Option<String>,
    pub since: Option<i64>,
    pub until: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LogPage {
    pub rows: Vec<RequestLogRow>,
    pub total: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecentCounts {
    pub requests: i64,
    pub errors: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsTotals {
    pub requests: i64,
    pub ok: i64,
    pub errors: i64,
    pub success_rate: f64,
    pub streaming: i64,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub tokens_total: i64,
    pub reasoning_tokens: i64,
    pub cached_tokens: i64,
    pub avg_latency_ms: i64,
    pub p50_latency_ms: i64,
    pub p95_latency_ms: i64,
    pub avg_ttfb_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsSeriesPoint {
    pub t: i64,
    pub requests: i64,
    pub errors: i64,
    pub tokens: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsByModel {
    pub model: String,
    pub requests: i64,
    pub tokens: i64,
    pub errors: i64,
    pub avg_latency_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsByProvider {
    pub provider_id: String,
    pub provider_name: String,
    pub requests: i64,
    pub errors: i64,
    pub avg_latency_ms: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsBySurface {
    pub surface: String,
    pub requests: i64,
    pub errors: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsByKey {
    pub key_id: String,
    pub key_name: String,
    pub requests: i64,
    pub tokens: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsByStatus {
    pub status: i64,
    pub requests: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsRecentError {
    pub ts: i64,
    pub model: Option<String>,
    pub provider_name: Option<String>,
    pub status: i64,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsOverview {
    pub window_ms: i64,
    pub totals: StatsTotals,
    pub active_requests: i64,
    pub requests_last_60s: i64,
    pub errors_last_60s: i64,
    pub series: Vec<StatsSeriesPoint>,
    pub by_model: Vec<StatsByModel>,
    pub by_provider: Vec<StatsByProvider>,
    pub by_surface: Vec<StatsBySurface>,
    pub by_key: Vec<StatsByKey>,
    pub by_status: Vec<StatsByStatus>,
    pub recent_errors: Vec<StatsRecentError>,
}

#[derive(Debug, Clone)]
pub struct NewSession {
    pub id: String,
    pub ttl_ms: i64,
    pub client_ip: Option<String>,
    pub user_agent: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct AuditQuery {
    pub action: Option<String>,
    pub actor: Option<String>,
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AuditPage {
    pub rows: Vec<AuditRow>,
    pub total: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableCounts {
    pub providers: i64,
    pub models: i64,
    pub api_keys: i64,
    pub request_logs: i64,
    pub sessions: i64,
    pub audit_logs: i64,
}

impl TableCounts {
    pub fn as_map(&self) -> BTreeMap<String, i64> {
        let mut out = BTreeMap::new();
        out.insert("providers".to_string(), self.providers);
        out.insert("models".to_string(), self.models);
        out.insert("api_keys".to_string(), self.api_keys);
        out.insert("request_logs".to_string(), self.request_logs);
        out.insert("sessions".to_string(), self.sessions);
        out.insert("audit_logs".to_string(), self.audit_logs);
        out
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalCheckpoint {
    pub busy: i64,
    pub log: i64,
    pub checkpointed: i64,
}
