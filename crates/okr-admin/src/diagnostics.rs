//! GET /admin/api/diagnostics self-check report (ported from src/admin/diagnostics.ts).

use okr_db::SCHEMA_VERSION;
use serde::Serialize;
use std::path::Path;

use crate::scheduler::{get_scheduler_status, SchedulerStatus};
use crate::util::ADMIN_VERSION;
use crate::AdminState;
const REQUIRED_TABLES: &[&str] = &[
    "schema_meta",
    "settings",
    "providers",
    "models",
    "api_keys",
    "request_logs",
    "request_logs_archive",
    "request_attempts",
    "api_key_usage",
    "sessions",
    "audit_logs",
];
const CLOCK_SKEW_TOLERANCE_MS: i64 = 60_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticCheck {
    pub id: String,
    pub status: String,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    pub db_path: String,
    pub wal_size_bytes: u64,
    pub db_size_bytes: u64,
    pub busy_timeout_ms: i64,
    pub log_rows: i64,
    pub attempt_rows: i64,
    pub session_rows: i64,
    pub oldest_log_ts: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsReport {
    pub scheduler: SchedulerStatus,
    pub storage: StorageInfo,
    pub checks: Vec<DiagnosticCheck>,
}

fn query_number(state: &AdminState, sql: &str) -> Option<i64> {
    state.repo.query_i64(sql).ok().flatten()
}

fn file_size(path: &Path) -> u64 {
    std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
}

fn newest_recorded_ts(state: &AdminState) -> Option<i64> {
    let log_ts = query_number(state, "SELECT MAX(ts) AS c FROM request_logs");
    let audit_ts = query_number(state, "SELECT MAX(ts) AS c FROM audit_logs");
    let newest = log_ts.unwrap_or(0).max(audit_ts.unwrap_or(0));
    if newest > 0 {
        Some(newest)
    } else {
        None
    }
}

fn build_checks(state: &AdminState, default_password_in_use: bool) -> Vec<DiagnosticCheck> {
    let mut checks = Vec::new();
    let now = okr_core::types::now_ms();

    checks.push(DiagnosticCheck {
        id: "password.default".to_string(),
        status: if default_password_in_use {
            "warn"
        } else {
            "ok"
        }
        .to_string(),
        detail: if default_password_in_use {
            "The default dashboard password is still in use; change it in Settings > Security"
        } else {
            "The dashboard password is not the built-in default"
        }
        .to_string(),
    });

    let providers = state.repo.list_providers().unwrap_or_default();
    let enabled_providers: Vec<_> = providers.iter().filter(|p| p.enabled).collect();
    checks.push(DiagnosticCheck {
        id: "providers.enabled".to_string(),
        status: if !enabled_providers.is_empty() {
            "ok"
        } else {
            "warn"
        }
        .to_string(),
        detail: if !enabled_providers.is_empty() {
            format!("{} enabled provider(s)", enabled_providers.len())
        } else {
            "No enabled provider: the gateway cannot serve any request".to_string()
        },
    });

    let keys_active = state.repo.count_active_api_keys(now).unwrap_or(0);
    checks.push(DiagnosticCheck {
        id: "keys.active".to_string(),
        status: if keys_active > 0 { "ok" } else { "warn" }.to_string(),
        detail: if keys_active > 0 {
            format!("{keys_active} active gateway key(s)")
        } else {
            "No active gateway key".to_string()
        },
    });

    let models_enabled = state.repo.count_enabled_models().unwrap_or(0);
    checks.push(DiagnosticCheck {
        id: "models.enabled".to_string(),
        status: if models_enabled > 0 { "ok" } else { "warn" }.to_string(),
        detail: if models_enabled > 0 {
            format!("{models_enabled} enabled model(s)")
        } else {
            "No enabled model".to_string()
        },
    });

    let user_version = state.repo.user_version().unwrap_or(0);
    let missing_tables: Vec<&str> = REQUIRED_TABLES
        .iter()
        .copied()
        .filter(|table| !state.repo.table_exists(table).unwrap_or(false))
        .collect();
    let schema_ok = user_version == SCHEMA_VERSION && missing_tables.is_empty();
    let schema_detail = if schema_ok {
        format!("schema user_version={user_version}, api {ADMIN_VERSION}")
    } else if !missing_tables.is_empty() {
        format!(
            "schema user_version={user_version} is missing table(s): {}",
            missing_tables.join(", ")
        )
    } else if user_version > SCHEMA_VERSION {
        format!(
            "schema user_version={user_version} is newer than this build's {SCHEMA_VERSION} (api {ADMIN_VERSION}); the data file was written by a newer release"
        )
    } else {
        format!(
            "schema user_version={user_version} (expected {SCHEMA_VERSION}) for api {ADMIN_VERSION}; docs may be stale"
        )
    };
    checks.push(DiagnosticCheck {
        id: "version.schema".to_string(),
        status: if schema_ok { "ok" } else { "warn" }.to_string(),
        detail: schema_detail,
    });

    let newest = newest_recorded_ts(state);
    let skewed = newest
        .map(|n| n > now + CLOCK_SKEW_TOLERANCE_MS)
        .unwrap_or(false);
    checks.push(DiagnosticCheck {
        id: "clock.skew".to_string(),
        status: if skewed { "warn" } else { "ok" }.to_string(),
        detail: if skewed {
            let seconds = ((newest.unwrap_or(0) - now) as f64 / 1000.0).round() as i64;
            format!("Newest recorded timestamp is {seconds}s in the future; check the system clock")
        } else {
            "System clock is consistent with recorded timestamps".to_string()
        },
    });

    let cooling: Vec<_> = providers
        .iter()
        .filter(|p| p.cooldown_until.map(|until| until > now).unwrap_or(false))
        .collect();
    checks.push(DiagnosticCheck {
        id: "providers.cooldown".to_string(),
        status: if cooling.is_empty() { "ok" } else { "warn" }.to_string(),
        detail: if cooling.is_empty() {
            "No provider is cooling down".to_string()
        } else {
            format!(
                "{} provider(s) cooling down: {}",
                cooling.len(),
                cooling
                    .iter()
                    .map(|p| p.id.as_str())
                    .collect::<Vec<_>>()
                    .join(", ")
            )
        },
    });

    checks
}

fn build_report(state: &AdminState, default_password_in_use: bool) -> DiagnosticsReport {
    let db_path = &state.config.db_path;
    let storage = StorageInfo {
        db_path: db_path.clone(),
        wal_size_bytes: file_size(Path::new(&format!("{db_path}-wal"))),
        db_size_bytes: file_size(Path::new(db_path)),
        busy_timeout_ms: query_number(state, "PRAGMA busy_timeout").unwrap_or(0),
        log_rows: query_number(state, "SELECT COUNT(*) AS c FROM request_logs").unwrap_or(0),
        attempt_rows: query_number(state, "SELECT COUNT(*) AS c FROM request_attempts")
            .unwrap_or(0),
        session_rows: query_number(state, "SELECT COUNT(*) AS c FROM sessions").unwrap_or(0),
        oldest_log_ts: query_number(state, "SELECT MIN(ts) AS c FROM request_logs"),
    };
    let scheduler =
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| get_scheduler_status(state)))
            .unwrap_or_default();
    DiagnosticsReport {
        scheduler,
        storage,
        checks: build_checks(state, default_password_in_use),
    }
}

/** Synchronous variant retained for startup/tests and read-only diagnostic scripts. */
pub fn build_diagnostics(state: &AdminState) -> DiagnosticsReport {
    let default_password_in_use = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        crate::seed::verify_dashboard_password(state, crate::util::shipped_default_password())
    }))
    .unwrap_or(false);
    build_report(state, default_password_in_use)
}

/** Request-path variant: scrypt verification runs off the async workers. */
pub async fn build_diagnostics_async(state: &AdminState) -> DiagnosticsReport {
    let default_password_in_use = crate::seed::verify_dashboard_password_async(
        state,
        crate::util::shipped_default_password(),
    )
    .await;
    build_report(state, default_password_in_use)
}
