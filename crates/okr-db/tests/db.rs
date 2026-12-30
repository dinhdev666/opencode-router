//! Integration tests for the okr-db SQLite layer.

use okr_core::config::{AppConfig, TrustProxySetting};
use okr_core::types::*;
use okr_db::*;
use rusqlite::Connection;
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!(
            "okr-db-test-{}-{}-{}",
            name,
            std::process::id(),
            okr_core::crypto::random_hex(6)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
    fn db_path(&self) -> PathBuf {
        self.0.join("test.db")
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn app_config(dir: &Path, secret: &str) -> AppConfig {
    AppConfig {
        host: "127.0.0.1".to_string(),
        port: 0,
        data_dir: dir.to_string_lossy().to_string(),
        db_path: dir.join("test.db").to_string_lossy().to_string(),
        log_level: "error".to_string(),
        body_limit: 0,
        default_dashboard_password: "123456".to_string(),
        secret: secret.to_string(),
        session_ttl_ms: 1000,
        web_dist_dir: String::new(),
        public_url: None,
        trust_proxy: TrustProxySetting::Bool(false),
        provider_allow_private_hosts: false,
        gateway_cors_origins: Vec::new(),
        metrics_token: None,
    }
}

fn open_temp(name: &str) -> (TempDir, Repo) {
    let dir = TempDir::new(name);
    let repo = Repo::open_paths(&dir.db_path(), dir.path(), "").unwrap();
    (dir, repo)
}

fn open_mem() -> Repo {
    Repo::open_in_memory().unwrap()
}

fn log_row(id: &str, ts: i64) -> RequestLogRow {
    RequestLogRow {
        id: id.to_string(),
        ts,
        key_id: None,
        key_name: None,
        provider_id: None,
        provider_name: None,
        model: Some("m".to_string()),
        surface: Surface::Chat,
        stream: false,
        status: 200,
        ok: true,
        error_code: None,
        error_message: None,
        latency_ms: None,
        ttfb_ms: None,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        reasoning_tokens: 0,
        cached_tokens: 0,
        attempts: 1,
        client_ip: None,
        user_agent: None,
        upstream_request_id: None,
    }
}

fn attempt_row(id: &str, request_id: &str, ts: i64) -> AttemptRow {
    AttemptRow {
        id: id.to_string(),
        request_id: request_id.to_string(),
        ts,
        provider_id: "p".to_string(),
        provider_name: Some("P".to_string()),
        attempt: 1,
        status: Some(200),
        ok: true,
        error_code: None,
        error_message: None,
        latency_ms: Some(10),
        upstream_request_id: None,
    }
}

fn column_names(repo: &Repo, table: &str) -> Vec<String> {
    repo.with_connection(|conn| {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    })
    .unwrap()
}

#[test]
fn open_applies_schema_pragmas_and_creates_secret() {
    let dir = TempDir::new("schema");
    let repo = Repo::open(&app_config(dir.path(), "")).unwrap();
    assert_eq!(SCHEMA_VERSION, 6);
    assert_eq!(repo.user_version().unwrap(), 6);
    assert_eq!(repo.query_i64("PRAGMA busy_timeout").unwrap(), Some(5000));
    assert_eq!(repo.query_i64("PRAGMA foreign_keys").unwrap(), Some(1));
    let journal: String = repo
        .with_connection(|conn| Ok(conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))?))
        .unwrap();
    assert_eq!(journal.to_lowercase(), "wal");
    for table in [
        "schema_meta",
        "settings",
        "providers",
        "models",
        "api_keys",
        "request_logs",
        "request_logs_archive",
        "request_attempts",
        "sessions",
        "audit_logs",
        "api_key_usage",
    ] {
        assert!(repo.table_exists(table).unwrap(), "missing table {table}");
    }
    assert!(!repo.table_exists("request_logs_all").unwrap());
    let view: i64 = repo
        .query_i64(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'view' AND name = 'request_logs_all'",
        )
        .unwrap()
        .unwrap();
    assert_eq!(view, 1);
    for index in [
        "idx_providers_enabled",
        "idx_api_keys_active",
        "idx_request_logs_ts",
        "idx_request_logs_ts_ok",
        "idx_request_logs_ts_provider",
        "idx_attempts_request",
        "idx_sessions_last_seen",
        "idx_audit_action_ts",
    ] {
        let found: i64 = repo
            .with_connection(|conn| {
                Ok(conn.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?",
                    rusqlite::params![index],
                    |row| row.get(0),
                )?)
            })
            .unwrap();
        assert_eq!(found, 1, "missing index {index}");
    }
    let secret = repo.secret();
    assert_eq!(secret.len(), 64);
    assert!(secret.chars().all(|c| c.is_ascii_hexdigit()));
    let secret_file = dir.path().join(".secret");
    assert_eq!(std::fs::read_to_string(&secret_file).unwrap(), secret);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&secret_file)
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
    repo.ping().unwrap();
    drop(repo);
    // Reopen: same secret, schema idempotent.
    let repo = Repo::open(&app_config(dir.path(), "")).unwrap();
    assert_eq!(repo.secret(), secret);
    assert_eq!(repo.user_version().unwrap(), 6);
}

