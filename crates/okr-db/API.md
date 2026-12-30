# okr-db public API

SQLite schema, migrations and repositories ported from `src/db/{schema,index,repos}.ts`.
All methods return `Result<_, DbError>`. `Repo` is cheaply cloneable (`Clone`) and
`Send + Sync`; all access is serialized through one connection guarded by a reentrant
mutex. Transactions are synchronous and re-entrant: calling `transaction` inside a
transaction joins the outer transaction instead of opening a nested `BEGIN`.

```rust
use okr_db::{Repo, DbError, SCHEMA_VERSION, SCHEMA_SQL, LOG_FTS_SQL};
use okr_core::types::*; // okr-db also re-exports okr_core::types::*
```

## Open / handle

```rust
impl Repo {
    /// Runs `openDatabase(config)`: opens `config.db_path`, applies schema + PRAGMAs,
    /// FTS5 best-effort, column migrations, stamps `user_version` only when lower/absent,
    /// creates/loads `<data_dir>/.secret` with atomic exclusive link + chmod 0600.
    pub fn open(config: &okr_core::config::AppConfig) -> Result<Self, DbError>;

    /// Same as `open` with explicit paths (no `AppConfig` needed).
    pub fn open_paths(db_path: &std::path::Path, data_dir: &std::path::Path, secret: &str) -> Result<Self, DbError>;

    /// In-memory database (schema + migrations + FTS, no secret file, secret = "").
    pub fn open_in_memory() -> Result<Self, DbError>;
    /// In-memory database with FTS5 enabled or disabled (test seam for the LIKE fallback).
    pub fn open_in_memory_with_fts(enable_fts: bool) -> Result<Self, DbError>;

    /// Current signing secret (loaded from env/config or `<dataDir>/.secret`).
    pub fn secret(&self) -> String;
    /// Replace the in-memory signing secret (admin rotate-secret updates this after persisting).
    pub fn set_secret(&self, secret: impl Into<String>);

    /// True when the optional FTS5 index exists (search falls back to LIKE otherwise).
    pub fn log_fts(&self) -> bool;

    /// Direct connection access (diagnostics, PRAGMAs, backup). Re-entrant inside transactions.
    pub fn with_connection<T>(&self, f: impl FnOnce(&rusqlite::Connection) -> Result<T, DbError>) -> Result<T, DbError>;
    pub fn execute_batch(&self, sql: &str) -> Result<(), DbError>;
    pub fn query_i64(&self, sql: &str) -> Result<Option<i64>, DbError>;
    pub fn user_version(&self) -> Result<i64, DbError>;
    pub fn table_exists(&self, table: &str) -> Result<bool, DbError>;
    pub fn ping(&self) -> Result<(), DbError>;
    pub fn optimize(&self) -> Result<(), DbError>;
    /// `PRAGMA wal_checkpoint(TRUNCATE)` -> busy/log/checkpointed frame counts.
    pub fn wal_checkpoint_truncate(&self) -> Result<WalCheckpoint, DbError>;
}
```

`pub const SCHEMA_VERSION: i64 = 5;` `pub const SCHEMA_SQL: &str` `pub const LOG_FTS_SQL: &str`

## Errors

```rust
#[derive(Debug, thiserror::Error)]
pub enum DbError {
    #[error("sqlite error: {0}")] Sqlite(#[from] rusqlite::Error),
    #[error("io error: {0}")] Io(#[from] std::io::Error),
    #[error("json error: {0}")] Json(#[from] serde_json::Error),
}
```

## Transactions

```rust
impl Repo {
    /// BEGIN IMMEDIATE ... COMMIT; rollback on Err or panic. Nested calls join the outer tx.
    pub fn transaction<T>(&self, f: impl FnOnce(&Repo) -> Result<T, DbError>) -> Result<T, DbError>;
    /// BEGIN DEFERRED snapshot read; nested calls join the outer tx.
    pub fn read_transaction<T>(&self, f: impl FnOnce(&Repo) -> Result<T, DbError>) -> Result<T, DbError>;
}
```

## Settings / schema meta / snapshots

