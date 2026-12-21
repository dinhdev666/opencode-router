/**
 * SQLite schema. Executed idempotently on boot.
 */

/**
 * Schema generation recorded in `PRAGMA user_version`. Bump it whenever a migration
 * changes the shape of the database, so `/admin/api/diagnostics` can tell an operator
 * that the data file was written by a different build.
 *
 * It is stamped by `openDatabase` (not by `SCHEMA_SQL`) because writing the header needs
 * the database write lock: keeping the boot script lock-free when the file is already
 * initialized lets a second process apply it while another holds a transaction.
 *
 * Generation 3 adds the per-key request budget (`rate_limit_rpm`) and model allowlist
 * (`allowed_models`) to `api_keys`; a fresh file gets both from `CREATE TABLE` below and an
 * existing one through the `ALTER TABLE` migration in `openDatabase` (`src/db/index.ts`).
 */
export const SCHEMA_VERSION = 5;

export const SCHEMA_SQL = `
-- B-04: set before the WAL switch so lock contention during boot also waits.
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS providers (
  id              TEXT PRIMARY KEY,
  name            TEXT NOT NULL,
  base_url        TEXT NOT NULL,
  api_key         TEXT NOT NULL,
  enabled         INTEGER NOT NULL DEFAULT 1,
  priority        INTEGER NOT NULL DEFAULT 100,
  status          TEXT NOT NULL DEFAULT 'unknown',
  cooldown_until  INTEGER,
  last_error      TEXT,
  last_checked_at INTEGER,
  last_latency_ms INTEGER,
  success_count   INTEGER NOT NULL DEFAULT 0,
  failure_count   INTEGER NOT NULL DEFAULT 0,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
  ,headers        TEXT NOT NULL DEFAULT '{}'
  ,model_aliases  TEXT NOT NULL DEFAULT '{}'
  ,max_concurrency INTEGER NOT NULL DEFAULT 0
  ,weight         INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_providers_enabled ON providers (enabled, priority);

CREATE TABLE IF NOT EXISTS models (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  provider_id       TEXT,
  context_length    INTEGER,
  max_output_tokens INTEGER,
  capabilities      TEXT NOT NULL DEFAULT '{"tools":true,"input":["text"],"output":["text"],"temperature":true}',
  reasoning         TEXT NOT NULL DEFAULT '{"supported":false,"efforts":[],"defaultEffort":null}',
  enabled           INTEGER NOT NULL DEFAULT 1,
  source            TEXT NOT NULL DEFAULT 'manual',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  key_hash      TEXT NOT NULL UNIQUE,
  key_prefix    TEXT NOT NULL,
  key_suffix    TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  request_count INTEGER NOT NULL DEFAULT 0,
  last_used_at  INTEGER,
  created_at    INTEGER NOT NULL,
  revoked_at    INTEGER,
  -- C3: per-key request budget (0 = unlimited) and exact model allowlist as a JSON
  -- array (empty/invalid = every model). Existing files get both via the ALTER TABLE
  -- migration in src/db/index.ts.
  rate_limit_rpm INTEGER NOT NULL DEFAULT 0,
  allowed_models TEXT NOT NULL DEFAULT '[]',
  -- F-01: optional expiry (epoch ms); NULL means the key never expires.
  expires_at INTEGER
  ,daily_request_limit INTEGER NOT NULL DEFAULT 0
  ,daily_token_limit INTEGER NOT NULL DEFAULT 0
  ,monthly_token_limit INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_api_keys_active ON api_keys (enabled, revoked_at);

CREATE TABLE IF NOT EXISTS request_logs (
  id              TEXT PRIMARY KEY,
  ts              INTEGER NOT NULL,
  key_id          TEXT,
  key_name        TEXT,
  provider_id     TEXT,
  provider_name   TEXT,
  model           TEXT,
  surface         TEXT NOT NULL,
  stream          INTEGER NOT NULL DEFAULT 0,
  status          INTEGER NOT NULL,
  ok              INTEGER NOT NULL,
  error_code      TEXT,
  error_message   TEXT,
  latency_ms      INTEGER,
  ttfb_ms         INTEGER,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  total_tokens    INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens   INTEGER NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  client_ip       TEXT,
  user_agent      TEXT
  ,upstream_request_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_request_logs_ts ON request_logs (ts DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_key ON request_logs (key_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_model ON request_logs (model, ts DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_provider ON request_logs (provider_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_request_logs_latency ON request_logs (ts, latency_ms);
-- OPT-02: indexes for real predicates (idempotent on existing databases).
CREATE INDEX IF NOT EXISTS idx_request_logs_ts_ok ON request_logs (ts, ok);
-- OPT-05: statsOverview groups by provider inside the trailing window, so the window
-- filter is a range seek and the group key comes from the same index.
CREATE INDEX IF NOT EXISTS idx_request_logs_ts_provider ON request_logs (ts, provider_id);

CREATE INDEX IF NOT EXISTS idx_models_enabled ON models (enabled);
CREATE INDEX IF NOT EXISTS idx_models_provider ON models (provider_id);

-- FEAT-01: compact long-window archive. Raw logs remain the hot table used by the Logs
-- page; retention moves rows here before deletion so 7d/30d stats keep their history.
CREATE TABLE IF NOT EXISTS request_logs_archive (
  id              TEXT PRIMARY KEY,
  ts              INTEGER NOT NULL,
  key_id          TEXT,
  key_name        TEXT,
  provider_id     TEXT,
  provider_name   TEXT,
  model           TEXT,
  surface         TEXT NOT NULL,
  stream          INTEGER NOT NULL DEFAULT 0,
  status          INTEGER NOT NULL,
  ok              INTEGER NOT NULL,
  error_code      TEXT,
  error_message   TEXT,
  latency_ms      INTEGER,
  ttfb_ms         INTEGER,
  input_tokens    INTEGER NOT NULL DEFAULT 0,
  output_tokens   INTEGER NOT NULL DEFAULT 0,
  total_tokens    INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens   INTEGER NOT NULL DEFAULT 0,
  attempts        INTEGER NOT NULL DEFAULT 0,
  client_ip       TEXT,
  user_agent      TEXT
);
CREATE INDEX IF NOT EXISTS idx_logs_archive_ts ON request_logs_archive (ts DESC);
CREATE VIEW IF NOT EXISTS request_logs_all AS
  SELECT id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream,
         status, ok, error_code, error_message, latency_ms, ttfb_ms, input_tokens,
         output_tokens, total_tokens, reasoning_tokens, cached_tokens, attempts, client_ip, user_agent
  FROM request_logs
  UNION ALL
  SELECT id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream,
         status, ok, error_code, error_message, latency_ms, ttfb_ms, input_tokens,
         output_tokens, total_tokens, reasoning_tokens, cached_tokens, attempts, client_ip, user_agent
  FROM request_logs_archive;

CREATE TABLE IF NOT EXISTS request_attempts (
  id            TEXT PRIMARY KEY,
  request_id    TEXT NOT NULL,
  ts            INTEGER NOT NULL,
  provider_id   TEXT NOT NULL,
  provider_name TEXT,
  attempt       INTEGER NOT NULL,
  status        INTEGER,
  ok            INTEGER NOT NULL,
  error_code    TEXT,
  error_message TEXT,
  latency_ms    INTEGER
  ,upstream_request_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_attempts_request ON request_attempts (request_id);
CREATE INDEX IF NOT EXISTS idx_attempts_ts ON request_attempts (ts);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT PRIMARY KEY,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  client_ip    TEXT,
  user_agent   TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
-- listSessions() orders by last_seen_at DESC LIMIT 50; without this index SQLite
-- sorts every live session row (sessions are unbounded between purges).
CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON sessions (last_seen_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id     TEXT PRIMARY KEY,
  ts     INTEGER NOT NULL,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_logs (ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action_ts ON audit_logs (action, ts DESC);
CREATE TABLE IF NOT EXISTS api_key_usage (
  key_id   TEXT NOT NULL,
  period   TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0,
  tokens   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key_id, period)
);
`;

/** Optional FTS5 acceleration; installed only when the runtime SQLite has FTS5. */
export const LOG_FTS_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS request_logs_fts USING fts5(
  id UNINDEXED,
  model,
  provider_name,
  key_name,
  error_message
);
CREATE TRIGGER IF NOT EXISTS request_logs_fts_insert AFTER INSERT ON request_logs BEGIN
  INSERT INTO request_logs_fts (id, model, provider_name, key_name, error_message)
  VALUES (new.id, new.model, new.provider_name, new.key_name, new.error_message);
END;
CREATE TRIGGER IF NOT EXISTS request_logs_fts_delete AFTER DELETE ON request_logs BEGIN
  DELETE FROM request_logs_fts WHERE id = old.id;
END;
CREATE TRIGGER IF NOT EXISTS request_logs_fts_update AFTER UPDATE ON request_logs BEGIN
  DELETE FROM request_logs_fts WHERE id = old.id;
  INSERT INTO request_logs_fts (id, model, provider_name, key_name, error_message)
  VALUES (new.id, new.model, new.provider_name, new.key_name, new.error_message);
END;
`;