#[test]
fn secret_handling_env_precedence_and_legacy_files() {
    let dir = TempDir::new("secret");
    std::fs::write(dir.path().join(".secret"), "  legacy-secret  ").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            dir.path().join(".secret"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
    }
    let repo = Repo::open(&app_config(dir.path(), "")).unwrap();
    assert_eq!(repo.secret(), "legacy-secret");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(dir.path().join(".secret"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
    drop(repo);
    // Env/config secret wins and leaves the file untouched.
    let repo = Repo::open(&app_config(dir.path(), "  env-secret  ")).unwrap();
    assert_eq!(repo.secret(), "env-secret");
    assert_eq!(
        std::fs::read_to_string(dir.path().join(".secret")).unwrap(),
        "  legacy-secret  "
    );
    drop(repo);

    // Empty secret file is replaced with a fresh secret and tightened.
    let empty_dir = TempDir::new("secret-empty");
    std::fs::write(empty_dir.path().join(".secret"), "   ").unwrap();
    let repo = Repo::open(&app_config(empty_dir.path(), "")).unwrap();
    let secret = repo.secret();
    assert_eq!(secret.len(), 64);
    assert_eq!(
        std::fs::read_to_string(empty_dir.path().join(".secret")).unwrap(),
        secret
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(empty_dir.path().join(".secret"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
    assert_eq!(repo.user_version().unwrap(), 6);
}

#[test]
fn migrations_upgrade_legacy_columns_and_preserve_newer_version() {
    let dir = TempDir::new("migrate");
    let db_path = dir.db_path();
    {
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE api_keys (
               id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL,
               key_suffix TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, request_count INTEGER NOT NULL DEFAULT 0,
               last_used_at INTEGER, created_at INTEGER NOT NULL, revoked_at INTEGER);
             CREATE TABLE providers (
               id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL, api_key TEXT NOT NULL,
               enabled INTEGER NOT NULL DEFAULT 1, priority INTEGER NOT NULL DEFAULT 100,
               status TEXT NOT NULL DEFAULT 'unknown', cooldown_until INTEGER, last_error TEXT,
               last_checked_at INTEGER, last_latency_ms INTEGER, success_count INTEGER NOT NULL DEFAULT 0,
               failure_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
             CREATE TABLE request_logs (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, key_id TEXT, key_name TEXT,
               provider_id TEXT, provider_name TEXT, model TEXT, surface TEXT NOT NULL, stream INTEGER NOT NULL DEFAULT 0,
               status INTEGER NOT NULL, ok INTEGER NOT NULL, error_code TEXT, error_message TEXT, latency_ms INTEGER,
               ttfb_ms INTEGER, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
               total_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0,
               cached_tokens INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, client_ip TEXT, user_agent TEXT);
             CREATE TABLE request_attempts (id TEXT PRIMARY KEY, request_id TEXT NOT NULL, ts INTEGER NOT NULL,
               provider_id TEXT NOT NULL, provider_name TEXT, attempt INTEGER NOT NULL, status INTEGER,
               ok INTEGER NOT NULL, error_code TEXT, error_message TEXT, latency_ms INTEGER);
             INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count, created_at)
               VALUES ('legacy-key', 'Legacy', 'hash', 'okr-aaaa', 'aaaa', 1, 3, 100);
             INSERT INTO providers (id, name, base_url, api_key, created_at, updated_at)
               VALUES ('legacy-provider', 'Legacy', 'https://x', 'sk', 100, 100);
             PRAGMA user_version = 2;",
        )
        .unwrap();
    }
    let repo = Repo::open_paths(&db_path, dir.path(), "").unwrap();
    assert_eq!(repo.user_version().unwrap(), 6);
    let key_columns = column_names(&repo, "api_keys");
    for column in [
        "rate_limit_rpm",
        "allowed_models",
        "expires_at",
        "daily_request_limit",
        "daily_token_limit",
        "monthly_token_limit",
    ] {
        assert!(
            key_columns.iter().any(|name| name == column),
            "missing {column}"
        );
    }
    for column in ["headers", "model_aliases", "max_concurrency", "weight"] {
        assert!(column_names(&repo, "providers")
            .iter()
            .any(|name| name == column));
    }
    assert!(column_names(&repo, "request_logs")
        .iter()
        .any(|name| name == "upstream_request_id"));
    assert!(column_names(&repo, "request_attempts")
        .iter()
        .any(|name| name == "upstream_request_id"));
    let key = repo.get_api_key("legacy-key").unwrap().unwrap();
    assert_eq!(key.request_count, 3);
    assert_eq!(key.rate_limit_rpm, 0);
    assert!(key.allowed_models.is_empty());
    assert_eq!(key.expires_at, None);
    let provider = repo.get_provider("legacy-provider").unwrap().unwrap();
    assert!(provider.headers.is_empty());
    assert_eq!(provider.max_concurrency, 0);
    assert_eq!(provider.weight, 1);
    let mut log = log_row("l1", 123);
    log.upstream_request_id = Some("up-1".to_string());
    repo.insert_log(&log).unwrap();
    assert_eq!(
        repo.get_log("l1")
            .unwrap()
            .unwrap()
            .upstream_request_id
            .as_deref(),
        Some("up-1")
    );
    drop(repo);
    // Idempotent re-open.
    let repo = Repo::open_paths(&db_path, dir.path(), "").unwrap();
    assert_eq!(repo.user_version().unwrap(), 6);
    drop(repo);
    // A newer file keeps its generation.
    let newer_dir = TempDir::new("newer");
    let repo = Repo::open_paths(&newer_dir.db_path(), newer_dir.path(), "").unwrap();
    repo.execute_batch("PRAGMA user_version = 9").unwrap();
    drop(repo);
    let repo = Repo::open_paths(&newer_dir.db_path(), newer_dir.path(), "").unwrap();
    assert_eq!(repo.user_version().unwrap(), 9);
}

#[test]
fn transactions_rollback_nest_and_recover_from_panic() {
    let repo = open_mem();
    let failed: Result<(), DbError> = repo.transaction(|tx| {
        tx.set_setting("a", "1")?;
        Err(DbError::Io(std::io::Error::other("boom")))
    });
    assert!(failed.is_err());
    assert_eq!(repo.get_setting("a").unwrap(), None);
    repo.transaction(|tx| {
        tx.set_setting("a", "1")?;
        tx.transaction(|inner| {
            inner.set_setting("b", "2")?;
            Ok(())
        })?;
        Ok(())
    })
    .unwrap();
    assert_eq!(repo.get_setting("a").unwrap().as_deref(), Some("1"));
    assert_eq!(repo.get_setting("b").unwrap().as_deref(), Some("2"));
    let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _: Result<(), DbError> = repo.transaction(|tx| {
            tx.set_setting("p", "1").unwrap();
            panic!("rollback me");
        });
    }));
    assert!(panicked.is_err());
    assert_eq!(repo.get_setting("p").unwrap(), None);
    repo.transaction(|tx| tx.set_setting("after", "ok"))
        .unwrap();
    assert_eq!(repo.get_setting("after").unwrap().as_deref(), Some("ok"));
    // read_transaction is re-entrant too.
    let value = repo
        .read_transaction(|tx| tx.read_transaction(|inner| inner.get_setting("after")))
        .unwrap();
    assert_eq!(value.as_deref(), Some("ok"));
}

#[test]
fn concurrent_repo_waits_for_write_lock_via_busy_timeout() {
    let dir = TempDir::new("busy");
    let repo = Repo::open_paths(&dir.db_path(), dir.path(), "").unwrap();
    let second = Repo::open_paths(&dir.db_path(), dir.path(), "").unwrap();
    let shared = Arc::new(repo);
    let worker = Arc::clone(&shared);
    let (started_tx, started_rx) = std::sync::mpsc::channel::<()>();
    let handle = std::thread::spawn(move || {
        worker
            .transaction(|tx| {
                tx.set_setting("held", "1")?;
                started_tx.send(()).unwrap();
                std::thread::sleep(Duration::from_millis(200));
                Ok(())
            })
            .unwrap();
    });
    started_rx.recv().unwrap();
    // Second connection must wait instead of failing SQLITE_BUSY.
    second.set_setting("waited", "1").unwrap();
    handle.join().unwrap();
    assert_eq!(second.get_setting("held").unwrap().as_deref(), Some("1"));
    assert_eq!(second.get_setting("waited").unwrap().as_deref(), Some("1"));
}

#[test]
fn settings_defaults_strict_int_and_unknown_cleanup() {
    let repo = open_mem();
    assert_eq!(
        repo.get_setting("rotation_strategy").unwrap().as_deref(),
        Some("round-robin")
    );
    assert_eq!(
        repo.get_setting("log_retention_days").unwrap().as_deref(),
        Some("3")
    );
    assert_eq!(repo.get_setting("nope").unwrap(), None);
    assert!(!repo.get_bool("auto_sync_models").unwrap());
    repo.set_setting("auto_sync_models", "true").unwrap();
    assert!(repo.get_bool("auto_sync_models").unwrap());
    assert_eq!(repo.get_int("max_retries", 0).unwrap(), 3);
    repo.set_setting("max_retries", "5abc").unwrap();
    assert_eq!(repo.get_int("max_retries", 7).unwrap(), 7);
    repo.set_setting("max_retries", "  -12  ").unwrap();
    assert_eq!(repo.get_int("max_retries", 7).unwrap(), -12);
    repo.set_setting("max_retries", "99999999999999999999")
        .unwrap();
    assert_eq!(repo.get_int("max_retries", 7).unwrap(), 7);
    repo.set_setting("max_retries", "4").unwrap();
    let all = repo.all_settings().unwrap();
    assert_eq!(all.get("max_retries").map(String::as_str), Some("4"));
    assert_eq!(
        all.get("rotation_strategy").map(String::as_str),
        Some("round-robin")
    );
    repo.set_setting("log_store_bodies", "1").unwrap();
    assert_eq!(repo.delete_unknown_settings().unwrap(), 1);
    assert_eq!(repo.get_setting("log_store_bodies").unwrap(), None);
    assert_eq!(
        repo.get_setting("max_retries").unwrap().as_deref(),
        Some("4")
    );
    repo.set_setting("custom_keep", "1").unwrap();
    let known: HashSet<String> = ["max_retries".to_string(), "auto_sync_models".to_string()]
        .into_iter()
        .collect();
    assert_eq!(repo.delete_unknown_settings_with(&known).unwrap(), 1);
    assert_eq!(repo.get_setting("custom_keep").unwrap(), None);
    assert_eq!(
        repo.get_setting("max_retries").unwrap().as_deref(),
        Some("4")
    );
    assert_eq!(repo.get_schema_meta("marker").unwrap(), None);
    repo.set_schema_meta("marker", "1").unwrap();
    repo.set_schema_meta("marker", "2").unwrap();
    assert_eq!(
        repo.get_schema_meta("marker").unwrap().as_deref(),
        Some("2")
    );
}

#[test]
fn restore_snapshot_keeps_dashboard_password_and_roundtrips() {
    let repo = open_mem();
    repo.set_setting("dashboard_password_hash", "hash-current")
        .unwrap();
    let provider = repo
        .create_provider(&NewProvider::new("P", "https://p", "sk"))
        .unwrap();
    let mut upsert = ModelUpsert::new("m1");
    upsert.name = Some("Model".to_string());
    upsert.provider_id = Some(Some(provider.id.clone()));
    let model = repo.upsert_model(&upsert, None).unwrap().row;
    let limits = ApiKeyLimitsInput {
        rate_limit_rpm: Some(60),
        allowed_models: Some(vec!["m1".to_string()]),
        expires_at: Some(Some(9_999_999_999_999)),
        ..Default::default()
    };
    let key = repo.create_api_key("key", &limits).unwrap().row;
    let mut log = log_row("l1", 1_700_000_000_000);
    log.key_id = Some(key.id.clone());
    log.total_tokens = 5;
    repo.insert_log(&log).unwrap();
    assert_eq!(
        repo.get_api_key_usage(&key.id, "day:2023-11-14")
            .unwrap()
            .requests,
        1
    );

    // Omitting the hash keeps the current credential; usage is cleared.
    let counts = repo.restore_snapshot(&SnapshotData::default()).unwrap();
    assert_eq!(counts.settings, 1);
    assert_eq!(
        repo.get_setting("dashboard_password_hash")
            .unwrap()
            .as_deref(),
        Some("hash-current")
    );
    assert_eq!(
        repo.get_api_key_usage(&key.id, "day:2023-11-14")
            .unwrap()
            .requests,
        0
    );
    assert!(repo.list_providers().unwrap().is_empty());
    // An explicit empty hash also keeps it.
    let mut settings = BTreeMap::new();
    settings.insert("dashboard_password_hash".to_string(), String::new());
    settings.insert("rotation_strategy".to_string(), "random".to_string());
    let data = SnapshotData {
        settings,
        providers: vec![provider.clone()],
        models: vec![model.clone()],
        api_keys: vec![key.clone()],
    };
    let counts = repo.restore_snapshot(&data).unwrap();
    assert_eq!(counts.settings, 2);
    assert_eq!(counts.providers, 1);
    assert_eq!(counts.models, 1);
    assert_eq!(counts.api_keys, 1);
    assert_eq!(
        repo.get_setting("dashboard_password_hash")
            .unwrap()
            .as_deref(),
        Some("hash-current")
    );
    assert_eq!(
        repo.get_setting("rotation_strategy").unwrap().as_deref(),
        Some("random")
    );
    assert_eq!(repo.get_provider(&provider.id).unwrap().unwrap().name, "P");
    assert_eq!(repo.get_model("m1").unwrap().unwrap().name, "Model");
    let restored_key = repo.get_api_key(&key.id).unwrap().unwrap();
    assert_eq!(restored_key.rate_limit_rpm, 60);
    assert_eq!(restored_key.allowed_models, vec!["m1".to_string()]);
    assert_eq!(restored_key.expires_at, Some(9_999_999_999_999));
    // Explicit hash installs.
    let mut settings = BTreeMap::new();
    settings.insert(
        "dashboard_password_hash".to_string(),
        "hash-new".to_string(),
    );
    repo.restore_snapshot(&SnapshotData {
        settings,
        ..SnapshotData::default()
    })
    .unwrap();
    assert_eq!(
        repo.get_setting("dashboard_password_hash")
            .unwrap()
            .as_deref(),
        Some("hash-new")
    );
}

#[test]
fn providers_crud_patch_nullable_fields_and_delete_cascade() {
    let repo = open_mem();
    let mut input = NewProvider::new("One", "https://one", "sk-one");
    input.id = Some("  p1  ".to_string());
    input.priority = Some(20);
    input.headers = Some(BTreeMap::from([("X-A".to_string(), "1".to_string())]));
    input.model_aliases = Some(BTreeMap::from([("a".to_string(), "b".to_string())]));
    let p1 = repo.create_provider(&input).unwrap();
    assert_eq!(p1.id, "p1");
    assert_eq!(p1.status, ProviderStatus::Unknown);
    assert_eq!(p1.priority, 20);
    assert_eq!(p1.weight, 1);
    assert_eq!(p1.headers.get("X-A").map(String::as_str), Some("1"));
    let p2 = repo
        .create_provider(&NewProvider::new("Two", "https://two", "sk-two"))
        .unwrap();
    assert_eq!(p2.priority, 100);
    let list = repo.list_providers().unwrap();
    assert_eq!(
        list.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(),
        vec!["p1", p2.id.as_str()]
    );

    let updated = repo
        .update_provider(
            "p1",
            &ProviderPatch {
                name: Some("Renamed".to_string()),
                enabled: Some(false),
                cooldown_until: Some(Some(123)),
                last_error: Some(Some("err".to_string())),
                ..ProviderPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(updated.name, "Renamed");
    assert!(!updated.enabled);
    assert_eq!(updated.cooldown_until, Some(123));
    assert_eq!(updated.last_error.as_deref(), Some("err"));
    assert_eq!(updated.headers.get("X-A").map(String::as_str), Some("1"));
    let cleared = repo
        .update_provider(
            "p1",
            &ProviderPatch {
                cooldown_until: Some(None),
                last_error: Some(None),
                ..ProviderPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(cleared.cooldown_until, None);
    assert_eq!(cleared.last_error, None);
    assert!(repo
        .update_provider("missing", &ProviderPatch::default())
        .unwrap()
        .is_none());

    // Sync models go with the provider; manual rows survive with provider_id cleared.
    let mut sync_input = ModelUpsert::new("sync-model");
    sync_input.provider_id = Some(Some("p1".to_string()));
    sync_input.source = Some(ModelSource::Sync);
    repo.upsert_model(&sync_input, None).unwrap();
    let mut manual_input = ModelUpsert::new("manual-model");
    manual_input.provider_id = Some(Some("p1".to_string()));
    repo.upsert_model(&manual_input, None).unwrap();
    let removed = repo.delete_provider_with_models("p1").unwrap();
    assert!(removed.deleted);
    assert_eq!(removed.models_removed, 1);
    assert!(repo.get_provider("p1").unwrap().is_none());
    assert!(repo.get_model("sync-model").unwrap().is_none());
    let manual = repo.get_model("manual-model").unwrap().unwrap();
    assert_eq!(manual.provider_id, None);
    assert!(!repo.delete_provider("missing").unwrap());
    // Standalone helper also clears manual references.
    let mut manual_input = ModelUpsert::new("manual-2");
    manual_input.provider_id = Some(Some("p2".to_string()));
    repo.upsert_model(&manual_input, None).unwrap();
    assert_eq!(repo.delete_models_by_provider("p2").unwrap(), 0);
    assert_eq!(
        repo.get_model("manual-2").unwrap().unwrap().provider_id,
        None
    );
}

#[test]
fn provider_cooldowns_are_monotonic_and_success_reports_transitions() {
    let repo = open_mem();
    let provider = repo
        .create_provider(&NewProvider::new("P", "https://p", "sk"))
        .unwrap();
    let id = provider.id.clone();
    assert!(!repo.record_provider_success("missing", 10).unwrap());
    assert!(repo.record_provider_success(&id, 100).unwrap());
    assert!(!repo.record_provider_success(&id, 100).unwrap());
    let p = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(p.status, ProviderStatus::Ok);
    assert_eq!(p.success_count, 2);
    assert_eq!(p.last_latency_ms, Some(100));

    // 500 -> cooldown status, long cooldown, error truncated to 500 chars.
    repo.record_provider_failure(&id, Some(500), &"x".repeat(600), 60_000)
        .unwrap();
    let first = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(first.status, ProviderStatus::Cooldown);
    assert_eq!(first.failure_count, 1);
    assert_eq!(first.last_error.as_deref().map(str::len), Some(500));
    let deadline = first.cooldown_until.unwrap();
    assert!(deadline > now_ms());

    // A shorter failure must not lower the active deadline; status still updates.
    repo.record_provider_failure(&id, Some(408), "short", 1_000)
        .unwrap();
    let second = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(second.cooldown_until, Some(deadline));
    assert_eq!(second.status, ProviderStatus::Error);
    assert_eq!(second.failure_count, 2);

    // A non-cooling failure clears only a lapsed deadline (none here) and keeps the active one.
    repo.record_provider_failure(&id, Some(400), "bad request", 60_000)
        .unwrap();
    let third = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(third.cooldown_until, Some(deadline));
    assert_eq!(third.status, ProviderStatus::Error);
    assert_eq!(third.failure_count, 3);

    // Success does not erase an active cooldown.
    assert!(!repo.record_provider_success(&id, 50).unwrap());
    let fourth = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(fourth.cooldown_until, Some(deadline));
    assert_eq!(fourth.status, ProviderStatus::Error);
    assert_eq!(fourth.success_count, 3);

    // Lapsed cooldown is only cleared by a probe while still lapsed.
    assert!(!repo
        .clear_lapsed_provider_cooldown(&id, deadline - 1)
        .unwrap());
    assert!(repo.clear_lapsed_provider_cooldown(&id, deadline).unwrap());
    let fifth = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(fifth.status, ProviderStatus::Ok);
    assert_eq!(fifth.cooldown_until, None);
    assert_eq!(fifth.last_error, None);
    assert!(!repo
        .clear_lapsed_provider_cooldown(&id, deadline + 1)
        .unwrap());

    // Network failures (None) cool down with error status.
    repo.record_provider_failure(&id, None, "network", 5_000)
        .unwrap();
    let sixth = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(sixth.status, ProviderStatus::Error);
    assert!(sixth.cooldown_until.unwrap() > now_ms());
    // A shorter failure keeps the active deadline; clear it before testing cooldownMs <= 0.
    repo.record_provider_failure(&id, Some(429), "rate limited", 0)
        .unwrap();
    let kept = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(kept.cooldown_until, sixth.cooldown_until);
    repo.update_provider(
        &id,
        &ProviderPatch {
            cooldown_until: Some(None),
            ..ProviderPatch::default()
        },
    )
    .unwrap()
    .unwrap();
    // CooldownMs <= 0 pins to now only when nothing is active.
    repo.record_provider_failure(&id, Some(429), "rate limited", 0)
        .unwrap();
    let seventh = repo.get_provider(&id).unwrap().unwrap();
    assert_eq!(seventh.status, ProviderStatus::Cooldown);
    assert!(seventh.cooldown_until.unwrap() <= now_ms());
    // After it lapses, a success recovers and reports the transition.
    assert!(repo.record_provider_success(&id, 10).unwrap());
    assert_eq!(
        repo.get_provider(&id).unwrap().unwrap().status,
        ProviderStatus::Ok
    );
}

#[test]
fn models_upsert_known_update_and_bulk_helpers() {
    let repo = open_mem();
    let mut input = ModelUpsert::new("m1");
    let created = repo.upsert_model(&input, None).unwrap();
    assert!(created.created);
    assert_eq!(created.row.name, "m1");
    assert_eq!(created.row.source, ModelSource::Manual);
    assert!(created.row.enabled);
    assert_eq!(created.row.capabilities, ModelCapabilities::default());
    assert_eq!(created.row.reasoning, ModelReasoning::default());
    assert_eq!(created.row.provider_id, None);
    let created_at = created.row.created_at;

    input.name = Some("Renamed".to_string());
    input.provider_id = Some(Some("p".to_string()));
    input.context_length = Some(Some(128_000));
    input.enabled = Some(false);
    input.source = Some(ModelSource::Sync);
    let updated = repo.upsert_model(&input, None).unwrap();
    assert!(!updated.created);
    assert_eq!(updated.row.name, "Renamed");
    assert_eq!(updated.row.provider_id.as_deref(), Some("p"));
    assert_eq!(updated.row.context_length, Some(128_000));
    assert!(!updated.row.enabled);
    assert_eq!(updated.row.source, ModelSource::Sync);
    assert_eq!(updated.row.created_at, created_at);
    assert!(updated.row.updated_at >= created_at);
    // Explicit null clears provider/context.
    let mut clear = ModelUpsert::new("m1");
    clear.provider_id = Some(None);
    clear.context_length = Some(None);
    let cleared = repo.upsert_model(&clear, None).unwrap();
    assert_eq!(cleared.row.provider_id, None);
    assert_eq!(cleared.row.context_length, None);
    assert_eq!(cleared.row.name, "Renamed");
    // Known row avoids the lookup but yields the same shape.
    let known = cleared.row.clone();
    let mut patch = ModelUpsert::new("m1");
    patch.name = Some("Known".to_string());
    let result = repo.upsert_model(&patch, Some(&known)).unwrap();
    assert!(!result.created);
    assert_eq!(result.row.name, "Known");
    assert_eq!(repo.get_model("m1").unwrap().unwrap().name, "Known");

    let patched = repo
        .update_model(
            "m1",
            &ModelPatch {
                enabled: Some(true),
                max_output_tokens: Some(Some(4096)),
                capabilities: Some(ModelCapabilities {
                    tools: false,
                    input: vec!["text".to_string(), "image".to_string()],
                    output: vec!["text".to_string()],
                    temperature: false,
                }),
                ..ModelPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert!(patched.enabled);
    assert_eq!(patched.max_output_tokens, Some(4096));
    assert!(!patched.capabilities.tools);
    assert_eq!(
        patched.capabilities.input,
        vec!["text".to_string(), "image".to_string()]
    );
    let cleared = repo
        .update_model(
            "m1",
            &ModelPatch {
                max_output_tokens: Some(None),
                ..ModelPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(cleared.max_output_tokens, None);
    assert!(repo
        .update_model("missing", &ModelPatch::default())
        .unwrap()
        .is_none());

    for id in ["m2", "m3"] {
        repo.upsert_model(&ModelUpsert::new(id), None).unwrap();
    }
    assert_eq!(repo.count_models().unwrap(), 3);
    assert_eq!(repo.count_enabled_models().unwrap(), 3);
    assert!(repo.has_enabled_model().unwrap());
    assert_eq!(
        repo.set_models_enabled(&["m2".to_string(), "m3".to_string()], false)
            .unwrap(),
        2
    );
    assert_eq!(repo.count_enabled_models().unwrap(), 1);
    assert_eq!(repo.enabled_model_ids().unwrap(), vec!["m1".to_string()]);
    assert_eq!(repo.set_models_enabled(&[], true).unwrap(), 0);
    assert_eq!(
        repo.delete_models(&["m2".to_string(), "missing".to_string()])
            .unwrap(),
        1
    );
    assert_eq!(repo.delete_models(&[]).unwrap(), 0);
    assert!(repo.delete_model("m3").unwrap());
    assert!(!repo.delete_model("m3").unwrap());
    assert_eq!(repo.delete_all_models().unwrap(), 1);
    assert!(!repo.has_enabled_model().unwrap());
}

#[test]
fn malformed_model_json_falls_back_to_defaults() {
    let repo = open_mem();
    repo.upsert_model(&ModelUpsert::new("m1"), None).unwrap();
    repo.with_connection(|conn| {
        conn.execute(r#"UPDATE models SET capabilities = 'not json', reasoning = '{"supported":"yes"}' WHERE id = 'm1'"#, [])?;
        Ok(())
    })
    .unwrap();
    let row = repo.get_model("m1").unwrap().unwrap();
    assert_eq!(row.capabilities, ModelCapabilities::default());
    assert_eq!(row.reasoning, ModelReasoning::default());
    repo.with_connection(|conn| {
        conn.execute(
            r#"UPDATE models SET capabilities = '{"tools":false}' WHERE id = 'm1'"#,
            [],
        )?;
        Ok(())
    })
    .unwrap();
    let row = repo.get_model("m1").unwrap().unwrap();
    assert!(!row.capabilities.tools);
    assert_eq!(row.capabilities.input, vec!["text".to_string()]);
    assert!(row.capabilities.temperature);
}

#[test]
fn api_keys_limits_rotation_expiry_usage_and_malformed_allowlists() {
    let repo = open_mem();
    let created = repo
        .create_api_key("laptop", &ApiKeyLimitsInput::default())
        .unwrap();
    assert_eq!(created.row.rate_limit_rpm, 0);
    assert!(created.row.allowed_models.is_empty());
    assert_eq!(created.row.key_prefix, created.plaintext[..8]);
    assert_eq!(
        created.row.key_suffix,
        &created.plaintext[created.plaintext.len() - 4..]
    );
    assert_eq!(
        repo.find_api_key_by_plaintext(&created.plaintext)
            .unwrap()
            .unwrap()
            .id,
        created.row.id
    );
    assert!(repo.find_api_key_by_plaintext("wrong").unwrap().is_none());
    assert_eq!(repo.list_api_keys().unwrap()[0].id, created.row.id);

    let awkward = vec![r#"weird"model"#.to_string(), r"back\slash".to_string()];
    let limits = ApiKeyLimitsInput {
        rate_limit_rpm: Some(60),
        allowed_models: Some(awkward.clone()),
        expires_at: Some(Some(5_000)),
        daily_request_limit: Some(10),
        daily_token_limit: Some(1000),
        monthly_token_limit: Some(10000),
        allowed_cidrs: None,
        allowed_surfaces: None,
    };
    let limited = repo.create_api_key("phone", &limits).unwrap();
    assert_eq!(limited.row.rate_limit_rpm, 60);
    assert_eq!(limited.row.allowed_models, awkward);
    assert_eq!(limited.row.expires_at, Some(5_000));
    assert_eq!(limited.row.daily_request_limit, 10);
    assert_eq!(limited.row.daily_token_limit, 1000);
    assert_eq!(limited.row.monthly_token_limit, 10000);

    // Partial patch keeps stored values; [] clears allowlist; expiresAt null clears.
    let renamed = repo
        .update_api_key(
            &limited.row.id,
            &ApiKeyPatch {
                name: Some("renamed".to_string()),
                ..ApiKeyPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(renamed.name, "renamed");
    assert_eq!(renamed.rate_limit_rpm, 60);
    assert_eq!(renamed.allowed_models, awkward);
    let cleared = repo
        .update_api_key(
            &limited.row.id,
            &ApiKeyPatch {
                allowed_models: Some(Vec::new()),
                rate_limit_rpm: Some(0),
                expires_at: Some(None),
                ..ApiKeyPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert!(cleared.allowed_models.is_empty());
    assert_eq!(cleared.rate_limit_rpm, 0);
    assert_eq!(cleared.expires_at, None);
    let revoked = repo
        .update_api_key(
            &limited.row.id,
            &ApiKeyPatch {
                revoked: Some(true),
                enabled: Some(false),
                ..ApiKeyPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert!(revoked.revoked_at.is_some());
    assert!(!revoked.enabled);
    let unrevoked = repo
        .update_api_key(
            &limited.row.id,
            &ApiKeyPatch {
                revoked: Some(false),
                ..ApiKeyPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(unrevoked.revoked_at, None);
    assert!(repo
        .update_api_key("missing", &ApiKeyPatch::default())
        .unwrap()
        .is_none());

    // Rotation preserves identity, counters and limits.
    repo.touch_api_key(&created.row.id).unwrap();
    repo.touch_api_key(&created.row.id).unwrap();
    let replacement = "okr-ffffffffffffffffffffffffffffffff";
    let rotated = repo
        .rotate_api_key(&created.row.id, replacement)
        .unwrap()
        .unwrap();
    assert_eq!(rotated.id, created.row.id);
    assert_eq!(rotated.request_count, 2);
    assert_ne!(rotated.key_hash, created.row.key_hash);
    assert_eq!(rotated.key_prefix, "okr-ffff");
    assert_eq!(rotated.key_suffix, "ffff");
    assert!(repo
        .find_api_key_by_plaintext(&created.plaintext)
        .unwrap()
        .is_none());
    assert_eq!(
        repo.find_api_key_by_plaintext(replacement)
            .unwrap()
            .unwrap()
            .id,
        created.row.id
    );
    assert!(repo
        .rotate_api_key("missing", replacement)
        .unwrap()
        .is_none());

    // Active checks respect expiry, revocation and enablement.
    repo.update_api_key(
        &created.row.id,
        &ApiKeyPatch {
            enabled: Some(false),
            ..ApiKeyPatch::default()
        },
    )
    .unwrap();
    let active_limits = ApiKeyLimitsInput {
        expires_at: Some(Some(now_ms() + 60_000)),
        ..Default::default()
    };
    let active = repo.create_api_key("active", &active_limits).unwrap();
    assert!(repo.has_active_api_key(now_ms()).unwrap());
    assert_eq!(repo.count_active_api_keys(now_ms()).unwrap(), 1);
    assert_eq!(repo.count_api_keys().unwrap(), 3);
    assert!(!repo.has_active_api_key(now_ms() + 120_000).unwrap());
    assert_eq!(repo.count_active_api_keys(now_ms() + 120_000).unwrap(), 0);

    // Malformed / legacy allowlists degrade to no allowlist.
    repo.with_connection(|conn| {
        conn.execute(
            "INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count, created_at, allowed_models) VALUES ('k-broken', 'broken', 'h1', 'p', 's', 1, 0, 0, 'not json{')",
            [],
        )?;
        conn.execute(
            r#"INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count, created_at, allowed_models) VALUES ('k-object', 'object', 'h2', 'p', 's', 1, 0, 0, '{"model":"a"}')"#,
            [],
        )?;
        conn.execute(
            r#"INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count, created_at, allowed_models) VALUES ('k-mixed', 'mixed', 'h3', 'p', 's', 1, 0, 0, '["a/model",7,null,"b/model"]')"#,
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert!(repo
        .get_api_key("k-broken")
        .unwrap()
        .unwrap()
        .allowed_models
        .is_empty());
    assert!(repo
        .get_api_key("k-object")
        .unwrap()
        .unwrap()
        .allowed_models
        .is_empty());
    assert_eq!(
        repo.get_api_key("k-mixed").unwrap().unwrap().allowed_models,
        vec!["a/model".to_string(), "b/model".to_string()]
    );

    // Usage rollups per UTC day/month from insert_log; touch updates counters.
    let mut log = log_row("l1", 1_700_000_000_000);
    log.key_id = Some(active.row.id.clone());
    log.total_tokens = 15;
    repo.insert_log(&log).unwrap();
    let mut log2 = log_row("l2", 1_700_000_100_000);
    log2.key_id = Some(active.row.id.clone());
    log2.total_tokens = 5;
    repo.insert_log(&log2).unwrap();
    assert_eq!(
        repo.get_api_key_usage(&active.row.id, "day:2023-11-14")
            .unwrap(),
        ApiKeyUsage {
            requests: 2,
            tokens: 20
        }
    );
    assert_eq!(
        repo.get_api_key_usage(&active.row.id, "month:2023-11")
            .unwrap(),
        ApiKeyUsage {
            requests: 2,
            tokens: 20
        }
    );
    assert_eq!(
        repo.get_api_key_usage(&active.row.id, "month:2024-01")
            .unwrap(),
        ApiKeyUsage::default()
    );
    assert!(repo.delete_api_key(&active.row.id).unwrap());
    assert!(!repo.delete_api_key(&active.row.id).unwrap());
    assert_eq!(
        repo.get_api_key_usage(&active.row.id, "day:2023-11-14")
            .unwrap()
            .requests,
        0
    );
}

#[test]
fn log_queries_filters_search_literals_and_limits() {
    let repo = Repo::open_in_memory_with_fts(false).unwrap();
    assert!(!repo.log_fts());
    let now = now_ms();
    let mut l1 = log_row("l1", now - 5_000);
    l1.model = Some("a%b".to_string());
    l1.key_id = Some("k1".to_string());
    l1.key_name = Some("Key One".to_string());
    l1.provider_id = Some("p1".to_string());
    l1.provider_name = Some("Prov One".to_string());
    l1.surface = Surface::Responses;
    l1.stream = true;
    l1.error_message = Some("needle here".to_string());
    let mut l2 = log_row("l2", now - 4_000);
    l2.model = Some("axb".to_string());
    l2.ok = false;
    l2.status = 500;
    l2.error_code = Some("boom".to_string());
    let l3 = log_row("l3", now - 3_000);
    repo.insert_log(&l1).unwrap();
    repo.insert_log(&l2).unwrap();
    repo.insert_log(&l3).unwrap();

    assert_eq!(
        repo.list_logs(&LogQuery {
            since: Some(0),
            ..Default::default()
        })
        .unwrap()
        .total,
        3
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            search: Some("%".to_string()),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            search: Some("%".to_string()),
            ..Default::default()
        })
        .unwrap()
        .rows[0]
            .model
            .as_deref(),
        Some("a%b")
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            search: Some("_".to_string()),
            ..Default::default()
        })
        .unwrap()
        .total,
        0
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            search: Some("ax".to_string()),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            search: Some("needle".to_string()),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            model: Some("A%B".to_string()),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            model: Some("ax".to_string()),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            surface: Some(Surface::Responses),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            ok: Some(false),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            stream: Some(true),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            provider_id: Some("p1".to_string()),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            key_id: Some("k1".to_string()),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            since: Some(now - 4_500),
            ..Default::default()
        })
        .unwrap()
        .total,
        2
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            until: Some(now - 4_500),
            ..Default::default()
        })
        .unwrap()
        .total,
        1
    );
    // limit clamps to [1, 500]; ordering is ts DESC.
    let page = repo
        .list_logs(&LogQuery {
            limit: Some(0),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.total, 3);
    assert_eq!(page.rows[0].id, "l3");
    let page = repo
        .list_logs(&LogQuery {
            limit: Some(2),
            offset: Some(1),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(
        page.rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["l2", "l1"]
    );
    let page = repo
        .list_logs(&LogQuery {
            limit: Some(999),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page.rows.len(), 3);
    // Empty string filters are ignored.
    assert_eq!(
        repo.list_logs(&LogQuery {
            model: Some(String::new()),
            ..Default::default()
        })
        .unwrap()
        .total,
        3
    );
    assert_eq!(
        repo.list_logs(&LogQuery {
            search: Some(String::new()),
            ..Default::default()
        })
        .unwrap()
        .total,
        3
    );
    let fetched = repo.get_log("l1").unwrap().unwrap();
    assert_eq!(fetched.surface, Surface::Responses);
    assert_eq!(fetched.key_name.as_deref(), Some("Key One"));
    assert!(repo.get_log("missing").unwrap().is_none());
}

#[test]
fn fts_search_matches_when_available_and_like_fallback_otherwise() {
    let repo = open_mem();
    let mut log = log_row("l1", now_ms());
    log.model = Some("alpha-model".to_string());
    log.error_message = Some("unique error".to_string());
    repo.insert_log(&log).unwrap();
    let by_model = repo
        .list_logs(&LogQuery {
            search: Some("alpha".to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(by_model.total, 1);
    let by_error = repo
        .list_logs(&LogQuery {
            search: Some("unique".to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(by_error.total, 1);
    let by_phrase = repo
        .list_logs(&LogQuery {
            search: Some("alpha model".to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(by_phrase.total, 1);
    let no_match = repo
        .list_logs(&LogQuery {
            search: Some("zzz".to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(no_match.total, 0);
    // Punctuation-only searches stay on the LIKE path.
    let percent = repo
        .list_logs(&LogQuery {
            search: Some("%".to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(percent.total, 0);
    // Search terms are clamped to 200 characters before matching.
    let long = "a".repeat(200);
    let mut long_log = log_row("long", now_ms());
    long_log.model = Some(long.clone());
    repo.insert_log(&long_log).unwrap();
    let clamped = repo
        .list_logs(&LogQuery {
            search: Some(format!("{long}zzz")),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(clamped.total, 1);
    let zzz = repo
        .list_logs(&LogQuery {
            search: Some("zzz".to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(zzz.total, 0);
}

#[test]
fn log_deletion_attempts_trimming_and_archive() {
    let repo = open_mem();
    let now = now_ms();
    repo.insert_log(&log_row("old-log", now - 10_000)).unwrap();
    repo.insert_attempt(&attempt_row("orphan", "old-log", now))
        .unwrap();
    repo.insert_log(&log_row("fresh-log", now)).unwrap();
    repo.insert_attempt(&attempt_row("kept", "fresh-log", now - 20_000))
        .unwrap();
    repo.insert_attempt(&attempt_row("inflight", "no-parent-yet", now))
        .unwrap();
    assert_eq!(repo.delete_logs_before(now - 5_000).unwrap(), 1);
    assert!(repo.list_attempts("old-log").unwrap().is_empty());
    assert_eq!(repo.list_attempts("fresh-log").unwrap().len(), 1);
    assert_eq!(repo.list_attempts("no-parent-yet").unwrap().len(), 1);

    // clear_logs removes attempts owned by cleared logs but keeps in-flight attempts.
    let removed = repo.clear_logs().unwrap();
    assert_eq!(removed, 1);
    assert!(repo.list_attempts("fresh-log").unwrap().is_empty());
    assert_eq!(repo.list_attempts("no-parent-yet").unwrap().len(), 1);

    // Archive moves rows before deletion; stats view includes archived rows.
    for index in 0..3 {
        let mut entry = log_row(&format!("a{index}"), 1_000 + index);
        entry.total_tokens = 10;
        repo.insert_log(&entry).unwrap();
    }
    repo.insert_log(&log_row("keep", 2_000)).unwrap();
    assert_eq!(repo.archive_logs_before(1_500).unwrap(), 3);
    // Re-archiving is INSERT OR IGNORE (0 new rows).
    assert_eq!(repo.archive_logs_before(1_500).unwrap(), 0);
    assert_eq!(repo.delete_logs_before(1_500).unwrap(), 3);
    let stats = repo.stats_overview(3_600_000, 60_000, 0).unwrap();
    // Archived rows are ancient (1970), outside the window; widen via direct query check.
    assert!(stats.totals.requests <= 1);
    let archived: i64 = repo
        .query_i64("SELECT COUNT(*) FROM request_logs_archive")
        .unwrap()
        .unwrap();
    assert_eq!(archived, 3);
    assert_eq!(repo.delete_archived_before(1_001).unwrap(), 1);
    assert_eq!(
        repo.query_i64("SELECT COUNT(*) FROM request_logs_archive")
            .unwrap()
            .unwrap(),
        2
    );

    // trim_logs_to_max_rows keeps newest by ts DESC, id DESC and cascades attempts.
    repo.clear_logs().unwrap();
    for index in 0..4 {
        repo.insert_log(&log_row(&format!("t{index}"), 10_000 + index))
            .unwrap();
        repo.insert_attempt(&attempt_row(
            &format!("att{index}"),
            &format!("t{index}"),
            10_000 + index,
        ))
        .unwrap();
    }
    assert_eq!(repo.trim_logs_to_max_rows(0).unwrap(), 0);
    assert_eq!(repo.trim_logs_to_max_rows(-5).unwrap(), 0);
    assert_eq!(repo.trim_logs_to_max_rows(2).unwrap(), 2);
    let logs = repo.list_logs(&LogQuery::default()).unwrap();
    assert_eq!(logs.total, 2);
    assert_eq!(
        logs.rows.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
        vec!["t3", "t2"]
    );
    assert_eq!(repo.list_attempts("t0").unwrap().len(), 0);
    assert_eq!(repo.list_attempts("t1").unwrap().len(), 0);
    assert_eq!(repo.list_attempts("t2").unwrap().len(), 1);
    assert_eq!(repo.list_attempts("t3").unwrap().len(), 1);
}

#[test]
fn stats_overview_totals_percentiles_series_and_breakdowns() {
    let repo = open_mem();
    let empty = repo.stats_overview(3_600_000, 60_000, 4).unwrap();
    assert_eq!(empty.totals.requests, 0);
    assert_eq!(empty.totals.success_rate, 1.0);
    assert_eq!(empty.active_requests, 4);
    assert_eq!(empty.requests_last_60s, 0);

    let now = now_ms();
    for (index, latency) in [10i64, 20, 30, 40, 50].iter().enumerate() {
        let mut entry = log_row(&format!("l{index}"), now - 1_000);
        entry.latency_ms = Some(*latency);
        entry.total_tokens = 10;
        entry.input_tokens = 4;
        entry.output_tokens = 6;
        entry.provider_id = Some("p1".to_string());
        entry.provider_name = Some("Prov".to_string());
        entry.key_id = Some("k1".to_string());
        entry.key_name = Some("Key".to_string());
        entry.surface = Surface::Chat;
        entry.stream = index == 0;
        repo.insert_log(&entry).unwrap();
    }
    let mut err = log_row("err", now - 2_000);
    err.ok = false;
    err.status = 500;
    err.error_code = Some("boom".to_string());
    err.error_message = Some("bad".to_string());
    err.model = None;
    err.provider_id = None;
    err.provider_name = Some("Prov".to_string());
    err.surface = Surface::Messages;
    repo.insert_log(&err).unwrap();
    let mut old_err = log_row("old-err", now - 120_000);
    old_err.ok = false;
    old_err.status = 500;
    repo.insert_log(&old_err).unwrap();

    let stats = repo.stats_overview(3_600_000, 60_000, 0).unwrap();
    assert_eq!(stats.totals.requests, 7);
    assert_eq!(stats.totals.ok, 5);
    assert_eq!(stats.totals.errors, 2);
    assert_eq!(stats.totals.streaming, 1);
    assert_eq!(stats.totals.tokens_in, 20);
    assert_eq!(stats.totals.tokens_out, 30);
    assert_eq!(stats.totals.tokens_total, 50);
    assert_eq!(stats.totals.p50_latency_ms, 30);
    assert_eq!(stats.totals.p95_latency_ms, 50);
    assert_eq!(stats.totals.avg_latency_ms, 30);
    assert!((stats.totals.success_rate - 5.0 / 7.0).abs() < 1e-9);
    assert_eq!(stats.requests_last_60s, 6);
    assert_eq!(stats.errors_last_60s, 1);
    assert_eq!(stats.by_surface.len(), 2);
    let chat = stats
        .by_surface
        .iter()
        .find(|s| s.surface == "chat")
        .unwrap();
    assert_eq!(chat.requests, 6);
    let messages = stats
        .by_surface
        .iter()
        .find(|s| s.surface == "messages")
        .unwrap();
    assert_eq!(messages.requests, 1);
    assert_eq!(messages.errors, 1);
    let model = stats.by_model.iter().find(|m| m.model == "m").unwrap();
    assert_eq!(model.requests, 6);
    let unknown = stats
        .by_model
        .iter()
        .find(|m| m.model == "unknown")
        .unwrap();
    assert_eq!(unknown.requests, 1);
    assert_eq!(unknown.errors, 1);
    let provider = stats
        .by_provider
        .iter()
        .find(|p| p.provider_id == "p1")
        .unwrap();
    assert_eq!(provider.provider_name, "Prov");
    assert_eq!(provider.requests, 5);
    assert_eq!(provider.avg_latency_ms, 30);
    let key = stats.by_key.iter().find(|k| k.key_id == "k1").unwrap();
    assert_eq!(key.key_name, "Key");
    assert_eq!(key.requests, 5);
    assert_eq!(key.tokens, 50);
    let status = stats.by_status.iter().find(|s| s.status == 500).unwrap();
    assert_eq!(status.requests, 2);
    assert_eq!(stats.recent_errors.len(), 2);
    assert_eq!(stats.recent_errors[0].error_code.as_deref(), Some("boom"));
    assert_eq!(stats.recent_errors[0].status, 500);
}

#[test]
fn stats_window_aligns_to_bucket_grid_and_series_matches_totals() {
    let repo = open_mem();
    let bucket = 60_000i64;
    let mut now = now_ms();
    if now % bucket == 0 {
        std::thread::sleep(Duration::from_millis(5));
        now = now_ms();
    }
    let window = 3_600_000i64;
    let grid_start = ((now - window) as f64 / bucket as f64).floor() as i64 * bucket;
    let raw_start = now - window;
    // Just before the raw window start, still inside the aligned oldest bucket.
    let inside_aligned = if raw_start > grid_start {
        raw_start - 1
    } else {
        grid_start
    };
    repo.insert_log(&log_row("in-window", now - 1_000)).unwrap();
    repo.insert_log(&log_row("in-aligned-bucket", inside_aligned))
        .unwrap();
    repo.insert_log(&log_row("out-of-window", grid_start - 1))
        .unwrap();
    let stats = repo.stats_overview(window, bucket, 0).unwrap();
    assert_eq!(stats.totals.requests, 2);
    assert_eq!(
        stats.series.iter().map(|p| p.requests).collect::<Vec<_>>(),
        vec![1, 1]
    );
    assert_eq!(stats.series[0].t, grid_start);
    assert!(stats.series.iter().all(|p| p.t % bucket == 0));
    assert_eq!(
        stats.series.iter().map(|p| p.requests).sum::<i64>(),
        stats.totals.requests
    );
}

#[test]
fn stats_include_archived_rows_after_raw_retention() {
    let repo = open_mem();
    let now = now_ms();
    let mut old = log_row("archived", now - 10_000);
    old.total_tokens = 25;
    repo.insert_log(&old).unwrap();
    assert_eq!(repo.archive_logs_before(now).unwrap(), 1);
    assert_eq!(repo.delete_logs_before(now).unwrap(), 1);
    let stats = repo.stats_overview(3_600_000, 60_000, 0).unwrap();
    assert_eq!(stats.totals.requests, 1);
    assert_eq!(stats.totals.tokens_total, 25);
    assert_eq!(
        repo.recent_counts(60_000).unwrap(),
        RecentCounts {
            requests: 1,
            errors: 0
        }
    );
}

#[test]
fn recent_counts_and_audit_queries() {
    let repo = open_mem();
    let now = now_ms();
    repo.insert_log(&log_row("ok", now - 1_000)).unwrap();
    let mut err = log_row("err", now - 2_000);
    err.ok = false;
    repo.insert_log(&err).unwrap();
    let mut old = log_row("old", now - 120_000);
    old.ok = false;
    repo.insert_log(&old).unwrap();
    assert_eq!(
        repo.recent_counts(60_000).unwrap(),
        RecentCounts {
            requests: 2,
            errors: 1
        }
    );

    repo.audit("dashboard", "a", None, None).unwrap();
    repo.audit("dashboard", "b", None, None).unwrap();
    assert_eq!(repo.delete_audit_before(now - 60_000).unwrap(), 0);
    assert_eq!(repo.delete_audit_before(now + 1_000).unwrap(), 2);
    assert!(repo.list_audit(100).unwrap().is_empty());

    repo.audit("session:a", "provider.create", Some("p1"), Some("one"))
        .unwrap();
    repo.audit("session:a", "provider.update", Some("p2"), Some("two"))
        .unwrap();
    repo.audit("session:b", "key.create", Some("k1"), Some("three"))
        .unwrap();
    let page = repo
        .list_audit_page(&AuditQuery {
            limit: Some(10),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page.total, 3);
    assert_eq!(page.rows.len(), 3);
    let provider = repo
        .list_audit_page(&AuditQuery {
            action: Some("provider.".to_string()),
            limit: Some(10),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(provider.total, 2);
    assert!(provider
        .rows
        .iter()
        .all(|row| row.action.starts_with("provider.")));
    let actor = repo
        .list_audit_page(&AuditQuery {
            actor: Some("session:a".to_string()),
            limit: Some(10),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(actor.total, 2);
    let paged = repo
        .list_audit_page(&AuditQuery {
            limit: Some(1),
            offset: Some(1),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(paged.total, 3);
    assert_eq!(paged.rows.len(), 1);
    let literal = repo
        .list_audit_page(&AuditQuery {
            action: Some("pro%".to_string()),
            limit: Some(10),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(literal.total, 0);
    let since = repo
        .list_audit_page(&AuditQuery {
            since: Some(now + 10_000),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(since.total, 0);
    let upper = repo
        .list_audit_page_max(
            &AuditQuery {
                limit: Some(100),
                ..Default::default()
            },
            1,
        )
        .unwrap();
    assert_eq!(upper.rows.len(), 1);

    // Action prefix helper: newest first, literal prefix.
    repo.delete_audit_before(now + 1_000).unwrap();
    for action in [
        "provider.create",
        "model.sync",
        "provider.update",
        "provider.delete",
    ] {
        repo.audit("dashboard", action, None, None).unwrap();
        std::thread::sleep(Duration::from_millis(2));
    }
    assert_eq!(
        repo.list_audit_by_action_prefix("provider", 2)
            .unwrap()
            .iter()
            .map(|row| row.action.as_str())
            .collect::<Vec<_>>(),
        vec!["provider.delete", "provider.update"]
    );
    assert!(repo
        .list_audit_by_action_prefix("pro%", 100)
        .unwrap()
        .is_empty());
    assert!(repo
        .list_audit_by_action_prefix("nothing", 100)
        .unwrap()
        .is_empty());

    let counts = repo.table_counts().unwrap();
    assert_eq!(counts.audit_logs, 4);
    assert_eq!(counts.request_logs, 3);
    assert_eq!(counts.providers, 0);
    assert_eq!(counts.as_map().get("api_keys"), Some(&0));
}

#[test]
fn sessions_lifecycle_purge_and_counts() {
    let repo = open_mem();
    for index in 0..60 {
        repo.create_session(&NewSession {
            id: format!("s{index}"),
            ttl_ms: 60_000,
            client_ip: None,
            user_agent: None,
        })
        .unwrap();
    }
    assert_eq!(repo.list_sessions().unwrap().len(), 50);
    assert_eq!(repo.delete_other_sessions(Some("s0")).unwrap(), 59);
    assert!(repo.get_session("s0").unwrap().is_some());
    assert_eq!(repo.list_sessions().unwrap().len(), 1);
    assert_eq!(repo.delete_other_sessions(None).unwrap(), 1);
    assert!(repo.list_sessions().unwrap().is_empty());

    let boundary = repo
        .create_session(&NewSession {
            id: "boundary".to_string(),
            ttl_ms: 0,
            client_ip: Some("127.0.0.1".to_string()),
            user_agent: Some("ua".to_string()),
        })
        .unwrap();
    assert_eq!(boundary.expires_at, boundary.created_at);
    repo.create_session(&NewSession {
        id: "live".to_string(),
        ttl_ms: 60_000,
        client_ip: None,
        user_agent: None,
    })
    .unwrap();
    assert_eq!(repo.count_active_sessions(now_ms()).unwrap(), 1);
    repo.purge_expired_sessions().unwrap();
    assert!(repo.get_session("boundary").unwrap().is_none());
    assert!(repo.get_session("live").unwrap().is_some());
    let before = repo.get_session("live").unwrap().unwrap().last_seen_at;
    std::thread::sleep(Duration::from_millis(2));
    repo.touch_session("live").unwrap();
    assert!(repo.get_session("live").unwrap().unwrap().last_seen_at >= before);
    repo.delete_session("live").unwrap();
    assert!(repo.get_session("live").unwrap().is_none());
    repo.create_session(&NewSession {
        id: "all".to_string(),
        ttl_ms: 60_000,
        client_ip: None,
        user_agent: None,
    })
    .unwrap();
    repo.delete_all_sessions().unwrap();
    assert!(repo.list_sessions().unwrap().is_empty());
}

#[test]
fn raw_helpers_and_wal_checkpoint_work() {
    let (dir, repo) = open_temp("raw");
    assert_eq!(repo.query_i64("SELECT 42").unwrap(), Some(42));
    assert_eq!(repo.query_i64("SELECT NULL").unwrap(), None);
    assert!(repo.table_exists("settings").unwrap());
    assert!(!repo.table_exists("nope").unwrap());
    repo.optimize().unwrap();
    let checkpoint = repo.wal_checkpoint_truncate().unwrap();
    assert_eq!(checkpoint.busy, 0);
    repo.with_connection(|conn| {
        conn.execute(
            "INSERT INTO schema_meta (key, value) VALUES ('raw', '1')",
            [],
        )?;
        Ok(())
    })
    .unwrap();
    assert_eq!(repo.get_schema_meta("raw").unwrap().as_deref(), Some("1"));
    let _ = dir;
}

#[test]
fn oracle_fixture_is_readable_and_writable_in_a_copy() {
    let source_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../tests/fixtures/oracle-data");
    let source_db = source_dir.join("opencode-router.db");
    assert!(
        source_db.exists(),
        "missing oracle fixture at {}",
        source_db.display()
    );
    let dir = TempDir::new("oracle");
    let db_copy = dir.db_path();
    std::fs::copy(&source_db, &db_copy).unwrap();
    let source_secret = source_dir.join(".secret");
    if source_secret.exists() {
        std::fs::copy(&source_secret, dir.path().join(".secret")).unwrap();
    }
    let repo = Repo::open_paths(&db_copy, dir.path(), "").unwrap();
    assert_eq!(repo.user_version().unwrap(), 6);
    if source_secret.exists() {
        assert_eq!(repo.secret(), "oracle-secret");
    }
    let provider = repo.get_provider("p-oracle").unwrap().unwrap();
    assert_eq!(provider.name, "Oracle Provider");
    assert_eq!(provider.base_url, "https://api.example.com/v1");
    assert_eq!(provider.api_key, "sk-oracle-secret-key-123456");
    assert_eq!(provider.priority, 10);
    assert_eq!(provider.status, ProviderStatus::Ok);
    assert_eq!(provider.success_count, 1);
    assert_eq!(provider.last_latency_ms, Some(42));
    assert_eq!(provider.last_checked_at, Some(1_798_597_791_308));
    assert!(provider.headers.is_empty());
    assert_eq!(provider.weight, 1);

    let models = repo.list_models().unwrap();
    assert_eq!(models.len(), 1);
    let model = &models[0];
    assert_eq!(model.id, "oracle/model-1");
    assert_eq!(model.name, "Model One");
    assert_eq!(model.provider_id.as_deref(), Some("p-oracle"));
    assert_eq!(model.source, ModelSource::Sync);
    assert!(model.capabilities.tools);
    assert_eq!(
        model.capabilities.input,
        vec!["text".to_string(), "image".to_string()]
    );
    assert!(model.reasoning.supported);
    assert_eq!(
        model.reasoning.efforts,
        vec!["low".to_string(), "high".to_string()]
    );
    assert_eq!(model.reasoning.default_effort.as_deref(), Some("low"));

    let keys = repo.list_api_keys().unwrap();
    assert_eq!(keys.len(), 1);
    let key = &keys[0];
    assert_eq!(key.name, "Oracle Key");
    assert_eq!(key.key_prefix, "okr-f942");
    assert_eq!(key.key_suffix, "d7b9");
    assert_eq!(key.rate_limit_rpm, 60);
    assert_eq!(key.allowed_models, vec!["oracle/model-1".to_string()]);
    assert_eq!(key.expires_at, None);

    let log = repo.get_log("log-oracle-1").unwrap().unwrap();
    assert_eq!(log.ts, 1_700_000_000_000);
    assert_eq!(log.key_id.as_deref(), Some(key.id.as_str()));
    assert_eq!(log.model.as_deref(), Some("oracle/model-1"));
    assert_eq!(log.surface, Surface::Chat);
    assert_eq!(log.status, 200);
    assert!(log.ok);
    assert_eq!(log.latency_ms, Some(123));
    assert_eq!(log.input_tokens, 10);
    assert_eq!(log.output_tokens, 5);
    assert_eq!(log.total_tokens, 15);
    assert_eq!(log.client_ip.as_deref(), Some("127.0.0.1"));
    assert_eq!(log.upstream_request_id.as_deref(), Some("up-oracle-1"));
    assert_eq!(
        repo.get_api_key_usage(&key.id, "day:2023-11-14").unwrap(),
        ApiKeyUsage {
            requests: 1,
            tokens: 15
        }
    );
    assert_eq!(
        repo.get_api_key_usage(&key.id, "month:2023-11").unwrap(),
        ApiKeyUsage {
            requests: 1,
            tokens: 15
        }
    );

    let session = repo.get_session("oracle-session-1").unwrap().unwrap();
    assert_eq!(session.client_ip.as_deref(), Some("127.0.0.1"));
    assert_eq!(session.expires_at, 1_798_598_391_308);
    let audit = repo.list_audit(100).unwrap();
    assert_eq!(audit.len(), 2);
    assert!(audit.iter().any(|row| row.action == "oracle.seed"));
    assert_eq!(
        repo.get_setting("dashboard_password_hash")
            .unwrap()
            .as_deref()
            .map(|v| v.starts_with("scrypt$")),
        Some(true)
    );
    assert!(repo.list_attempts("log-oracle-1").unwrap().is_empty());
    let counts = repo.table_counts().unwrap();
    assert_eq!(counts.providers, 1);
    assert_eq!(counts.models, 1);
    assert_eq!(counts.api_keys, 1);
    assert_eq!(counts.request_logs, 1);
    assert_eq!(counts.sessions, 1);
    assert_eq!(counts.audit_logs, 2);

    // Writes to the copy work and the source fixture is untouched.
    repo.set_setting("rotation_strategy", "random").unwrap();
    let mut new_log = log_row("log-copy", now_ms());
    new_log.key_id = Some(key.id.clone());
    new_log.total_tokens = 3;
    repo.insert_log(&new_log).unwrap();
    assert_eq!(
        repo.get_api_key_usage(&key.id, "day:2023-11-14")
            .unwrap()
            .requests,
        1
    );
    let original = Connection::open(&source_db).unwrap();
    let count: i64 = original
        .query_row("SELECT COUNT(*) FROM request_logs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
}

#[test]
fn archive_preserves_upstream_id_and_union_view_dedupes() {
    let repo = Repo::open_in_memory().unwrap();
    let mut entry = log_row("arch-up", 1_000);
    entry.upstream_request_id = Some("up-123".to_string());
    repo.insert_log(&entry).unwrap();
    assert_eq!(repo.archive_logs_before(2_000).unwrap(), 1);
    let archived = repo.get_log("arch-up").unwrap().unwrap();
    assert_eq!(archived.upstream_request_id.as_deref(), Some("up-123"));
    let view_id: Option<String> = repo
        .with_connection(|conn| {
            conn.query_row(
                "SELECT upstream_request_id FROM request_logs_all WHERE id = 'arch-up'",
                [],
                |row| row.get(0),
            )
            .map_err(Into::into)
        })
        .unwrap();
    assert_eq!(view_id.as_deref(), Some("up-123"));
    let duplicates: i64 = repo
        .query_i64("SELECT COUNT(*) FROM request_logs_all WHERE id = 'arch-up'")
        .unwrap()
        .unwrap();
    assert_eq!(duplicates, 1);
}

#[test]
fn api_key_restrictions_round_trip_and_patch() {
    let repo = Repo::open_in_memory().unwrap();
    let limits = ApiKeyLimitsInput {
        allowed_cidrs: Some(vec!["10.0.0.0/8".to_string()]),
        allowed_surfaces: Some(vec!["chat".to_string()]),
        ..ApiKeyLimitsInput::default()
    };
    let created = repo.create_api_key("restricted", &limits).unwrap();
    assert_eq!(created.row.allowed_cidrs, vec!["10.0.0.0/8"]);
    assert_eq!(created.row.allowed_surfaces, vec!["chat"]);
    let patched = repo
        .update_api_key(
            &created.row.id,
            &ApiKeyPatch {
                allowed_surfaces: Some(vec!["models".to_string()]),
                ..ApiKeyPatch::default()
            },
        )
        .unwrap()
        .unwrap();
    assert_eq!(patched.allowed_cidrs, vec!["10.0.0.0/8"]);
    assert_eq!(patched.allowed_surfaces, vec!["models"]);
}
