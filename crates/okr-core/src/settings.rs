use std::collections::{BTreeMap, HashSet};

pub const SHIPPED_DEFAULT_DASHBOARD_PASSWORD: &str = "123456";
pub const TRUST_PROXY_DEFAULT: bool = false;
pub const GATEWAY_CORS_MAX_ORIGINS: usize = 32;
pub const DEFAULT_LOG_RETENTION_DAYS: &str = "3";
pub const DEFAULT_AUTO_SYNC_MODELS: &str = "false";
pub const DEFAULT_MODEL_SYNC_INTERVAL_MS: &str = "10800000";
pub const SETTING_MODELS_SYNCED_AT: &str = "models_synced_at";
pub const SETTING_MODELS_SYNC_PROVIDER_ID: &str = "models_sync_provider_id";

pub const DEFAULT_SETTINGS_ENTRIES: &[(&str, &str)] = &[
    ("dashboard_password_hash", ""),
    ("rotation_strategy", "round-robin"),
    ("max_retries", "3"),
    ("provider_cooldown_ms", "60000"),
    ("request_timeout_ms", "600000"),
    ("request_total_timeout_ms", "900000"),
    ("auto_sync_models", "false"),
    ("model_sync_interval_ms", "10800000"),
    ("log_retention_days", "3"),
    ("log_max_rows", "0"),
    ("rollup_retention_days", "90"),
    ("audit_retention_days", "90"),
    ("model_allow_unknown", "false"),
    ("upstream_user_agent", "opencode-router/1.0"),
    ("stream_idle_timeout_ms", "120000"),
    ("upstream_response_max_bytes", "0"),
    ("alert_webhook_url", ""),
    ("alert_webhook_secret", ""),
    ("alert_min_severity", "warn"),
    ("alert_event_quota", "true"),
    ("alert_event_rate_limit", "true"),
    ("alert_error_rate_threshold_percent", "0"),
    ("response_cache_enabled", "false"),
    ("response_cache_ttl_ms", "60000"),
    ("response_cache_max_entries", "256"),
    ("auto_backup_enabled", "false"),
    ("backup_interval_ms", "86400000"),
    ("backup_keep", "14"),
];

pub const LEGACY_DEFAULTS: &[(&str, &str, &str)] = &[
    ("log_retention_days", "30", DEFAULT_LOG_RETENTION_DAYS),
    ("auto_sync_models", "true", DEFAULT_AUTO_SYNC_MODELS),
    (
        "model_sync_interval_ms",
        "300000",
        DEFAULT_MODEL_SYNC_INTERVAL_MS,
    ),
];

pub fn default_settings() -> BTreeMap<String, String> {
    DEFAULT_SETTINGS_ENTRIES
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

pub fn known_setting_keys() -> HashSet<String> {
    let mut keys: HashSet<String> = DEFAULT_SETTINGS_ENTRIES
        .iter()
        .map(|(k, _)| k.to_string())
        .collect();
    keys.insert(SETTING_MODELS_SYNCED_AT.to_string());
    keys.insert(SETTING_MODELS_SYNC_PROVIDER_ID.to_string());
    keys
}

pub fn legacy_migration_marker(key: &str) -> String {
    format!("migration.legacy_default.{key}")
}