```rust
impl Repo {
    pub fn get_setting(&self, key: &str) -> Result<Option<String>, DbError>; // falls back to DEFAULT_SETTINGS
    pub fn get_bool(&self, key: &str) -> Result<bool, DbError>;               // value == "true"
    pub fn get_int(&self, key: &str, fallback: i64) -> Result<i64, DbError>;  // strict integer parse
    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), DbError>;
    pub fn all_settings(&self) -> Result<std::collections::BTreeMap<String, String>, DbError>;
    pub fn delete_unknown_settings(&self) -> Result<usize, DbError>; // known = okr_core::settings::known_setting_keys()
    pub fn delete_unknown_settings_with(&self, known: &std::collections::HashSet<String>) -> Result<usize, DbError>;

    pub fn get_schema_meta(&self, key: &str) -> Result<Option<String>, DbError>;
    pub fn set_schema_meta(&self, key: &str, value: &str) -> Result<(), DbError>;

    pub fn restore_snapshot(&self, data: &SnapshotData) -> Result<SnapshotCounts, DbError>;
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SnapshotData {
    pub settings: std::collections::BTreeMap<String, String>,
    pub providers: Vec<okr_core::types::ProviderRow>,
    pub models: Vec<okr_core::types::ModelRow>,
    pub api_keys: Vec<okr_core::types::ApiKeyRow>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotCounts { pub settings: i64, pub providers: i64, pub models: i64, pub api_keys: i64 }
```

## Providers

```rust
impl Repo {
    pub fn list_providers(&self) -> Result<Vec<ProviderRow>, DbError>;
    pub fn get_provider(&self, id: &str) -> Result<Option<ProviderRow>, DbError>;
    pub fn create_provider(&self, input: &NewProvider) -> Result<ProviderRow, DbError>;
    pub fn update_provider(&self, id: &str, patch: &ProviderPatch) -> Result<Option<ProviderRow>, DbError>;
    pub fn delete_provider(&self, id: &str) -> Result<bool, DbError>;
    pub fn delete_provider_with_models(&self, id: &str) -> Result<DeleteProviderResult, DbError>;
    pub fn record_provider_success(&self, id: &str, latency_ms: i64) -> Result<bool, DbError>;
    /// Clears cooldown only when stored deadline <= now; returns whether this call cleared it.
    pub fn clear_lapsed_provider_cooldown(&self, id: &str, now_ms: i64) -> Result<bool, DbError>;
    /// status: None = network failure. Monotonic cooldown (never lowers an active deadline).
    pub fn record_provider_failure(&self, id: &str, status: Option<i64>, error: &str, cooldown_ms: i64) -> Result<(), DbError>;
}

#[derive(Debug, Clone, Default)]
pub struct NewProvider {
    pub id: Option<String>, pub name: String, pub base_url: String, pub api_key: String,
    pub enabled: Option<bool>, pub priority: Option<i64>,
    pub headers: Option<std::collections::BTreeMap<String, String>>,
    pub model_aliases: Option<std::collections::BTreeMap<String, String>>,
    pub max_concurrency: Option<i64>, pub weight: Option<i64>,
}
impl NewProvider { pub fn new(name: impl Into<String>, base_url: impl Into<String>, api_key: impl Into<String>) -> Self; }

#[derive(Debug, Clone, Default)]
pub struct ProviderPatch {
    pub name: Option<String>, pub base_url: Option<String>, pub api_key: Option<String>,
    pub enabled: Option<bool>, pub priority: Option<i64>, pub status: Option<ProviderStatus>,
    pub cooldown_until: Option<Option<i64>>, pub last_error: Option<Option<String>>,
    pub headers: Option<std::collections::BTreeMap<String, String>>,
    pub model_aliases: Option<std::collections::BTreeMap<String, String>>,
    pub max_concurrency: Option<i64>, pub weight: Option<i64>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeleteProviderResult { pub deleted: bool, pub models_removed: i64 }
```

## Models

```rust
impl Repo {
    pub fn list_models(&self) -> Result<Vec<ModelRow>, DbError>;
    pub fn get_model(&self, id: &str) -> Result<Option<ModelRow>, DbError>;
    /// known: None = look up by id; Some(row) = use this row as existing (skips read, like TS `known`).
    pub fn upsert_model(&self, input: &ModelUpsert, known: Option<&ModelRow>) -> Result<UpsertResult, DbError>;
    pub fn update_model(&self, id: &str, patch: &ModelPatch) -> Result<Option<ModelRow>, DbError>;
    pub fn delete_model(&self, id: &str) -> Result<bool, DbError>;
    pub fn delete_all_models(&self) -> Result<i64, DbError>;
    pub fn delete_models_by_provider(&self, provider_id: &str) -> Result<i64, DbError>;
    pub fn enabled_model_ids(&self) -> Result<Vec<String>, DbError>;
    pub fn has_enabled_model(&self) -> Result<bool, DbError>;
    pub fn count_enabled_models(&self) -> Result<i64, DbError>;
    pub fn count_models(&self) -> Result<i64, DbError>;
    pub fn set_models_enabled(&self, ids: &[String], enabled: bool) -> Result<i64, DbError>;
    pub fn delete_models(&self, ids: &[String]) -> Result<i64, DbError>;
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
    pub source: Option<ModelSource>,
}
impl ModelUpsert { pub fn new(id: impl Into<String>) -> Self; /* all other fields None */ }

#[derive(Debug, Clone, Default)]
pub struct ModelPatch {
    pub name: Option<String>, pub enabled: Option<bool>,
    pub context_length: Option<Option<i64>>, pub max_output_tokens: Option<Option<i64>>,
    pub capabilities: Option<ModelCapabilities>, pub reasoning: Option<ModelReasoning>,
}
#[derive(Debug, Clone)]
pub struct UpsertResult { pub row: ModelRow, pub created: bool }
```

