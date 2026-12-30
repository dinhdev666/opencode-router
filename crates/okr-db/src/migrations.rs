//! Opening the database, idempotent column migrations and `.secret` handling.

use crate::error::DbError;
use crate::schema::{LOG_FTS_SQL, SCHEMA_SQL, SCHEMA_VERSION};
use okr_core::crypto::random_hex;
use rusqlite::types::ValueRef;
use rusqlite::Connection;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

/// Result of opening and initializing the database.
pub struct Opened {
    pub conn: Connection,
    pub secret: String,
    pub log_fts: bool,
}

/// Columns generation 3 adds to `api_keys` (C3), with the exact `ALTER TABLE` body.
const API_KEY_COLUMNS: &[(&str, &str)] = &[
    (
        "rate_limit_rpm",
        "rate_limit_rpm INTEGER NOT NULL DEFAULT 0",
    ),
    (
        "allowed_models",
        "allowed_models TEXT NOT NULL DEFAULT '[]'",
    ),
    ("expires_at", "expires_at INTEGER"),
    (
        "daily_request_limit",
        "daily_request_limit INTEGER NOT NULL DEFAULT 0",
    ),
    (
        "daily_token_limit",
        "daily_token_limit INTEGER NOT NULL DEFAULT 0",
    ),
    (
        "monthly_token_limit",
        "monthly_token_limit INTEGER NOT NULL DEFAULT 0",
    ),
    ("allowed_cidrs", "allowed_cidrs TEXT NOT NULL DEFAULT '[]'"),
    (
        "allowed_surfaces",
        "allowed_surfaces TEXT NOT NULL DEFAULT '[]'",
    ),
];

const PROVIDER_COLUMNS: &[(&str, &str)] = &[
    ("headers", "TEXT NOT NULL DEFAULT '{}'"),
    ("model_aliases", "TEXT NOT NULL DEFAULT '{}'"),
    ("max_concurrency", "INTEGER NOT NULL DEFAULT 0"),
    ("weight", "INTEGER NOT NULL DEFAULT 1"),
];

/// Current `PRAGMA user_version`, or `None` when the file cannot answer it.
fn schema_user_version(conn: &Connection) -> Option<i64> {
    let mut stmt = conn.prepare("PRAGMA user_version").ok()?;
    let mut rows = stmt.query([]).ok()?;
    let row = rows.next().ok()??;
    match row.get_ref(0).ok()? {
        ValueRef::Integer(value) => Some(value),
        ValueRef::Real(value) => Some(value as i64),
        ValueRef::Text(text) => std::str::from_utf8(text).ok()?.trim().parse().ok(),
        ValueRef::Null => Some(0),
        ValueRef::Blob(_) => None,
    }
}

/// Column names `PRAGMA table_info` reports, or `None` when the table does not exist.
fn table_columns(conn: &Connection, table: &str) -> Option<Vec<String>> {
    let sql = format!("PRAGMA table_info({table})");
    let mut stmt = conn.prepare(&sql).ok()?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(1)).ok()?;
    let mut names = Vec::new();
    for row in rows {
        names.push(row.ok()?);
    }
    if names.is_empty() {
        None
    } else {
        Some(names)
    }
}

fn with_immediate_tx(
    conn: &Connection,
    f: impl FnOnce() -> Result<(), DbError>,
) -> Result<(), DbError> {
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let outcome = (|| -> Result<(), DbError> {
        f()?;
        conn.execute_batch("COMMIT")?;
        Ok(())
    })();
    if outcome.is_err() {
        let _ = conn.execute_batch("ROLLBACK");
    }
    outcome
}

/// C3: `CREATE TABLE IF NOT EXISTS` never reshapes an existing table, so an existing
/// database needs an explicit migration guarded by `PRAGMA table_info`.
fn migrate_api_key_columns(conn: &Connection) -> Result<(), DbError> {
    with_immediate_tx(conn, || {
        if let Some(mut columns) = table_columns(conn, "api_keys") {
            for (name, definition) in API_KEY_COLUMNS {
                if columns.iter().any(|column| column == name) {
                    continue;
                }
                conn.execute_batch(&format!("ALTER TABLE api_keys ADD COLUMN {definition}"))?;
                columns.push((*name).to_string());
            }
        }
        Ok(())
    })
}

fn ensure_column(
    conn: &Connection,
    table: &str,
    name: &str,
    definition: &str,
) -> Result<(), DbError> {
    with_immediate_tx(conn, || {
        if let Some(columns) = table_columns(conn, table) {
            if !columns.iter().any(|column| column == name) {
                conn.execute_batch(&format!(
                    "ALTER TABLE {table} ADD COLUMN {name} {definition}"
                ))?;
            }
        }
        Ok(())
    })
}

fn fts_table_exists(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'request_logs_fts'",
        [],
        |_| Ok(()),
    )
    .is_ok()
}

