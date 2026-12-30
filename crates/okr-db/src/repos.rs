//! `Repo`: cheaply cloneable, thread-safe SQLite handle with re-entrant transactions,
//! settings/schema-meta helpers and snapshot restore.

use crate::error::DbError;
use crate::migrations::{self, Opened};
use crate::rows::{col_i64, col_string, i64_from_ref};
use crate::types::{SnapshotCounts, SnapshotData, WalCheckpoint};
use okr_core::config::AppConfig;
use okr_core::settings::{default_settings, known_setting_keys};
use okr_core::types::now_ms;
use rusqlite::types::ValueRef;
use rusqlite::{params, Connection, OptionalExtension};
use std::cell::UnsafeCell;
use std::collections::{BTreeMap, HashSet};
use std::ops::Deref;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, RwLock};
use std::thread::{self, ThreadId};

struct LockState {
    owner: Option<ThreadId>,
    depth: usize,
}

/// Minimal re-entrant mutex: the transaction closure runs on the thread that already
/// holds the connection, so repo methods called inside it must not deadlock.
pub(crate) struct ReentrantMutex<T> {
    state: Mutex<LockState>,
    cv: Condvar,
    data: UnsafeCell<T>,
}

// SAFETY: access to `data` is serialized by the owner/depth state machine below.
unsafe impl<T: Send> Send for ReentrantMutex<T> {}
unsafe impl<T: Send> Sync for ReentrantMutex<T> {}

impl<T> ReentrantMutex<T> {
    fn new(data: T) -> Self {
        Self {
            state: Mutex::new(LockState {
                owner: None,
                depth: 0,
            }),
            cv: Condvar::new(),
            data: UnsafeCell::new(data),
        }
    }

    pub(crate) fn lock(&self) -> ReentrantGuard<'_, T> {
        let me = thread::current().id();
        let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        loop {
            match state.owner {
                None => {
                    state.owner = Some(me);
                    state.depth = 1;
                    break;
                }
                Some(owner) if owner == me => {
                    state.depth += 1;
                    break;
                }
                Some(_) => {
                    state = self.cv.wait(state).unwrap_or_else(|err| err.into_inner());
                }
            }
        }
        drop(state);
        ReentrantGuard { lock: self }
    }
}

pub(crate) struct ReentrantGuard<'a, T> {
    lock: &'a ReentrantMutex<T>,
}

impl<T> Deref for ReentrantGuard<'_, T> {
    type Target = T;
    fn deref(&self) -> &T {
        // SAFETY: the guard proves this thread owns the lock until drop.
        unsafe { &*self.lock.data.get() }
    }
}

impl<T> Drop for ReentrantGuard<'_, T> {
    fn drop(&mut self) {
        let mut state = self
            .lock
            .state
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if state.depth > 0 {
            state.depth -= 1;
        }
        if state.depth == 0 {
            state.owner = None;
            self.lock.cv.notify_one();
        }
    }
}

pub(crate) struct Inner {
    pub(crate) conn: ReentrantMutex<Connection>,
    pub(crate) secret: RwLock<String>,
    pub(crate) log_fts: bool,
    pub(crate) tx_depth: AtomicUsize,
}

/// SQLite repository handle. Clone shares the same connection.
#[derive(Clone)]
pub struct Repo {
    pub(crate) inner: Arc<Inner>,
}

impl Repo {
    /// Runs `openDatabase(config)`: opens `config.db_path`, applies schema/PRAGMAs,
    /// FTS5 best-effort, migrations, version stamping and `.secret` handling.
    pub fn open(config: &AppConfig) -> Result<Self, DbError> {
        Self::open_paths(
            Path::new(&config.db_path),
            Path::new(&config.data_dir),
            &config.secret,
        )
    }

    pub fn open_paths(db_path: &Path, data_dir: &Path, secret: &str) -> Result<Self, DbError> {
        Ok(Self::from_opened(migrations::open_file(
            db_path, data_dir, secret, true,
        )?))
    }

    pub fn open_in_memory() -> Result<Self, DbError> {
        Self::open_in_memory_with_fts(true)
    }