## API keys / usage

```rust
impl Repo {
    pub fn list_api_keys(&self) -> Result<Vec<ApiKeyRow>, DbError>;
    pub fn get_api_key(&self, id: &str) -> Result<Option<ApiKeyRow>, DbError>;
    pub fn find_api_key_by_plaintext(&self, plaintext: &str) -> Result<Option<ApiKeyRow>, DbError>;
    pub fn create_api_key(&self, name: &str, limits: &ApiKeyLimitsInput) -> Result<CreatedApiKey, DbError>;
    pub fn update_api_key(&self, id: &str, patch: &ApiKeyPatch) -> Result<Option<ApiKeyRow>, DbError>;
    pub fn rotate_api_key(&self, id: &str, plaintext: &str) -> Result<Option<ApiKeyRow>, DbError>;
    pub fn delete_api_key(&self, id: &str) -> Result<bool, DbError>;
    pub fn has_active_api_key(&self, now_ms: i64) -> Result<bool, DbError>;
    pub fn count_api_keys(&self) -> Result<i64, DbError>;
    pub fn count_active_api_keys(&self, now_ms: i64) -> Result<i64, DbError>;
    pub fn get_api_key_usage(&self, key_id: &str, period: &str) -> Result<ApiKeyUsage, DbError>;
    /// Best-effort (swallows write-lock errors like TS); last_used_at=now, request_count+1.
    pub fn touch_api_key(&self, id: &str) -> Result<(), DbError>;
}

#[derive(Debug, Clone)]
pub struct CreatedApiKey { pub row: ApiKeyRow, pub plaintext: String }
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiKeyUsage { pub requests: i64, pub tokens: i64 }
#[derive(Debug, Clone, Default)]
pub struct ApiKeyPatch {
    pub name: Option<String>, pub enabled: Option<bool>, pub revoked: Option<bool>,
    pub rate_limit_rpm: Option<i64>, pub allowed_models: Option<Vec<String>>,
    pub expires_at: Option<Option<i64>>, pub daily_request_limit: Option<i64>,
    pub daily_token_limit: Option<i64>, pub monthly_token_limit: Option<i64>,
}
```

`okr_core::types::ApiKeyLimitsInput` fields: `rate_limit_rpm: Option<i64>`,
`allowed_models: Option<Vec<String>>`, `expires_at: Option<Option<i64>>`,
`daily_request_limit`, `daily_token_limit`, `monthly_token_limit`.

## Logs / attempts / archive / stats

```rust
impl Repo {
    pub fn insert_log(&self, entry: &RequestLogRow) -> Result<(), DbError>;
    pub fn insert_attempt(&self, entry: &AttemptRow) -> Result<(), DbError>;
    pub fn list_attempts(&self, request_id: &str) -> Result<Vec<AttemptRow>, DbError>;
    pub fn list_logs(&self, query: &LogQuery) -> Result<LogPage, DbError>;
    pub fn get_log(&self, id: &str) -> Result<Option<RequestLogRow>, DbError>;
    pub fn delete_logs_before(&self, ts: i64) -> Result<i64, DbError>;
    pub fn archive_logs_before(&self, ts: i64) -> Result<i64, DbError>;
    pub fn delete_archived_before(&self, ts: i64) -> Result<i64, DbError>;
    pub fn trim_logs_to_max_rows(&self, max_rows: i64) -> Result<i64, DbError>;
    pub fn clear_logs(&self) -> Result<i64, DbError>;
    pub fn recent_counts(&self, window_ms: i64) -> Result<RecentCounts, DbError>;
    pub fn stats_overview(&self, window_ms: i64, bucket_ms: i64, active_requests: i64) -> Result<StatsOverview, DbError>;
}

#[derive(Debug, Clone, Default)]
pub struct LogQuery {
    pub limit: Option<i64>, pub offset: Option<i64>,
    pub surface: Option<Surface>, pub model: Option<String>,
    pub provider_id: Option<String>, pub key_id: Option<String>,
    pub ok: Option<bool>, pub stream: Option<bool>,
    pub search: Option<String>, pub since: Option<i64>, pub until: Option<i64>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LogPage { pub rows: Vec<RequestLogRow>, pub total: i64 }
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RecentCounts { pub requests: i64, pub errors: i64 }
```