fn initialize(
    conn: Connection,
    data_dir: Option<&Path>,
    configured_secret: &str,
    enable_fts: bool,
) -> Result<Opened, DbError> {
    conn.execute_batch(SCHEMA_SQL)?;
    conn.set_prepared_statement_cache_capacity(256);
    let log_fts = if enable_fts {
        if conn.execute_batch(LOG_FTS_SQL).is_ok() {
            let _ = conn.execute_batch(
                "INSERT INTO request_logs_fts (id, model, provider_name, key_name, error_message)
                 SELECT id, model, provider_name, key_name, error_message FROM request_logs
                 WHERE id NOT IN (SELECT id FROM request_logs_fts)",
            );
        }
        fts_table_exists(&conn)
    } else {
        false
    };
    migrate_api_key_columns(&conn)?;
    ensure_column(&conn, "request_logs", "upstream_request_id", "TEXT")?;
    ensure_column(&conn, "request_attempts", "upstream_request_id", "TEXT")?;
    ensure_column(&conn, "request_logs_archive", "upstream_request_id", "TEXT")?;
    for (name, definition) in PROVIDER_COLUMNS {
        ensure_column(&conn, "providers", name, definition)?;
    }
    // Recreate the union view so upgraded databases gain the archived correlation id
    // and deduplicate legacy rows that were archived but not yet deleted.
    conn.execute_batch(
        "DROP VIEW IF EXISTS request_logs_all;
         CREATE VIEW request_logs_all AS
           SELECT id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream,
                  status, ok, error_code, error_message, latency_ms, ttfb_ms, input_tokens,
                  output_tokens, total_tokens, reasoning_tokens, cached_tokens, attempts, client_ip, user_agent,
                  upstream_request_id
           FROM request_logs
           UNION
           SELECT id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream,
                  status, ok, error_code, error_message, latency_ms, ttfb_ms, input_tokens,
                  output_tokens, total_tokens, reasoning_tokens, cached_tokens, attempts, client_ip, user_agent,
                  upstream_request_id
           FROM request_logs_archive;",
    )?;
    let current = schema_user_version(&conn);
    if current.is_none_or(|version| version < SCHEMA_VERSION) {
        conn.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    }
    conn.execute_batch("BEGIN IMMEDIATE")?;
    let secret_result = resolve_secret(data_dir, configured_secret);
    match secret_result {
        Ok(secret) => {
            conn.execute_batch("COMMIT")?;
            Ok(Opened {
                conn,
                secret,
                log_fts,
            })
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            Err(err)
        }
    }
}

/// Opens (creating if needed) the sqlite database, applies the schema and makes sure a
/// persistent signing secret exists.
pub fn open_file(
    db_path: &Path,
    data_dir: &Path,
    secret: &str,
    enable_fts: bool,
) -> Result<Opened, DbError> {
    let conn = Connection::open(db_path)?;
    initialize(conn, Some(data_dir), secret, enable_fts)
}

pub fn open_memory(enable_fts: bool) -> Result<Opened, DbError> {
    let conn = Connection::open_in_memory()?;
    initialize(conn, None, "", enable_fts)
}

fn chmod_600(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn write_new_private(path: &Path, content: &str) -> Result<(), DbError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(content.as_bytes())?;
    Ok(())
}

fn write_private(path: &Path, content: &str) -> Result<(), DbError> {
    fs::write(path, content)?;
    Ok(())
}

fn resolve_secret(data_dir: Option<&Path>, configured: &str) -> Result<String, DbError> {
    let mut secret = configured.trim().to_string();
    let Some(data_dir) = data_dir else {
        return Ok(secret);
    };
    let secret_file = data_dir.join(".secret");
    if secret_file.exists() {
        chmod_600(&secret_file);
    }
    if secret.is_empty() && secret_file.exists() {
        secret = fs::read_to_string(&secret_file)?.trim().to_string();
    }
    if secret.is_empty() {
        let candidate = random_hex(32);
        let temp_file = data_dir.join(format!(
            ".secret.{}.{}.tmp",
            std::process::id(),
            random_hex(4)
        ));
        write_new_private(&temp_file, &candidate)?;
        let outcome = (|| -> Result<String, DbError> {
            match fs::hard_link(&temp_file, &secret_file) {
                Ok(()) => Ok(candidate.clone()),
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    let mut existing = fs::read_to_string(&secret_file)?.trim().to_string();
                    if existing.is_empty() {
                        write_private(&secret_file, &candidate)?;
                        existing = fs::read_to_string(&secret_file)?.trim().to_string();
                    }
                    Ok(existing)
                }
                Err(err) => Err(DbError::Io(err)),
            }
        })();
        let _ = fs::remove_file(&temp_file);
        secret = outcome?;
        chmod_600(&secret_file);
    }
    Ok(secret)
}