    /// In-memory DB; `enable_fts=false` mirrors a SQLite build without FTS5.
    pub fn open_in_memory_with_fts(enable_fts: bool) -> Result<Self, DbError> {
        Ok(Self::from_opened(migrations::open_memory(enable_fts)?))
    }

    fn from_opened(opened: Opened) -> Self {
        Self {
            inner: Arc::new(Inner {
                conn: ReentrantMutex::new(opened.conn),
                secret: RwLock::new(opened.secret),
                log_fts: opened.log_fts,
                tx_depth: AtomicUsize::new(0),
            }),
        }
    }

    pub(crate) fn lock(&self) -> ReentrantGuard<'_, Connection> {
        self.inner.conn.lock()
    }

    /// Current signing secret.
    pub fn secret(&self) -> String {
        self.inner
            .secret
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .clone()
    }

    /// Replace the in-memory signing secret (after the caller persisted it).
    pub fn set_secret(&self, secret: impl Into<String>) {
        *self
            .inner
            .secret
            .write()
            .unwrap_or_else(|err| err.into_inner()) = secret.into();
    }

    /// True when the optional FTS5 index table exists.
    pub fn log_fts(&self) -> bool {
        self.inner.log_fts
    }

    /// Direct connection access (diagnostics, PRAGMAs, backups). Re-entrant inside tx.
    pub fn with_connection<T>(
        &self,
        f: impl FnOnce(&Connection) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        let guard = self.lock();
        f(&guard)
    }

    pub fn execute_batch(&self, sql: &str) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute_batch(sql)?;
        Ok(())
    }

    pub fn query_i64(&self, sql: &str) -> Result<Option<i64>, DbError> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(sql)?;
        let mut rows = stmt.query([])?;
        match rows.next()? {
            None => Ok(None),
            Some(row) => match row.get_ref(0)? {
                ValueRef::Null => Ok(None),
                other => Ok(Some(i64_from_ref(other))),
            },
        }
    }

    pub fn user_version(&self) -> Result<i64, DbError> {
        Ok(self.query_i64("PRAGMA user_version")?.unwrap_or(0))
    }

    pub fn table_exists(&self, table: &str) -> Result<bool, DbError> {
        let conn = self.lock();
        let found: Option<i64> = conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
                params![table],
                |row| row.get(0),
            )
            .optional()?;
        Ok(found.is_some())
    }

    pub fn ping(&self) -> Result<(), DbError> {
        let conn = self.lock();
        conn.query_row("SELECT 1", [], |_| Ok(()))?;
        Ok(())
    }

    pub fn optimize(&self) -> Result<(), DbError> {
        self.execute_batch("PRAGMA optimize")
    }

    pub fn wal_checkpoint_truncate(&self) -> Result<WalCheckpoint, DbError> {
        let conn = self.lock();
        conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok(WalCheckpoint {
                busy: col_i64(row, "busy"),
                log: col_i64(row, "log"),
                checkpointed: col_i64(row, "checkpointed"),
            })
        })
        .map_err(DbError::from)
    }

    /// Runs `f` inside one transaction (BEGIN IMMEDIATE); nested calls join the outer
    /// transaction instead of opening a nested BEGIN. Rollback on Err or panic.
    pub fn transaction<T>(
        &self,
        f: impl FnOnce(&Repo) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        self.run_transaction("BEGIN IMMEDIATE", f)
    }

    /// WAL snapshot read (BEGIN DEFERRED); nested calls join the outer transaction.
    pub fn read_transaction<T>(
        &self,
        f: impl FnOnce(&Repo) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        self.run_transaction("BEGIN DEFERRED", f)
    }

    fn run_transaction<T>(
        &self,
        begin: &str,
        f: impl FnOnce(&Repo) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        let guard = self.lock();
        if self.inner.tx_depth.load(Ordering::SeqCst) > 0 {
            drop(guard);
            return f(self);
        }
        guard.execute_batch(begin)?;
        self.inner.tx_depth.store(1, Ordering::SeqCst);
        let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| f(self)));
        let result = match outcome {
            Ok(Ok(value)) => match guard.execute_batch("COMMIT") {
                Ok(()) => Ok(value),
                Err(err) => {
                    let _ = guard.execute_batch("ROLLBACK");
                    Err(err.into())
                }
            },
            Ok(Err(err)) => {
                let _ = guard.execute_batch("ROLLBACK");
                Err(err)
            }
            Err(payload) => {
                let _ = guard.execute_batch("ROLLBACK");
                self.inner.tx_depth.store(0, Ordering::SeqCst);
                drop(guard);
                std::panic::resume_unwind(payload);
            }
        };
        self.inner.tx_depth.store(0, Ordering::SeqCst);
        drop(guard);
        result
    }

    /* ------------------------------------------------------------------ settings */

    pub fn get_setting(&self, key: &str) -> Result<Option<String>, DbError> {
        let conn = self.lock();
        let value: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?",
                params![key],
                |row| Ok(col_string(row, "value")),
            )
            .optional()?;
        if let Some(value) = value {
            return Ok(Some(value));
        }
        Ok(okr_core::settings::DEFAULT_SETTINGS_ENTRIES
            .iter()
            .find(|(name, _)| *name == key)
            .map(|(_, value)| (*value).to_string()))
    }

    pub fn get_bool(&self, key: &str) -> Result<bool, DbError> {
        Ok(self.get_setting(key)?.as_deref() == Some("true"))
    }

    /// Returns only the persisted value from the `settings` table, without default fallback.
    pub fn get_stored_setting(&self, key: &str) -> Result<Option<String>, DbError> {
        let conn = self.lock();
        let value: Option<String> = conn
            .query_row(
                "SELECT value FROM settings WHERE key = ?",
                params![key],
                |row| Ok(col_string(row, "value")),
            )
            .optional()?;
        Ok(value)
    }

    pub fn get_int(&self, key: &str, fallback: i64) -> Result<i64, DbError> {
        let Some(raw) = self.get_setting(key)? else {
            return Ok(fallback);
        };
        let text = raw.trim();
        let bytes = text.as_bytes();
        let start = if bytes.first() == Some(&b'-') { 1 } else { 0 };
        if start == bytes.len() || !bytes[start..].iter().all(|b| b.is_ascii_digit()) {
            return Ok(fallback);
        }
        const MAX_SAFE: i64 = 9_007_199_254_740_991;
        match text.parse::<i64>() {
            Ok(parsed) if (-MAX_SAFE..=MAX_SAFE).contains(&parsed) => Ok(parsed),
            _ => Ok(fallback),
        }
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)\n             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![key, value, now_ms()],
        )?;
        Ok(())
    }

    pub fn all_settings(&self) -> Result<BTreeMap<String, String>, DbError> {
        let mut out = default_settings();
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("SELECT key, value FROM settings")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            out.insert(col_string(row, "key"), col_string(row, "value"));
        }
        Ok(out)
    }

    /// Drops settings rows this build no longer knows; returns the removed row count.
    pub fn delete_unknown_settings(&self) -> Result<usize, DbError> {
        self.delete_unknown_settings_with(&known_setting_keys())
    }

    pub fn delete_unknown_settings_with(&self, known: &HashSet<String>) -> Result<usize, DbError> {
        let conn = self.lock();
        let mut keys: Vec<String> = Vec::new();
        {
            let mut stmt = conn.prepare_cached("SELECT key FROM settings")?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                keys.push(col_string(row, "key"));
            }
        }
        let mut removed = 0usize;
        for key in keys {
            if known.contains(&key) {
                continue;
            }
            removed += conn.execute("DELETE FROM settings WHERE key = ?", params![key])?;
        }
        Ok(removed)
    }

    /** Small key/value metadata table used for one-time boot migrations. */
    pub fn get_schema_meta(&self, key: &str) -> Result<Option<String>, DbError> {
        let conn = self.lock();
        let value: Option<String> = conn
            .query_row(
                "SELECT value FROM schema_meta WHERE key = ?",
                params![key],
                |row| Ok(col_string(row, "value")),
            )
            .optional()?;
        Ok(value)
    }

    pub fn set_schema_meta(&self, key: &str, value: &str) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO schema_meta (key, value) VALUES (?, ?)\n       ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Replaces settings, providers, models and API keys with a snapshot inside one
    /// transaction. Logs, audit rows and sessions stay untouched.
    pub fn restore_snapshot(&self, data: &SnapshotData) -> Result<SnapshotCounts, DbError> {
        self.transaction(|repo| {
            let current_password_hash = repo.get_setting("dashboard_password_hash")?.unwrap_or_default();
            let now = now_ms();
            let conn = repo.lock();
            conn.execute("DELETE FROM providers", [])?;
            conn.execute("DELETE FROM models", [])?;
            conn.execute("DELETE FROM api_keys", [])?;
            conn.execute("DELETE FROM api_key_usage", [])?;
            conn.execute("DELETE FROM settings", [])?;

            for provider in &data.providers {
                let headers = serde_json::to_string(&provider.headers)?;
                let aliases = serde_json::to_string(&provider.model_aliases)?;
                conn.execute(
                    "INSERT INTO providers (id, name, base_url, api_key, enabled, priority, status, cooldown_until,\n           last_error, last_checked_at, last_latency_ms, success_count, failure_count, created_at, updated_at,\n           headers, model_aliases, max_concurrency, weight)\n         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    params![
                        provider.id,
                        provider.name,
                        provider.base_url,
                        provider.api_key,
                        if provider.enabled { 1 } else { 0 },
                        provider.priority,
                        provider.status.as_str(),
                        provider.cooldown_until,
                        provider.last_error,
                        provider.last_checked_at,
                        provider.last_latency_ms,
                        provider.success_count,
                        provider.failure_count,
                        provider.created_at,
                        provider.updated_at,
                        headers,
                        aliases,
                        provider.max_concurrency,
                        provider.weight,
                    ],
                )?;
            }

            for model in &data.models {
                let capabilities = serde_json::to_string(&model.capabilities)?;
                let reasoning = serde_json::to_string(&model.reasoning)?;
                conn.execute(
                    "INSERT INTO models (id, name, provider_id, context_length, max_output_tokens, capabilities, reasoning,\n           enabled, source, created_at, updated_at)\n         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    params![
                        model.id,
                        model.name,
                        model.provider_id,
                        model.context_length,
                        model.max_output_tokens,
                        capabilities,
                        reasoning,
                        if model.enabled { 1 } else { 0 },
                        model.source.as_str(),
                        model.created_at,
                        model.updated_at,
                    ],
                )?;
            }

            for key in &data.api_keys {
                let allowed = serde_json::to_string(&key.allowed_models)?;
                let allowed_cidrs = serde_json::to_string(&key.allowed_cidrs)?;
                let allowed_surfaces = serde_json::to_string(&key.allowed_surfaces)?;
                conn.execute(
                    "INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count,\n           last_used_at, created_at, revoked_at, rate_limit_rpm, allowed_models, expires_at,\n           daily_request_limit, daily_token_limit, monthly_token_limit, allowed_cidrs, allowed_surfaces)\n         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    params![
                        key.id,
                        key.name,
                        key.key_hash,
                        key.key_prefix,
                        key.key_suffix,
                        if key.enabled { 1 } else { 0 },
                        key.request_count,
                        key.last_used_at,
                        key.created_at,
                        key.revoked_at,
                        key.rate_limit_rpm,
                        allowed,
                        key.expires_at,
                        key.daily_request_limit,
                        key.daily_token_limit,
                        key.monthly_token_limit,
                        allowed_cidrs,
                        allowed_surfaces,
                    ],
                )?;
            }

            let mut hash_written = false;
            let mut settings_count = 0i64;
            for (key, value) in &data.settings {
                if key != "dashboard_password_hash" {
                    conn.execute(
                        "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                        params![key, value, now],
                    )?;
                    settings_count += 1;
                    continue;
                }
                hash_written = true;
                let stored = if value.is_empty() { current_password_hash.as_str() } else { value.as_str() };
                conn.execute(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                    params![key, stored, now],
                )?;
                settings_count += 1;
            }
            if !hash_written && !current_password_hash.is_empty() {
                conn.execute(
                    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                    params!["dashboard_password_hash", current_password_hash, now],
                )?;
                settings_count += 1;
            }
            Ok(SnapshotCounts {
                settings: settings_count,
                providers: data.providers.len() as i64,
                models: data.models.len() as i64,
                api_keys: data.api_keys.len() as i64,
            })
        })
    }
}