`StatsOverview` and nested structs are `Serialize + Deserialize` with
`#[serde(rename_all = "camelCase")]` and camelCase-compatible fields:
`window_ms`, `totals` (`requests, ok, errors, success_rate: f64, streaming,
tokens_in, tokens_out, tokens_total, reasoning_tokens, cached_tokens, avg_latency_ms,
p50_latency_ms, p95_latency_ms, avg_ttfb_ms` where `avg_*` are i64 rounded),
`active_requests`, `requests_last_60s`, `errors_last_60s`,
`series: Vec<StatsSeriesPoint { t, requests, errors, tokens }>`,
`by_model: Vec<StatsByModel { model, requests, tokens, errors, avg_latency_ms }>`,
`by_provider: Vec<StatsByProvider { provider_id, provider_name, requests, errors, avg_latency_ms }>`,
`by_surface: Vec<StatsBySurface { surface, requests, errors }>`,
`by_key: Vec<StatsByKey { key_id, key_name, requests, tokens }>`,
`by_status: Vec<StatsByStatus { status, requests }>`,
`recent_errors: Vec<StatsRecentError { ts, model, provider_name, status, error_code, error_message }>`.

## Sessions

```rust
impl Repo {
    pub fn create_session(&self, input: &NewSession) -> Result<SessionRow, DbError>;
    pub fn get_session(&self, id: &str) -> Result<Option<SessionRow>, DbError>;
    pub fn touch_session(&self, id: &str) -> Result<(), DbError>;
    pub fn delete_session(&self, id: &str) -> Result<(), DbError>;
    pub fn delete_all_sessions(&self) -> Result<(), DbError>;
    pub fn delete_other_sessions(&self, keep_id: Option<&str>) -> Result<i64, DbError>;
    pub fn purge_expired_sessions(&self) -> Result<(), DbError>;
    pub fn list_sessions(&self) -> Result<Vec<SessionRow>, DbError>;
    pub fn count_active_sessions(&self, now_ms: i64) -> Result<i64, DbError>;
}
#[derive(Debug, Clone)]
pub struct NewSession { pub id: String, pub ttl_ms: i64, pub client_ip: Option<String>, pub user_agent: Option<String> }
```

## Audit / misc

```rust
impl Repo {
    pub fn delete_audit_before(&self, ts: i64) -> Result<i64, DbError>;
    pub fn audit(&self, actor: &str, action: &str, target: Option<&str>, detail: Option<&str>) -> Result<(), DbError>;
    pub fn list_audit(&self, limit: i64) -> Result<Vec<AuditRow>, DbError>; // clamped 1..=500
    pub fn list_audit_page(&self, query: &AuditQuery) -> Result<AuditPage, DbError>; // max_limit 500
    pub fn list_audit_page_max(&self, query: &AuditQuery, max_limit: i64) -> Result<AuditPage, DbError>;
    pub fn list_audit_by_action_prefix(&self, prefix: &str, limit: i64) -> Result<Vec<AuditRow>, DbError>;
    pub fn table_counts(&self) -> Result<TableCounts, DbError>;
}

#[derive(Debug, Clone, Default)]
pub struct AuditQuery {
    pub action: Option<String>, pub actor: Option<String>,
    pub since: Option<i64>, pub until: Option<i64>,
    pub limit: Option<i64>, pub offset: Option<i64>,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AuditPage { pub rows: Vec<AuditRow>, pub total: i64 }
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableCounts {
    pub providers: i64, pub models: i64, pub api_keys: i64,
    pub request_logs: i64, pub sessions: i64, pub audit_logs: i64,
}
impl TableCounts { pub fn as_map(&self) -> std::collections::BTreeMap<String, i64>; }

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalCheckpoint { pub busy: i64, pub log: i64, pub checkpointed: i64 }
```

Notes for consumers:
- `Repo::open` applies `SCHEMA_SQL` (PRAGMAs busy_timeout=5000, WAL, foreign_keys=ON), FTS5
  best-effort, column migrations, `user_version` stamping, and `.secret` handling.
- All `i64` timestamps are epoch milliseconds. `record_provider_success`,
  `record_provider_failure`, `touch_api_key`, `audit`, `insert_log`, `create_session`,
  `touch_session`, `set_setting`, `purge_expired_sessions` use `Date.now()` equivalent
  (`okr_core::types::now_ms()`). Helpers accepting `now_ms` allow deterministic tests.
