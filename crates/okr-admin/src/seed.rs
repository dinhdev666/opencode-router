//! First-run seeding, legacy default migrations, password helpers and retention pruning
//! (ported from src/core/seed.ts).

use okr_core::crypto::{hash_password, safe_equal, verify_password};
use okr_core::settings::{
    default_settings, legacy_migration_marker, LEGACY_DEFAULTS, SETTING_MODELS_SYNCED_AT,
};
use okr_core::types::now_ms;
use okr_db::SCHEMA_VERSION;

use crate::util::{AdminResult, DbExt};
use crate::AdminState;

pub const DEFAULT_LOG_RETENTION_DAYS: &str = "3";
pub const DEFAULT_AUTO_SYNC_MODELS: &str = "false";
pub const DEFAULT_MODEL_SYNC_INTERVAL_MS: &str = "10800000";

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

fn schema_is_newer(state: &AdminState) -> bool {
    match state.repo.user_version() {
        Ok(version) => version > SCHEMA_VERSION,
        Err(_) => false,
    }
}

/** Applies every legacy-default migration once, guarded by a schema_meta marker. */
pub fn migrate_legacy_defaults(state: &AdminState) -> AdminResult<Vec<String>> {
    let mut migrated = Vec::new();
    for entry in LEGACY_DEFAULTS {
        let marker = legacy_migration_marker(entry.0);
        if state.repo.get_schema_meta(&marker).or500()?.is_some() {
            continue;
        }
        let matches_legacy = state.repo.get_setting(entry.0).or500()?.as_deref() == Some(entry.1);
        state
            .repo
            .transaction(|repo| {
                if matches_legacy {
                    repo.set_setting(entry.0, entry.2)?;
                    repo.audit(
                        "system",
                        "settings.default.migrated",
                        Some(entry.0),
                        Some(&format!("{} -> {}", entry.1, entry.2)),
                    )?;
                }
                repo.set_schema_meta(&marker, "1")?;
                Ok(())
            })
            .or500()?;
        if matches_legacy {
            migrated.push(entry.0.to_string());
        }
    }
    Ok(migrated)
}

/** Seeds first-run defaults: dashboard password hash, settings and hygiene tasks. */
pub fn seed_defaults(state: &AdminState) -> AdminResult<()> {
    let repo = &state.repo;
    // B-06: settings written by a newer build are not leftovers. On a newer schema this
    // binary must not delete rows, rewrite legacy defaults or seed new state.
    if schema_is_newer(state) {
        return Ok(());
    }
    let unknown_settings = repo.delete_unknown_settings().or500()?;
    if unknown_settings > 0 {
        let _ = repo.audit(
            "system",
            "settings.unknown.removed",
            None,
            Some(&format!("removed={unknown_settings}")),
        );
    }
    let existing_hash = repo
        .get_setting("dashboard_password_hash")
        .or500()?
        .unwrap_or_default();
    if existing_hash.is_empty() {
        let password = state.config.default_dashboard_password.clone();
        repo.set_setting("dashboard_password_hash", &hash_password(&password))
            .or500()?;
        let _ = repo.audit(
            "system",
            "settings.password.initialized",
            None,
            Some("Default dashboard password hashed at first boot"),
        );
    }
    let seeded: &[(&str, &str)] = &[
        ("rotation_strategy", "round-robin"),
        ("max_retries", "3"),
        ("provider_cooldown_ms", "60000"),
        ("request_timeout_ms", "600000"),
        ("request_total_timeout_ms", "900000"),
        ("auto_sync_models", DEFAULT_AUTO_SYNC_MODELS),
        ("model_sync_interval_ms", DEFAULT_MODEL_SYNC_INTERVAL_MS),
        ("log_retention_days", DEFAULT_LOG_RETENTION_DAYS),
        ("log_max_rows", "0"),
        ("rollup_retention_days", "90"),
        ("model_allow_unknown", "false"),
        ("alert_webhook_url", ""),
        ("alert_webhook_secret", ""),
        ("alert_min_severity", "warn"),
    ];
    for (key, value) in seeded {
        if repo.get_setting(key).or500()?.is_none() {
            repo.set_setting(key, value).or500()?;
        }
    }
    migrate_legacy_defaults(state)?;
    repo.purge_expired_sessions().or500()?;
    Ok(())
}

fn retention_days(state: &AdminState, key: &str, fallback: i64) -> i64 {
    let configured = state.repo.get_int(key, fallback).unwrap_or(fallback);
    configured.clamp(1, 3_650)
}

/**
 * Removes old request logs and audit entries according to their retention settings.
 * Request logs and the security audit trail use independent windows.
 */
pub fn prune_logs(state: &AdminState) -> AdminResult<i64> {
    let now = now_ms();
    let audit_days = retention_days(state, "audit_retention_days", 90);
    let log_days = retention_days(state, "log_retention_days", 3);
    let repo = &state.repo;
    repo.delete_audit_before(now - audit_days * DAY_MS)
        .or500()?;
    let cutoff = now - log_days * DAY_MS;
    repo.archive_logs_before(cutoff).or500()?;
    let time_removed = repo.delete_logs_before(cutoff).or500()?;
    let rollup_days = retention_days(state, "rollup_retention_days", 90);
    repo.delete_archived_before(now - rollup_days * DAY_MS)
        .or500()?;
    let max_rows = repo.get_int("log_max_rows", 0).unwrap_or(0);
    let trimmed = if max_rows > 0 {
        repo.trim_logs_to_max_rows(max_rows).or500()?
    } else {
        0
    };
    Ok(time_removed + trimmed)
}

pub fn verify_dashboard_password(state: &AdminState, password: &str) -> bool {
    let hash = state
        .repo
        .get_setting("dashboard_password_hash")
        .ok()
        .flatten()
        .unwrap_or_default();
    if hash.is_empty() {
        return safe_equal(password, &state.config.default_dashboard_password);
    }
    verify_password(password, &hash)
}

/** Request-path variant: scrypt runs on the blocking thread pool, off the async workers. */
pub async fn verify_dashboard_password_async(state: &AdminState, password: &str) -> bool {
    let hash = state
        .repo
        .get_setting("dashboard_password_hash")
        .ok()
        .flatten()
        .unwrap_or_default();
    if hash.is_empty() {
        return safe_equal(password, &state.config.default_dashboard_password);
    }
    let password = password.to_string();
    tokio::task::spawn_blocking(move || verify_password(&password, &hash))
        .await
        .unwrap_or(false)
}

pub fn set_dashboard_password(state: &AdminState, password: &str) -> AdminResult<()> {
    let hash = hash_password(password);
    state
        .repo
        .set_setting("dashboard_password_hash", &hash)
        .or500()
}

/** Default settings map (re-exported for the transfer/snapshot parser). */
pub fn default_settings_map() -> std::collections::BTreeMap<String, String> {
    default_settings()
}

pub fn setting_models_synced_at() -> &'static str {
    SETTING_MODELS_SYNCED_AT
}
