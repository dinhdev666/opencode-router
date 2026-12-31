# OpenCode Router — Build Spec (frozen contract)

Multi-provider LLM gateway. Rust (Axum 0.8 + Tokio, bundled SQLite via `rusqlite`, Leptos 0.8 CSR/WASM dashboard with Trunk and standalone Tailwind CSS v4). No Node.js or pnpm in the build, run or release path. Default port **20125**.
Serves OpenAI-compatible (`/v1/chat/completions`, `/v1/responses`, `/v1/embeddings`), Anthropic-compatible
(`/v1/messages`) and a premium glassmorphism dashboard with mandatory login (default password `123456`).

## 0. Frozen contracts

`crates/okr-core/src/{types,settings,config,crypto,errors,models,validation}.rs`,
`crates/okr-db/src/{schema,repos,migrations}.rs`, `crates/okr-gateway/src/*`,
`crates/okr-admin/src/*`, `crates/okr-server/src/*` and `crates/okr-web/src/*` are the shared
contract between the DB layer, the gateway, the admin API and the dashboard.
Changing them requires updating this file in the same PR, re-running the full verification suite
(`cargo xtask verify`) and calling the change out in the PR description. See `AGENTS.md` for the golden
rules (pass-through fidelity, one log row per client request, secrets never leave the server,
mandatory auth) and `CONTRIBUTING.md` for the workflow.

## 1. Core contract you build on

```rust
// crates/okr-core/src/config.rs, crates/okr-db/src/repos.rs, crates/okr-admin/src/lib.rs
pub struct AppConfig {
    // host, port, data_dir, db_path, log_level, body_limit, session_ttl_ms, web_dist_dir,
    // public_url, trust_proxy, provider_allow_private_hosts, default_dashboard_password, secret,
    // gateway_cors_origins, metrics_token
}
pub struct Repo { /* crates/okr-db/src/repos.rs */ }
// AdminState wraps config + repo + EventBus + started_at + active_requests (Arc<AtomicI64>)
// shared with the gateway; the gateway increments/decrements that counter once per client request.
```

`Repo` methods (all already implemented, snake_case in `crates/okr-db/src/repos.rs`): `get_setting/set_setting/get_bool/get_int/all_settings/delete_unknown_settings/get_schema_meta/set_schema_meta`,
`list_providers/get_provider/create_provider/update_provider/delete_provider/delete_provider_with_models/record_provider_success/record_provider_failure`,
`list_models/get_model/upsert_model/update_model/delete_model/delete_all_models/enabled_model_ids/has_enabled_model/count_enabled_models/set_models_enabled/delete_models/delete_models_by_provider`,
`list_api_keys/has_active_api_key/count_active_api_keys/create_api_key/get_api_key/find_api_key_by_plaintext/update_api_key/rotate_api_key/delete_api_key/touch_api_key`,
`insert_log/insert_attempt/list_attempts/get_log/list_logs/delete_logs_before/clear_logs/stats_overview`,
`create_session/get_session/touch_session/delete_session/delete_all_sessions/delete_other_sessions/purge_expired_sessions/list_sessions/count_active_sessions`,
`audit/list_audit/list_audit_page/delete_audit_before/table_counts/transaction`. `count_active_sessions()` counts every unexpired
session row (the `list_sessions` page is capped at 50), and `table_counts()` includes `audit_logs`.
`known_setting_keys()` (in `crates/okr-core/src/settings.rs`) is the set of settings keys this build understands; the two model-sync
bookkeeping keys are declared there and consumed by `crates/okr-admin/src/sync.rs`. `delete_unknown_settings()` deletes
stored rows outside that set (a database upgraded from the first release can still hold `log_store_bodies`) and
returns the count, which `seed_defaults()` audits once as `settings.unknown.removed`.
Every api-key read maps `rateLimitRpm`, `allowedModels`, `allowedCidrs`, `allowedSurfaces` and `expiresAt`;
`create_api_key(name, limits?)` defaults the limits to `0`/`[]`/`[]`/`[]`/`null`, `update_api_key` keeps an
omitted field and clears the allowlists on `[]` or the expiry on `null`, `rotate_api_key` keeps all of them, a
malformed list JSON value reads as `[]` instead of throwing, and `restore_snapshot` backfills a snapshot key
that omits them (`0`/`[]`/`[]`/`[]`/never-expiring). Read-modify-write updates (`update_api_key`,
`update_provider`, `update_model`, `upsert_model`) run inside one transaction, and `insert_log` writes the log
row plus both `api_key_usage` upserts atomically.
`upsert_model(input, known?)` accepts the already-loaded row (provider sync is not N+1);
`count_enabled_models()` answers the dashboard's count questions with one `COUNT(*)` (the gateway hot path uses
`has_enabled_model()` instead of materializing ids). `get_int(key, fallback)` accepts only a strict integer
(after trimming, digits with an optional leading minus) and returns the fallback for anything else, so a legacy/corrupt row such as
`'5abc'` can never silently control a timeout.
`transaction(fn)` runs `fn` inside one SQLite transaction and is re-entrant (nested calls join it). The callback
takes `FnOnce(&Repo)` and is **synchronous** by type, so a transaction can never be yielded or left open across
an `await`; a concurrent operation cannot join an open transaction. `touch_api_key(id)` is best-effort and never throws, so a write-lock
timeout cannot turn an authenticated gateway request into a `500` (its `last_used_at`/`request_count` may lag).
`has_active_api_key(now?)` uses `SELECT EXISTS` (stop at the first matching row on the per-request gateway hot
path) and excludes keys whose `expires_at <= now`; `count_active_api_keys(now?)` applies the same predicate. Both
therefore report readiness from usable keys only. `purge_expired_sessions()` deletes `expires_at <= now`,
matching `resolve_session`'s rejection rule exactly.
Additional helpers: `recent_counts(windowMs)` → `{requests, errors}` in one statement over the trailing window
(SSE heartbeat), `list_audit_by_action_prefix(prefix, limit)` (pushes the `/activity` `provider.` filter into SQL),
`list_audit_page(query, maxLimit?)` (parameterized `action` prefix/`actor` exact/time filters plus bounded
`limit`/`offset`, returns `{rows,total}`), `count_models()` and `count_api_keys()` (bootstrap counts without
materializing the catalog). `delete_logs_before(ts)` and `clear_logs()` delete `request_logs` inside one
transaction, then delete every `request_attempts` row whose `request_id` no longer has a parent log (attempt
timestamps are completion times, so a timestamp predicate would orphan or over-delete attempts), and return the
`request_logs` row count. `stats_overview` computes p50/p95 from one ordered pass over the window's non-null
latencies (one windowed statement per call).
`record_provider_success(id, latencyMs)` returns `true` only when the provider is healthy afterwards: it always
increments success metadata, but clears `status`/`cooldown_until`/`last_error` only when no active cooldown
remains, so an in-flight success cannot erase a newer failure. `record_provider_failure` is monotonic: a later
failure never lowers or shortens an active cooldown, and a non-cooling failure leaves an active cooldown intact
(when none is active it leaves `cooldown_until` null). `get_schema_meta`/`set_schema_meta` expose the one-time
`schema_meta` marker table used by boot migrations.

`crates/okr-db/src/schema.rs` is applied idempotently on every boot (via `Repo::open`) and sets
`PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON` and `PRAGMA busy_timeout = 5000`, so a second connection
(dashboard, script or a second server on one data dir) waits for the write lock instead of surfacing
`SQLITE_BUSY` as `500 internal_error`. `Repo::open` additionally stamps `PRAGMA user_version` with
`SCHEMA_VERSION` (currently `6`, exported from the schema module and bumped on every migration) only when
the file's version is lower (or absent), so the boot script stays lock-free for an already-initialized file
and an older binary never downgrades the stamp of a file written by a newer build;
`/admin/api/diagnostics` can therefore report a data file written by a different build, including that
newer-than-build case. On a newer-schema file, `seed_defaults()` is skipped entirely: this older build does not
run legacy-default rewrites, default inserts or `deleteUnknownSettings()`, so settings written by the newer
release are preserved. The schema itself is still opened read/write and the column-level migrations are
idempotent; normal startup is not refused.
Schema generation 2 adds two indexes for real predicates (created idempotently on an existing file):
`idx_sessions_last_seen ON sessions (last_seen_at DESC)` (the `listSessions` ordering) and
`idx_request_logs_ts_provider ON request_logs (ts, provider_id)` (the `statsOverview` provider grouping).
Schema generation 3 adds `rate_limit_rpm INTEGER NOT NULL DEFAULT 0` (requests per minute for that gateway
key; `0` means unlimited) and `allowed_models TEXT NOT NULL DEFAULT '[]'` (a JSON array of exact model ids;
empty means every model) to `api_keys`. A fresh file gets them from `CREATE TABLE`; an existing file gets
them through an idempotent `ALTER TABLE ... ADD COLUMN` guarded by `PRAGMA table_info(api_keys)`, which never
re-stamps a file whose `user_version` is newer. Schema generation 4 adds nullable `expires_at INTEGER` (epoch
ms; `NULL` means the key never expires) to `api_keys` through the same guarded migration.
Schema generation 5 adds the long-window log archive/FTS tables, per-key daily/monthly quota columns and
usage counters, provider routing-control columns (`headers`, `model_aliases`, `max_concurrency`, `weight`),
upstream request correlation IDs, and the audit action/time index; all are additive and idempotent.
Schema generation 6 adds `allowed_cidrs` and `allowed_surfaces` to `api_keys` (JSON string arrays, default
`[]`), adds `upstream_request_id` to `request_logs_archive`, and recreates the `request_logs_all` view with
the correlation id and `UNION` (not `UNION ALL`) so legacy rows present in both tables are never double-counted.

Settings keys with defaults: `dashboard_password_hash`, `rotation_strategy` (`round-robin`),
`max_retries` (`3`), `provider_cooldown_ms` (`60000`), `request_timeout_ms` (`600000`),
`auto_sync_models` (`false`), `model_sync_interval_ms` (`10800000`), `log_retention_days` (`3`),
`audit_retention_days` (`90`), `model_allow_unknown` (`false`), `upstream_user_agent` (`opencode-router/1.0`),
`stream_idle_timeout_ms` (`120000`), `upstream_response_max_bytes` (`0`),
`request_total_timeout_ms` (`900000`), `log_max_rows` (`0`), `rollup_retention_days` (`90`),
`alert_min_severity` (`warn`),
`alert_webhook_url`, `alert_webhook_secret`, `alert_event_quota` (`true`), `alert_event_rate_limit` (`true`),
`alert_error_rate_threshold_percent` (`0`), `response_cache_enabled` (`false`), `response_cache_ttl_ms` (`60000`),
`response_cache_max_entries` (`256`), `auto_backup_enabled` (`false`), `backup_interval_ms` (`86400000`),
`backup_keep` (`14`).
`request_total_timeout_ms=0` disables the whole-request deadline.

Legacy defaults: a stored setting row always wins over the default, so a database still holding a value
this project used to ship as a default is migrated **once** at boot to the current default — audited as
`settings.default.migrated` with the key as target. The migrated pairs are `log_retention_days`
`30 → 3`, `auto_sync_models` `true → false` and `model_sync_interval_ms` `300000 → 10800000`. Each key has a
persistent marker `migration.legacy_default.<key>` in `schema_meta`: the rewrite (when the stored value
matches the legacy default), its audit row and the marker are written in one transaction. A key whose marker
exists is never rewritten again, so an operator who explicitly chooses `30`/`true`/`300000` later keeps that
value across reboots. Any other stored value is an explicit operator choice and is left untouched.

Unknown settings rows are cleaned once at boot: a key outside `known_setting_keys()` (for example the
`log_store_bodies` row the first release seeded) is deleted by `delete_unknown_settings()` and audited
`settings.unknown.removed`, and `/admin/api/settings/export` writes only known keys. A database upgraded from
an older release can therefore always re-import the snapshot it just exported. This cleanup, legacy-default
migration and default seeding are all skipped on a newer-schema database (see above).

`upstream_response_max_bytes` caps a buffered (non-streaming) upstream response body: `0` means unlimited
(the default) and any other value must be `1024`…`1073741824`. A larger body aborts the request with
`502 upstream_response_too_large`. The cap is enforced **while the body is read**: a declared oversized
`content-length` is refused before the first byte, and a chunked body is cancelled as soon as the running
byte count crosses the cap instead of being buffered whole first. Upstream **error** bodies are read through
`min(upstream_response_max_bytes, 256 KiB)` (`256 KiB` when the cap is `0`), because only the leading
characters are ever mapped into an error message. That error-body path reads in prefix mode: it ignores an
oversized declared `content-length` and reads only up to the cap (then cancels upstream), so leading provider
detail survives even when the header lies about the size. The buffered-response reader keeps the strict early-rejection
behaviour. Streaming responses are never buffered and are unaffected.

Environment variables (`crates/okr-core/src/config.rs` unless noted):

| Env | Default | Meaning |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `20125` | HTTP port |
| `DATA_DIR` | `./data` | SQLite database + persisted signing secret |
| `LOG_LEVEL` | `info` | Log level (`tracing` filter) |
| `BODY_LIMIT` | `134217728` | Max request body in bytes; must be a positive integer |
| `DASHBOARD_PASSWORD` | `123456` | Only used when the password hash is first created; trimmed, and empty/whitespace falls back to the shipped `123456` |
| `ROUTER_SECRET` | `<DATA_DIR>/.secret` | HMAC secret for dashboard sessions; trimmed, whitespace-only counts as unset. When set, rotation is refused with `409 secret_from_env`; an existing `.secret` file is best-effort `chmod 0600` when opened at boot |
| `SESSION_TTL_MS` | `604800000` | Dashboard session lifetime |
| `WEB_DIST_DIR` | `<repo>/web/dist` | Directory served as the dashboard build |
| `PUBLIC_URL` | unset | Absolute public base URL; trimmed, empty counts as unset, a malformed/non-http(s) value aborts the boot. An `https://` value also forces `Secure` session cookies |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-*` for `request.ip` and `client_ip` logging. Accepts `true`/`false` (also `yes`/`no`/`on`/`off`) or a comma-separated list of proxy IPs/CIDRs; numeric hop counts (`1`, `2`, …) and malformed entries abort the boot instead of being interpreted as a boolean or IP. `X-Forwarded-For` is resolved right-to-left: IP-literal validation, trusted proxy hops (IP/CIDR list) skipped, rightmost valid value used for `true`; `X-Forwarded-Proto` is honoured only from a trusted direct peer |
| `PROVIDER_ALLOW_PRIVATE_HOSTS` | `false` | Allow provider test/**sync** to reach loopback/link-local/private hosts (SSRF guard off) |
| `GATEWAY_CORS_ORIGINS` | unset | Comma-separated **exact** browser origins allowed to call `/v1/*` (CORS); unset/empty disables CORS. Every entry must be a bare `http(s)` origin — no `*`, path, query, fragment, trailing slash or userinfo; a malformed entry aborts the boot. See §2.8 |
| `METRICS_TOKEN` | unset | Bearer token that unlocks `GET /metrics` (Prometheus text format); unset/empty means the endpoint answers `404` and the router exposes no metrics; when set it must be at least 16 characters or boot aborts |
| `NODE_ENV` | `development` | Read by `crates/okr-server/src/logging.rs`: `production` disables the pretty logger and keeps JSON logs |

`PORT`, `BODY_LIMIT` and `SESSION_TTL_MS` accept only a plain integer (`/^-?\d+$/` after trimming); `BODY_LIMIT` must be positive. A partial or
unit-suffixed value such as `BODY_LIMIT=128MB`, `SESSION_TTL_MS=7d` or `PORT=20125abc` aborts the boot with an
error naming the variable instead of being silently truncated to `128`/`7`, because the truncation would shrink
the body limit to 128 bytes (resp. the cookie lifetime to 7 ms). `TRUST_PROXY` rejects numeric hop counts
explicitly; a list entry must be an IP address or CIDR whose prefix is in range for its family.
`DASHBOARD_PASSWORD` and `ROUTER_SECRET` are trimmed once in `load_config()` (and `Repo::open` trims again),
so surrounding whitespace cannot lock out a bootstrapped password or defeat `secret_from_env` rotation.
`PUBLIC_URL` must parse as an absolute `http:`/`https:` URL. `Secure` cookies are decided from the server's
resolved request protocol (which honours `TRUST_PROXY` only for trusted peers) or an `https://` `PUBLIC_URL`, never a
raw `X-Forwarded-Proto` header read by the admin helper.

Booting with the shipped default dashboard password (`123456`) logs a one-line warning, and the
`password.default` diagnostic compares the stored hash against that shipped literal — not against a custom
`DASHBOARD_PASSWORD` bootstrap override. The warning never blocks startup. Set `DASHBOARD_PASSWORD` before the
first run, or change it in Settings → Security.

`.env` bootstrap: `crates/okr-server/src/lib.rs` calls `load_dot_env()` (`crates/okr-core/src/config.rs`) before `load_config()`, which loads
`<cwd>/.env` without overriding variables already present in the environment. An explicit
`PROVIDER_ALLOW_PRIVATE_HOSTS=true target/release/okr` (or a CI-runner variable) is therefore never overridden by
the file; an unreadable `.env` is reported on stderr and ignored instead of blocking boot.
Because these values are read once at startup, a change requires restarting the server.

Helpers: `crates/okr-core/src/crypto.rs` (`hash_password`, `verify_password`, `is_valid_scrypt_hash`, `hmac_sign`, `generate_api_key`, `hash_api_key`, `uuid`, `random_hex`, `safe_equal`),
`crates/okr-core/src/errors.rs` (`ApiError`, `error_type_for_status`, `is_retryable_status`, `upstream_error_from`, `sanitize_error_message`, `sanitize_error_code`),
`crates/okr-gateway/src/upstream.rs` (`upstream_fetch`, `join_url`, capped body readers),
`crates/okr-gateway/src/sse.rs` (`SseParser`, `format_sse_frame`, `format_sse_json`),
`crates/okr-core/src/models.rs` (`normalize_provider_model`, `extract_models`, `resolve_effort`, `EFFORT_LEVELS`,
`parse_model_capabilities_strict`, `parse_model_reasoning_strict`), and `crates/okr-server/src/health.rs` (`APP_VERSION` from
`CARGO_PKG_VERSION` / workspace `Cargo.toml`, used by `/health`, admin bootstrap/session/settings and snapshot `app.version`).

`crates/okr-server/src/lib.rs` mounts `gateway_router(state)`, `admin_router(state)` and `metrics_router(state)` and
starts `start_scheduler(&admin)` — these entry points MUST keep their names and signatures:

- `crates/okr-gateway/src/router.rs` → `pub fn gateway_router(state: GatewayState) -> Router`
- `crates/okr-admin/src/router.rs` → `pub fn admin_router(state: AdminState) -> Router`
- `crates/okr-admin/src/router.rs` → `pub fn metrics_router(state: AdminState) -> Router`
- `crates/okr-admin/src/scheduler.rs` → `pub fn start_scheduler(state: &AdminState) -> SchedulerHandle`

## 2. Gateway (`crates/okr-gateway/**`)

### Auth (mandatory)
Gateway API key required for every `/v1/*` request except `GET /v1/models`? **No** — every `/v1/*`
request requires a key. Accepted headers: `Authorization: Bearer <token>` or `x-api-key: <token>`.
Any other `Authorization` scheme (for example `Basic …`) counts as no credential → `401 missing_api_key`.

Authentication runs in the gateway's pre-auth layer **before** the body is parsed: unauthenticated requests
are rejected without reading or buffering the body and still produce exactly one `request_logs` row plus a
paired `request:start`/`request:end` event pair. There are exactly two documented exceptions:
the authentication-failure throttle (§ "Auth failure throttle" below), where a flood from one IP is answered
`429 too_many_requests` **without** a log row and without events so a rejected request cannot be used as a
cheap database-write/SSE amplifier, and the CORS preflight (§2.8), which is answered `204` before
authentication **without** a log row, request events or an active-request increment.
`request.ip` is the socket address unless `TRUST_PROXY` is configured, so the admin login brute-force guard
and `client_ip` logs cannot be spoofed with `X-Forwarded-For` by default.
Only expected `ApiError`s are authentication verdicts. If `authenticate()` throws an unexpected runtime or
database error, the pre-auth path logs the detail server-side, still writes one `request_logs` row and its
event pair, and answers the masked gateway-shaped `500` `internal_error` ("Internal server error.") instead of
misreporting it as a `401` or leaking the raw error text.

- No active API key exists at all (disabled, revoked and expired keys do not count) → `401` `invalid_api_key`-shaped error, code `no_api_key_configured`,
  message `No gateway API key configured. Create one in the dashboard (API Keys tab).`
- Key present but unknown/disabled/revoked → `401`, code `invalid_api_key`.
- Key present, enabled and not revoked, but `expiresAt !== null && expiresAt <= Date.now()` → `401`,
  code `key_expired`, message `This API key has expired.` It is an authentication rejection, so it writes one
  request-log row with `errorCode='key_expired'`. Because the active-key pre-check excludes expired keys, a
  deployment whose only key has expired answers `no_api_key_configured`; `key_expired` is returned when at
  least one other usable key exists so the expired credential reaches the per-key check.
- Missing header (or a non-Bearer scheme) → `401`, code `missing_api_key`.
On success call `ctx.repo.touchApiKey(key.id)`, throttled in memory to at most once per key per 30 s
(`API_KEY_TOUCH_INTERVAL_MS`); `api_keys.request_count`/`last_used_at` are best-effort dashboard metadata and
the authoritative per-request trail is `request_logs.key_id`. The active-key check uses `EXISTS`, so it stops
at the first matching row.

**Auth failure throttle.** Rejected credentials are counted per `request.ip` in a token bucket in
`crates/okr-gateway/src/throttle.rs` (capacity 20 failures, refill 1 failure/s). While an IP is over budget the
gateway answers `429` code `too_many_requests` with a whole-second `Retry-After` header, and that rejection
deliberately writes **no** `request_logs` row and emits **no** request events — the single documented
exception to the one-row/one-event-pair rule. A successful authenticated request is unaffected, and the
bucket resets when the process restarts (like the admin login guard). The bucket map is bounded: at most
`MAX_TRACKED_IPS` (4096) IPs are tracked, fully refilled buckets are evicted by a bounded amortized sweep and
an oldest-first hard cap applies when the sweep cannot free enough, so a flood of distinct addresses (or
spoofed `X-Forwarded-For` values behind `TRUST_PROXY`) cannot grow the map without bound or make every
rejection scan it.

**Per-key request budget and model allowlist (schema generation 3).** `api_keys.rate_limit_rpm` (`0` =
unlimited) is enforced with an in-memory token bucket per key id in `crates/okr-gateway/src/throttle.rs`, checked in the
pre-body authentication hook: over budget the gateway answers `429` code `rate_limit_exceeded` with a
whole-second `Retry-After` header, and — unlike the auth-failure throttle — that refusal is a real client
request, so it keeps exactly one `request_logs` row and its paired `request:start`/`request:end` events (no
body is read and no provider attempt is made). The bucket is bounded (`MAX_TRACKED_KEY_BUCKETS`), refills
continuously at `rpm/60` per second, treats `0` as unlimited and resets when the operator changes the limit.
`api_keys.allowed_models` (exact model ids; empty = every model) is enforced after the model registry check:
an off-list model is refused with `403` code `model_not_allowed` (`permission_error`, OpenAI-shaped envelope)
before any provider is selected, so it burns no attempt and no cooldown and still writes one log row. A model
that is not in the registry stays a `404 model_not_found` — the registry check wins.
`api_keys.allowed_cidrs` (canonical CIDR/IP list, empty = any client) is enforced pre-body after key lookup;
an out-of-range client IP is refused `403` code `ip_not_allowed`, and an unknown client IP fails closed when
the list is non-empty. `api_keys.allowed_surfaces` (subset of `chat`, `responses`, `messages`, `embeddings`,
`models`; empty = all) is enforced against the route: audio and legacy Chat-family routes map to `chat`,
`/v1/models*` maps to `models`; disallowed surfaces answer `403 surface_not_allowed`. Both rejections write
exactly one request log row and still carry the normal security/CORS headers.

Unknown `/v1/*` paths (and bare `/v1`) are **not** handled by the root not-found handler: an authenticated
catch-all inside the gateway scope requires a key, writes exactly one `request_logs` row/event pair and
answers `404` code `unknown_endpoint` in the surface-appropriate error shape.

### Provider availability
No enabled provider, or zero enabled models → `503` `api_error` code `no_provider_configured`
(resp. `no_models_configured`), message explaining what to configure in the dashboard.

### Routes
| Route | Notes |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI Chat Completions, stream + non-stream, tools, vision, `reasoning_effort` |
| `POST /v1/completions` | Legacy OpenAI Completions pass-through (plain JSON/SSE; no chat-only option injection) |
| `POST /v1/responses` | OpenAI Responses API, stream + non-stream |
| `POST /v1/responses/input_tokens` | pass-through token counter for the Responses surface |
| `POST /v1/messages` | Anthropic Messages, stream + non-stream |
| `POST /v1/messages/count_tokens` | pass-through |
| `POST /v1/embeddings` | OpenAI Embeddings, buffered pass-through (see §2.1a) |
| `POST /v1/moderations` | OpenAI Moderations buffered pass-through |
| `POST /v1/images/generations` | OpenAI Images generations buffered pass-through |
| `POST /v1/audio/speech` | OpenAI Audio speech buffered pass-through (JSON body; surface `chat`) |
| `POST /v1/audio/transcriptions` | OpenAI Audio transcription buffered raw-multipart pass-through (forwarded byte-for-byte with request `content-type`/boundary; no JSON model validation; surface `chat`; log `model=null`) |
| `POST /v1/audio/translations` | OpenAI Audio translation buffered raw-multipart pass-through (same rules as transcriptions) |
| `GET /v1/models` | OpenAI list built from enabled DB models (see §2.4); the Anthropic list shape when the request carries `anthropic-version` |
| `GET /v1/models/:id` | single model or `404 model_not_found` (Anthropic model object with `anthropic-version`) |
| `ALL /v1`, `ALL /v1/*` | authenticated catch-all for unknown endpoints (see § Auth) |

### 2.1 Request pipeline (all four surfaces)
1. Pre-auth: authenticate the key (§ Auth) and emit `request:start`; a rejection here writes one
   `request_logs` row and never reads the body.
2. Parse JSON body (invalid JSON → `400 invalid_request_error`).
3. `model` required → else `400` code `model_required`. A present `stream` field must be a boolean → else
   `400` code `invalid_stream` (the body is forwarded verbatim, so a truthy `"true"`/`1` would make the
   upstream stream while the gateway buffered the response as JSON and reported zero usage).
4. Model must exist and be enabled in DB unless `model_allow_unknown=true` → else `404` `model_not_found`
   with message listing how to add it.
   The hot path reads one `repo.allSettings()` snapshot per request (rotation strategy, retry budget,
   cooldown, timeouts, upstream UA, buffered-response cap, `model_allow_unknown`, …) instead of a string of
   separate `getSetting` SELECTs; malformed stored integers fall back to the documented defaults. The extra
   `hasEnabledModel()` scan runs only when the requested model lookup missed and unknown models are
   disallowed, so a known model costs no second catalog query.
5. Normalize reasoning effort (§2.3) and, for chat streaming, ensure usage is reported; keep the raw client
   bytes so they can be forwarded unchanged. The normalized/trimmed `model` id is written back into the
   forwarded body.
6. Select provider order (§2.2) and attempt the upstream call as a **pass-through to the same surface**:
   `POST {provider.baseUrl}/chat/completions` / `/responses` / `/messages` / `/messages/count_tokens` /
   `/embeddings`
   with the provider's API key in both `Authorization: Bearer` and `x-api-key`. The client's raw query
   string is forwarded unchanged (`POST /v1/messages?beta=true` reaches the upstream with `?beta=true`),
   and a provider `baseUrl` that already carries a query string keeps it. The body is forwarded
   byte-for-byte (the raw request bytes are kept as bytes, so invalid UTF-8 survives) whenever step 5
   changed nothing, else as the normalized JSON. Client headers pass through an allowlist
   (`anthropic-beta`, `anthropic-version`, `anthropic-dangerous-direct-browser-access`, `openai-beta`,
   `openai-organization`, `openai-project`, `http-referer`, `x-title`, `x-stainless-*`, `accept`,
   `accept-language`, trace headers); auth/host/content-length/connection always come from the
   router. `anthropic-version: 2023-06-01` is only defaulted for the `messages`/`count_tokens` surfaces;
   a streaming request with no/wildcard `accept` is forwarded as `text/event-stream`.
   The upstream answer must match the negotiated shape: a streaming request whose `2xx` upstream body is not
   `text/event-stream` — or that carries no body at all (for example `204`, even when the content type says
   `text/event-stream`), or whose event stream closes before forwarding a single frame — is a **retryable**
   `502 upstream_not_streaming` (the JSON body is discarded before
   any header is written), and a buffered request whose upstream answered `text/event-stream` is a
   **retryable** `502 upstream_unexpected_stream`. Both fail over to the next provider instead of handing
   the client a body its SDK cannot parse.
   For the token-counting pass-throughs (`POST /v1/messages/count_tokens`,
   `POST /v1/responses/input_tokens`) a client-supplied `stream` field is removed from the forwarded body
   (the body is marked normalized, so raw bytes are not used) and the counted tokens are never recorded as
   generation usage on the log row (token fields stay `0`) even though the row still exists; the count is
   passed through in the caller's surface shape (`{"input_tokens":…}` and
   `{"object":"response.input_tokens","input_tokens":…}` respectively).
7. Never follow upstream redirects: `upstream_fetch` never enables automatic redirect following and exposes no
   follow mode (so `x-api-key` or authorization is never replayed across origins). Any `3xx` is a fatal upstream error (`502 upstream_redirect`, single attempt, provider
   cooled down, the provider key is never replayed).
8. Retry with the next provider when the attempt fails with a retryable status (`isRetryableStatus`: `408`,
   `409`, `425`, `429`, every `5xx` including `529`) or a network/timeout `ApiError`, up to `max_retries`
   attempts total. `request_timeout_ms` bounds **each** attempt (and, on the streaming path, the whole
   streamed body of that attempt), so the worst-case wall clock of one client request is
   `max_retries × request_timeout_ms` plus the body reads: an operator who needs a hard ceiling lowers one
   of those two settings.
   A timed-out provider is logged as a real attempt, put into cooldown and failed over like any other
   retryable failure (each attempt has its own abort/timeout state, so one timeout or error-body timeout does
   not stop the next candidate; error-body timeouts are classified as timeout failures). The aggregated
   `504 upstream_timeout` is only returned after every candidate timed out, and the log row/attempts are
   attributed to the provider that timed out. A provider skipped because it is at `maxConcurrency` does not
   consume an attempt/retry-budget slot and no `request_attempts` row is written for it; when every candidate
   is busy the response is `503` code `provider_busy` with `attempts=0`. The in-flight bulkhead guard stays
   held until the buffered body or SSE stream completes, not just until headers arrive. Any terminal
   failure reached after at least one real upstream call is attributed to the last attempted provider
   (`provider_id`/`provider_name` in the log row plus the `x-opencode-router-*` headers below); only
   pre-attempt rejections carry the request id alone. A client that disconnects while the upstream body is
   being read is **not** an upstream failure: it is logged `499 client_aborted` with no `request_attempts`
   provider failure, no cooldown and no failover, on both the buffered and the streaming path — including
   while an upstream **error** body is being read for the failover decision, so a client that disconnects
   then cannot cool a healthy provider down.
   **Upstream parameter compatibility retry.** A provider that does not implement a cache-routing hint
   rejects the whole request with `400` code `unsupported_parameter`. When that 400 names a *droppable*
   hint the gateway knows cannot change the model output — currently `prompt_cache_key` — and the client
   actually sent it, the gateway drops exactly that parameter (re-serializing the body as JSON) and resends
   **once to the same provider**. This is an ordinary logged attempt: it gets its own `request_attempts` row
   (the first 400 keeps its row), it is allowed once even when `max_retries` is already exhausted, it does
   **not** cool the provider down and emits no `provider:update` event, and the request still writes exactly
   one `request_logs` row with `attempts` counting both upstream calls. If the retry fails too, the second
   upstream error reaches the client unchanged (type/code/status preserved). Any other
   `unsupported_parameter` (a correctness-affecting field, or a parameter the client did not send) stays a
   single fatal attempt, and the retry never happens for providers that accept the hint.
9. Log the request (§2.6) exactly once per client request — `GET /v1/models*` included — and log every
   attempt via `insertAttempt` (timed-out attempts included). Provider success is only recorded after the
   upstream body was fully read (buffered surfaces) or the first complete frame was forwarded (streaming), so
   a provider that answers headers and then truncates the body is never marked healthy — and a streaming
   `2xx` that forwards no frame (`204`, or any `200 text/event-stream` body that drains empty) is therefore a
   retryable failure, never a success. Recording success is conditional: it increments success metadata but
   does not clear a cooldown another request wrote in the meantime, and a `provider:update` `ok` transition is
   emitted only when the provider is actually healthy afterwards.
10. A `2xx` upstream whose body cannot be read (truncated/RST), or whose body violates the negotiated shape
    (step 6), is a **retryable** attempt: it gets its `request_attempts` row, cools the provider down like any
    other retryable failure, and the next candidate is tried — unless the failure is the **client
    disconnecting**, which is `499 client_aborted` with no attempt row, no provider failure/cooldown and no
    failover. Its specific code is only surfaced when no
    candidate could serve the request — `502 upstream_body_failed` (the upstream status is kept when it is
    already ≥ 400; a deadline that fires while the error body is being read stays `504 upstream_timeout`), `upstream_not_streaming` or
    `upstream_unexpected_stream` (single-provider failures therefore still answer the documented 502 instead of
    a generic `all_providers_failed`).
    A streaming body that exceeds the unterminated-frame cap aborts with `502 upstream_frame_too_large`;
    a buffered body is aborted with `502 upstream_response_too_large` as soon as it crosses
    `upstream_response_max_bytes` while being read (a declared oversized `content-length` is refused before the
    first byte).
    A failure that happens before any upstream header/body byte is written to the client (including a failed
    write of the response head, buffered or streaming) is answered `502 response_write_failed`, never with the
    upstream `2xx` status; buffered success is logged only after the head is written successfully.
11. A request that exceeds `BODY_LIMIT` is rejected with `413`, code `payload_too_large` (framework-internal
    error text is never exposed).
12. A known `/v1/*` path called with an unsupported method answers `405` with an `Allow` header listing the
    supported methods; unknown paths keep `404 unknown_endpoint`. Both write exactly one `request_logs` row.

Strip provider-internal top-level `x_opencode` keys from JSON responses (non-stream body, and each
SSE `data:` JSON payload when it parses). Everything else must be forwarded byte-for-byte, including
tool calls, images/files/audio/video content parts and Anthropic `thinking` blocks.

Response headers: `x-opencode-router-request-id` on every `/v1/*` response; on proxied/failed-attempt
responses also `x-opencode-router-provider: <id>`, `x-opencode-router-name: <display name>` and
`x-opencode-router-attempts: <n>`. Every terminal proxied failure (`all_providers_failed`,
`all_providers_rate_limited`, `upstream_timeout`, `upstream_response_too_large`,
`invalid_provider_credentials`) keeps all three headers, attributed to the last attempted provider;
errors raised before an attempt (auth, routing, validation) carry the request id only. Provider ids/names
are sanitized before they reach a header, and a provider id/name/baseUrl or `upstream_user_agent` containing
control characters is rejected at the admin API (`400`). A provider key that cannot be encoded as an HTTP
header value fails the attempt with `502 invalid_provider_credentials`, and the key never appears in the
message.

Upstream response headers relayed to the client: `retry-after`, `request-id`, `x-request-id`,
`openai-processing-ms`, `openai-version`, `anthropic-version`, `x-ratelimit-*`, `anthropic-ratelimit-*`
and `x-stainless-*`; router headers, `content-type` and `content-length` win, and `content-encoding` is
never forwarded. `429 all_providers_rate_limited` carries `Retry-After` (whole seconds, min 1) plus
`x-opencode-router-cooldown-until` (epoch ms).

#### 2.1a Embeddings (`POST /v1/embeddings`)
`'embeddings'` is a first-class `Surface` value (it joins `chat`/`responses`/`messages` in `crates/okr-core/src/types.rs`):
authentication, rotation, retry/failover, timeout handling, pass-through fidelity, `x_opencode` stripping,
the single `request_logs` row and the OpenAI-shaped error envelope all work exactly as for the other
surfaces, and the row is written with `surface = 'embeddings'`. The upstream call is
`POST {provider.baseUrl}/embeddings`; the body — including a stray `stream` field the client sent — is
forwarded byte-for-byte (no reasoning normalization applies, because embeddings has no reasoning concept).

The surface is **buffered-only**: the gateway never negotiates SSE for it. An upstream `2xx` whose body is
`text/event-stream` (or that carries no readable JSON body after `x_opencode` stripping) is the documented **retryable**
`502 upstream_unexpected_stream`, so the request fails over to the next provider instead of handing the SDK a
stream it cannot parse. Usage is read from `usage.prompt_tokens` → `input_tokens` and `usage.total_tokens` →
`total_tokens`; there are no completion tokens, so `output_tokens` stays `0` (as do the reasoning/cached
columns unless the provider reports them).
The same unreadable-JSON validation applies to every buffered JSON proxy surface, not only embeddings.

### 2.2 Rotation (round-robin + failover)
- `rotation_strategy` selects the order: `round-robin` (default, in-memory cursor advanced per request; provider
  `weight` 1..100 normalizes the cursor slots so higher-weight providers are selected proportionally while
  equal weights keep plain round-robin), `priority` (stable `priority` asc then `created_at` asc, cursor unused),
  `random` (weighted shuffle when weights differ; uniform shuffle when equal) or `health` (success rate desc,
  then higher `weight`, then lower latency, then `priority`).
- Candidate set: enabled providers, ordered by `priority` asc then `created_at` asc.
- Maintain an in-memory round-robin cursor; each request starts at the next provider (round-robin only).
- Skip providers whose `cooldown_until > now`.
- If every candidate is cooling down, fall back to the candidate with the smallest `cooldown_until`
  so requests still have a chance (prevents total outage).
- Attempts iterate the rotated list; a provider is tried at most once per request.
- Providers skipped because of an active cooldown produce **no** `request_attempts` row, and `attempts` /
  `x-opencode-router-attempts` count real upstream calls only.
- Fatal (non-retryable) upstream failures are attributed to the provider that answered, so the log row and
  the router headers are populated even though the request failed.
- Rotate a synced model's ownership mismatch instead of pinning it: when the requested model is a
  `source='sync'` row with a non-null `provider_id` and a provider that is **not** the owner answers `404`,
  the attempt is retried (attempt row, no cooldown, no provider event — the provider is healthy, it simply
  does not serve that model), the owner is moved to the front of the remaining candidates, and the
  model→owner pair is remembered in memory for 10 minutes (`MODEL_OWNER_AFFINITY_TTL_MS`, max 500 entries) so
  subsequent requests for that model try the owner first. A shared catalog therefore keeps pure round-robin
  distribution (no mismatch is ever observed); manual/unknown models never learn an affinity. If every
  candidate is exhausted the original upstream `404 model_not_found` shape still reaches the client.
- On success: `recordProviderSuccess(id, latencyMs)` — recorded only after the response body was consumed
  (buffered) or the first frame was forwarded (streaming), see §2.1 step 9. An in-flight success never erases
  a newer active cooldown: it always bumps success/latency metadata, but only clears
  `status`/`cooldown_until`/`last_error` when the stored deadline is absent or already elapsed. It returns
  whether the provider is healthy afterwards, and callers emit the `ok` transition only on that real change.
- `provider:update` events are emitted only on a state transition (the provider status changed or a cooldown
  lapsed); a routine success on an already-healthy provider emits nothing, so a busy router does not fan out
  one event per request to every dashboard stream.
- On retryable failure (incl. `409`): `recordProviderFailure(id, status, message, cooldownMs)` + `events.emitProvider`.
  A cooldown is recorded for a network failure (no status), `408`/`409`/`425`, `429`, `503`, `529`, any other
  `5xx`, and any `3xx`; the provider `status` column stays `cooldown` only for `429`/`503`/`529`/`5xx`.
  The stored `cooldown_until` is **monotonic**: a later failure with a shorter cooldown never lowers an
  active longer one, so a `Retry-After` back-off cannot be cut short by a subsequent quick failure. A
  non-cooling failure (`400`/`401`/`403`/`404`/`422`) never clears or shortens an active future cooldown;
  when none is active it leaves `cooldown_until` null. A provider-fault mid-stream failure (`stream_error` or
  `upstream_frame_too_large`) is classified as a transport/cooling failure even though the request log keeps
  the already-flushed HTTP status (`200`) or the `502` stream code.
- An upstream `retry-after` (delta seconds or HTTP-date) is capped at one hour, so a hostile or broken
  upstream cannot pin a provider in cooldown indefinitely.
- A timed-out attempt is recorded (log row + `request_attempts`), cools the provider down and fails over,
  exactly like any other retryable failure.
- On non-retryable failure (400/401/403/404/422, excluding the ownership-mismatch case above): stop immediately
  and return the upstream error (mapped through `upstreamErrorFrom`) — do not burn other providers on a client error.
- All attempts exhausted → response status of the last attempt (or `502` for network errors),
  code `all_providers_failed`; if every failure was 429 use `429` + code `all_providers_rate_limited`
  (with `Retry-After`); if every failure was a timeout use `504` + code `upstream_timeout`. When every failed
  attempt carried the same specific code, that code is preserved instead of the generic aggregate:
  `invalid_provider_credentials` (502) and the body-read/stream codes from §2.1 step 10.
- Increment/decrement `incActiveRequests()/decActiveRequests()` once around the whole client request, for
  every gateway route (`GET /v1/models*` and pre-attempt rejections included), so the dashboard's
  active-request counter matches the requests actually in flight.

### 2.2a Exact-match response cache (opt-in)
When `response_cache_enabled=true` (default `false`), buffered non-streaming JSON proxy responses are cached
in memory keyed by `method + path/query + trimmed model + normalized request body` SHA-256, bounded by
`response_cache_max_entries` (default `256`, LRU) and `response_cache_ttl_ms` (default `60000`). The cache is
bypassed for streaming requests, count-tokens/multipart routes, `Cache-Control: no-store` requests, error
responses, and when TTL/max entries are zero. A hit returns the stored status/body/headers with a fresh
`x-opencode-router-request-id`, `x-opencode-router-cache: hit`, `x-opencode-router-attempts: 0`, the cached
provider attribution, and writes exactly one `ok=true` log row (`attempts=0`, `ttfb_ms=0`, cached usage); it
does not contact an upstream. Cache hits increment the process metric
`opencode_router_response_cache_hits_total`. Entries are evicted on TTL expiry, LRU capacity, or settings
reload; failed/error responses are never cached.

### 2.3 Reasoning effort normalization
- chat: `body.reasoning_effort`
- responses: `body.reasoning.effort`
- messages: `body.thinking` (`{type:'enabled',budget_tokens}`) — pass through untouched; for logging map
  budget → nearest effort (`budget <= 1024` low, `<= 4096` medium, `<= 16384` high, else max).
- If the resolved model has `reasoning.supported === false`: remove the reasoning hint from the
  upstream body (`reasoning_effort`, `reasoning`, `thinking`) — providers reject unknown reasoning on
  non-reasoning models.
- If supported: replace the requested value with `resolveEffort(requested, model.reasoning.efforts, model.reasoning.defaultEffort)`.
  A requested value outside the canonical ladder (`EFFORT_LEVELS`) falls back to the model's `defaultEffort`,
  then `medium`, then the highest advertised effort — never to the cheapest level (a model that advertises
  `['none','low','high']` must not silently turn reasoning off for an unmappable request).
  When the client sent none and the model has a `defaultEffort`, keep it unset (provider default) —
  do not invent an effort unless the client asked for one.
- `reasoning.supported === true` with an **empty** `efforts` list is treated as unmappable: the reasoning hint
  is removed exactly like the `supported === false` case (chat `reasoning_effort`, responses `reasoning.effort`
  — a sibling `reasoning.summary` stays — and Anthropic `thinking` is left untouched), because the gateway
  cannot map the client's value to anything the model advertises.
- Expose reasoning metadata in `GET /v1/models`.

### 2.4 `GET /v1/models`
```json
{"object":"list","data":[{"id":"opencode/flint-40b-free","object":"model","created":1760659200,
  "owned_by":"opencode-router","name":"Flint 40B Free","context_length":262144,"max_output_tokens":65536,
  "capabilities":{"tools":true,"input":["text","image"],"output":["text"],"temperature":true},
  "reasoning":{"supported":true,"efforts":["low","medium","high","xhigh","max"],"default_effort":"medium"},
  "status":"active","enabled":true}]}
```
Disabled models are omitted; empty DB → `{"object":"list","data":[]}`. Models outside the authenticated key's
`allowed_models` allowlist are omitted as well (an empty allowlist means every enabled model), and
`GET /v1/models/:id` answers the same `404 model_not_found` for a forbidden id as for a missing/disabled one —
never `403 model_not_allowed` (the gateway does not advertise a model the key cannot call).
When the request carries a non-empty `anthropic-version` header (the Anthropic SDK sends it), the same route
answers the Anthropic list shape instead: `{"data":[{"type":"model","id":…,"display_name":…,"created_at":…}],
"first_id":…,"last_id":…,"has_more":false,"has_next_page":false}`, and `GET /v1/models/:id` answers the single
Anthropic model object. Both variants still write exactly one `request_logs` row on the `chat` surface.

### 2.5 Streaming
Forward SSE frames as they arrive (flush per frame, `Content-Type: text/event-stream`,
`Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`). Forward the original bytes:
a frame is decoded only to detect `x_opencode` / parse usage and re-encoded only when it is actually
rewritten, so invalid UTF-8 and a leading BOM reach the client unchanged. Every blank-line frame boundary is
recognized (`\n\n`, `\r\n\r\n`, `\r\n\n`, `\n\r\n`, `\r\r`), and a frame with several `data:` lines is decoded as
one payload so a multi-line `x_opencode` object is stripped too — including frames whose lines end in a bare
`CR`. `SseParser.push` detects those boundaries incrementally (including a CRLF/CR boundary split across
chunks) and `flush()` returns any buffered tail with its original bytes as `raw`. A single leading `\uFEFF`
on the first frame is ignored for field parsing only; `raw` and untouched forwarded bytes keep the BOM, and a
rewritten BOM-prefixed frame re-emits its BOM prefix. The usage extractor uses the same line endings
(`\r\n`, `\r`, `\n`), so a bare-CR frame is parsed for usage exactly like an LF frame. `request_timeout_ms` is a real
total deadline that covers the streamed body; `stream_idle_timeout_ms` (default `120000`, min `1000`) is the
idle gap between reads from the upstream, so a stalled upstream cannot hang the request: while the gateway
waits for a slow client to `drain`, the idle timer is suspended so a healthy upstream is never aborted as a
`504 upstream_timeout`. A client that stops reading long enough for the drain wait to expire ends the request
with `ok=false`, code `client_stalled` and status `499` (distinct from `client_aborted`, where the socket
actually closed). An unterminated SSE frame is capped at 1 MiB: on breach the upstream is aborted, the log row gets `upstream_frame_too_large`
with status `502`.
A read failure after the first frame was forwarded ends the partial stream and is logged `ok=false` with code
`stream_error` and the upstream status (normally `200`, because the response head is already flushed): the
response is already committed, so there is no retry, no failover and no error envelope, but the attempt row and
the provider failure/cooldown are still written. The logged/forwarded status is kept only for display: the
cooldown decision classifies `stream_error` (and `upstream_frame_too_large`) as a provider/transport fault, so
a provider that repeatedly truncates streams is cooled down and skipped rather than marked healthy. The same
failure before the first frame is the retryable
`upstream_body_failed` (or `502 upstream_timeout` on a deadline); a `2xx text/event-stream` body that drains
without a single frame is the retryable `502 upstream_not_streaming` instead.
While forwarding, feed bytes through `SseParser` to extract usage:
- chat: last chunk `usage` (also add `stream_options.include_usage = true` only when the client did not set
  `stream_options`/`include_usage` at all; an explicit `false` is forwarded unchanged and its usage stays `0`
  on the log row. The gateway never fabricates a usage frame the upstream did not send)
- responses: any terminal event that carries usage — `response.completed` (normal), `response.incomplete`
  (e.g. `max_output_tokens`) and `response.failed` — read from `response.usage`
  (`input_tokens`/`input_tokens_details.cached_tokens`, `output_tokens`/`output_tokens_details.reasoning_tokens`,
  `total_tokens`); an event without usage (or with `usage: null`) never clears a value already extracted
- messages: `message_delta` → `usage` (`input_tokens`/`output_tokens`, `cache_read_input_tokens`)
Record `ttfb_ms` (time to first byte) on the log row. Handle client aborts without crashing (destroy the
upstream body, log with `ok=false`, code `client_aborted`, status `499`). The same classification applies when
the client disconnects while a buffered upstream body is being read: no provider failure is recorded, no
cooldown is applied and no failover happens. An idle gap or the total deadline aborts the upstream: `504` +
code `upstream_timeout` while the response is still unsent, or
a `504` status on the already-flushed stream. Retryable failures honour an upstream `retry-after` header
(delta seconds or HTTP-date): the cooldown becomes `max(provider_cooldown_ms, retryAfter)` with
`retryAfter` clamped to one hour (`MAX_RETRY_AFTER_MS`). With a non-zero `upstream_response_max_bytes`, a
buffered non-streaming body over the cap aborts with `502 upstream_response_too_large`; `0` is unlimited and
streaming is never buffered.

### 2.6 Logging
One `request_logs` row per client request — `GET /v1/models` and `GET /v1/models/:id` included, logged with
the OpenAI (`chat`) surface — with:
`id` (uuid), `ts`, `key_id`, `key_name`,
`provider_id`/`provider_name` (winning provider), `model`, `surface` (`chat`/`responses`/`messages`/
`embeddings`), `stream`, `status`, `ok`,
`error_code`, `error_message`, `latency_ms`, `ttfb_ms`, token fields, `attempts`, `client_ip`, `user_agent`.
Cached responses log the cached provider and usage with `attempts=0` and `ttfb_ms=0`; the response carries
`x-opencode-router-cache: hit`.
Emit `ctx.events.emitRequestStart(...)` right after auth and `ctx.events.emitRequestEnd({log})` at the end.
Event emission is guarded centrally in `EventBus`: each listener runs in its own try/catch and a throwing
dashboard/SSE listener is logged as a warning without preventing later listeners or failing the caller. The
same helpers are used by the gateway, admin probes and scheduler. Upstream error messages redact URL userinfo and query strings, are stripped of control characters,
clamped to 500 characters and additionally scrubbed of the provider credential and any `Bearer …`/`sk-…`/
`x-api-key`-shaped token, so provider credentials never reach `request_logs.error_message`,
`providers.last_error` or a client-visible error body. The clamp/scrub runs at the single logging choke point
(`recordRequestLog`), so a gateway-generated message (connection error, body/stream failure, write failure)
cannot bypass it; the `unknown_endpoint` message is built from the parsed pathname only — never the raw
`request.url` query string — and clamped. An upstream error `type` that is not a known
gateway error type is recorded as `api_error`. An upstream `error.code` is equally untrusted: `sanitizeErrorCode`
strips control characters, trims, scrubs configured secrets and `Bearer`/`sk-`/`x-api-key`-shaped tokens, and
clamps to `MAX_ERROR_CODE_LENGTH` (128 characters); an empty result becomes `null`. `upstreamErrorFrom` applies
it before the code reaches a client body, and `recordRequestLog`, `newAttempt` and `logRejectedRequest` apply it
again as defence in depth, so `request_logs.error_code` and `request_attempts.error_code` stay bounded even for
gateway-generated codes.

Minimal logging is the default: request/response bodies are not stored at all (the old `log_store_bodies`
setting no longer exists), `user_agent` is truncated to 120 characters (`MAX_LOG_USER_AGENT_CHARS`), and a
request that succeeds on its first attempt stores **no** `request_attempts` row — the log row already
carries provider, status, latency and `attempts`, and `GET /admin/api/logs/:id` reconstructs that
one-entry timeline on read. Only failed attempts and failover attempts own a timeline row.
`log_retention_days` defaults to `3`, and `crates/okr-admin/src/retention.rs` sweeps retention once at boot and then
every local midnight, so a long-running server never keeps history past the configured window (a database
still holding the legacy `30` default is migrated once at boot, see §2 "Legacy defaults").

### 2.7 Usage accounting (token fields)

`request_logs` stores five independent token columns; none of them is derived from another at read time:

| Column | OpenAI chat / Responses | Anthropic messages |
| --- | --- | --- |
| `input_tokens` | `prompt_tokens` / `input_tokens` (cached prompt tokens are a **subset**, never added) | `input_tokens` (excludes both cache reads and cache writes, per Anthropic) |
| `output_tokens` | `completion_tokens` / `output_tokens` (reasoning tokens are a subset) | `output_tokens` |
| `reasoning_tokens` | `*_tokens_details.reasoning_tokens` (fallback: top-level `reasoning_tokens`) | absent |
| `cached_tokens` | `prompt_tokens_details.cached_tokens` / `input_tokens_details.cached_tokens` (cache **reads** only) | `cache_read_input_tokens + cache_creation_input_tokens`: the row has one cache column, so hits and writes are summed and the operator should read it as "cache activity" |
| `total_tokens` | upstream `total_tokens` when present, else `input_tokens + output_tokens` | derived `input_tokens + output_tokens` (Anthropic sends no total), so cache tokens are **not** included and `messages` totals are conservative |

Embeddings rows follow the OpenAI column: `usage.prompt_tokens` → `input_tokens`, `usage.total_tokens` →
`total_tokens`, and `output_tokens`/`reasoning_tokens` stay `0` because an embedding has no completion.

Cached/reasoning tokens are never added to `input_tokens`/`total_tokens`, so the dashboard's token KPIs cannot
double count a cache hit; the Logs page shows the cached number as its own field. A token-counting route
(`/v1/messages/count_tokens`, `/v1/responses/input_tokens`) never writes generation usage: its log row keeps
all token columns at `0` and still counts as exactly one request.

### 2.8 Gateway CORS (`GATEWAY_CORS_ORIGINS`, opt-in)

`GATEWAY_CORS_ORIGINS` is a comma-separated allowlist of **exact** browser origins
(`crates/okr-core/src/config.rs` → `parse_cors_origins`). Unset, empty or comma-only means CORS is disabled and the gateway
behaves exactly as it did before the feature: no `access-control-*` header is ever emitted and an `OPTIONS`
keeps its normal `401`/`405` answer. Every entry must be a bare `http(s)` origin as a browser serializes it
(`https://app.example.com`, `http://localhost:5173`), i.e. no `*`, path, query, fragment, trailing slash,
userinfo, uppercase scheme/host or whitespace. A malformed entry aborts the boot with a message naming its
position (the value itself is never echoed), and the allowlist is capped at 32 entries. `*` is never
accepted: `access-control-allow-origin` only ever echoes a configured origin, and
`access-control-allow-credentials` is never sent.

Only the gateway (`/v1/*`) is wrapped. Dashboard sessions, cookie rules and the CSRF guard on
`/admin/api/*` mutations are untouched: those paths never emit a CORS header.

**Preflight (documented one-row exception).** An `OPTIONS` request on any `/v1/*` path whose `Origin` is
allowlisted is answered `204` with `access-control-allow-origin` (the echoed origin), `vary: Origin`,
`access-control-allow-methods: GET, HEAD, POST, OPTIONS`,
`access-control-allow-headers` (the sanitized `access-control-request-headers` reflection — header-token
names only, deduped and capped; the fallback list is `authorization, content-type, x-api-key`) and
`access-control-max-age: 600`. It is answered **before** authentication, because a browser sends no API key
on a preflight, and it deliberately writes **no** `request_logs` row, emits **no** `request:start`/`request:end`
event and does **not** increment the active-request counter. That is the second documented exception to the
one-row/one-event-pair rule (§ Auth). An `OPTIONS` from an origin that is not allowlisted is not treated as a
preflight and follows the normal pipeline (so it still needs a key and still logs one row).

**Actual responses.** Every `/v1/*` response for an allowlisted `Origin` — success, error envelope, auth
rejection and proxied reply — carries `access-control-allow-origin: <origin>`, `vary: Origin` (merged with
any existing `Vary` value) and
`access-control-expose-headers: x-opencode-router-request-id, x-opencode-router-provider,
x-opencode-router-name, x-opencode-router-attempts, x-opencode-router-cooldown-until, retry-after`, so a
browser SDK can read the attribution/backoff headers. This includes router-owned buffered/streamed proxied
replies, whose response head bypasses the normal response middleware and therefore writes the same three
headers itself. Disabled CORS or a disallowed/absent origin adds nothing.

## 3. Admin API (`crates/okr-admin/**`, prefix `/admin/api`)

### Auth
- Session cookie `okr_session` = `"<sid>.<expiresAt>.<hmac>"` where
  `hmac = hmacSign(ctx.db.secret, "<sid>.<expiresAt>")`; store the session row (`ctx.repo.createSession`),
  verify the signature, the in-cookie `expiresAt` (an already-expired cookie is rejected before any DB
  lookup) and the DB row + expiry.
  Cookie flags: `httpOnly`, `sameSite: 'lax'`, `path: '/'`, `maxAge` = `sessionTtlMs/1000`,
  `secure` when the server-resolved request protocol is HTTPS (resolved from the socket, applying
  `TRUST_PROXY` only for trusted peers) or `PUBLIC_URL` starts with `https://`. `is_secure_request` never
  re-reads a raw `X-Forwarded-Proto` header itself, so a direct untrusted peer cannot force `Secure`.
- Public endpoints: `POST /admin/api/login`, `POST /admin/api/logout`, `GET /admin/api/session`.
  `/login` and `/settings/password` accept at most 4096 bytes (`413` above it) and reject passwords longer
  than 200 characters with `400`. `POST /logout` is public and needs no body: its route `bodyLimit` is
  1024 bytes, so an oversized anonymous logout is rejected `413` before the handler runs. Authenticated admin
  JSON mutations share a 64 KiB `bodyLimit` (`413` above it), except `POST /settings/password` and
  `POST /settings/export` (credentials-only, 4 KiB) and `POST /settings/import` (the snapshot payload, 16 MiB).
- Every other `/admin/api/*` route requires a valid session → else `401 {error:{message,code:'unauthorized'}}`.
  Session-authenticated mutating requests (`POST`/`PUT`/`PATCH`/`DELETE`) are additionally CSRF-guarded: a
  present `Origin` header whose host differs from the request host (or from the `PUBLIC_URL` host when that is
  configured), or `Sec-Fetch-Site: cross-site`, is rejected with `403 cross_site_request` before any state
  change. Requests without those headers (CLI, the e2e suite, same-origin navigation) are unaffected, and the
  public `POST /admin/api/login` is never gated by this check.
- `POST /admin/api/login {password}`: verify with `verify_dashboard_password` (`crates/okr-admin/src/seed.rs`);
  brute-force guard: max 10 failed attempts per IP and 500 failed attempts per process per 5 minutes →
  `429` with `Retry-After` (seconds) and `{error:{code:'too_many_attempts',retryAfter}}`; on success create
  session, `repo.audit(...)`, return `{ok:true, expiresAt}`. The per-IP limit is the primary defence; the
  higher process-wide limit only bounds a distributed attack, so a single attacker cannot lock the operator
  out of the dashboard cheaply. Password verification on request paths uses the asynchronous scrypt verifier
  (`verify_dashboard_password_async`, which runs scrypt on the blocking thread pool) so it stays off the async workers.
- `POST /admin/api/logout` clears the cookie + deletes the session row. When a session resolves, the audit row
  is attributed explicitly to `session:<id>` (the revoked session), not to the generic `dashboard` fallback
  of a public route.
- `GET /admin/api/session` → `{authenticated, expiresAt?, version:APP_VERSION, uptimeMs, startedAt}` (never
  401); `APP_VERSION` is compiled from the workspace `Cargo.toml` (`CARGO_PKG_VERSION`, `crates/okr-server/src/health.rs`), not a hard-coded literal.
- `HttpError` messages are returned to the client as-is, including `5xx`; only unexpected errors are masked
  as `500 internal_error` (with driver/stack detail kept server-side). A framework validation error is answered
  as `400 {error:{message:'Invalid request',code:'invalid_request'}}` so route/schema text is never echoed,
  and every other non-`HttpError` 4xx is masked the same way: an internal framework error code is rewritten to
  `invalid_request`, so framework/driver text never reaches the dashboard. An authored code set
  by one of our own helpers is preserved.

**Root routes and error masking.** The root error handler is registered **before** `/health`, `/metrics`,
static assets and the SPA fallback, and the `/v1` and `/admin/api` scopes keep their own handlers. On the root
routes an authored `ApiError` keeps its status/envelope; any unexpected non-authored `5xx` is logged
server-side and answered `{error:{message:'Internal server error',code:'internal_error'}}` (or the
gateway-shaped equivalent for `/v1/*`), never with the raw SQLite/driver message. Unexpected non-authored 4xx
errors are masked as `invalid_request` where the admin scope owns them.

### Endpoints (all JSON; errors use `{error:{message,code}}`)
**Bootstrap / stats**
- `GET /admin/api/bootstrap` → `{version, uptimeMs, startedAt, gatewayReady, hasProviders, hasApiKeys, hasModels, providerCount, modelCount, keyCount, syncedAt, syncProviderId, activeRequests, settings}`.
- `GET /admin/api/stats?window=1h|6h|24h|7d|30d` → `Repo.statsOverview(...)` output (including exact
  `requestsLast60s`/`errorsLast60s` counts and `activeRequests`) plus
  `{health:{status,activeRequests,providers:[{id,name,status,enabled,cooldownUntil,lastLatencyMs,successCount,failureCount,lastError,lastCheckedAt}], modelsEnabled, keysActive}, window}`.
  `activeRequests` is snapshotted once per request, so the (possibly cached) aggregate body and
  `health.activeRequests` always agree within one response. A missing `window` defaults to `1h`; an unknown
  value or a repeated `window` parameter is `400 invalid_request` instead of silently returning `1h`.
- `GET /admin/api/events` (SSE) → emits `request:start`, `request:end`, `provider:update`, plus a
  `stats` heartbeat every 5s with `{activeRequests, requestsLast60s, errorsLast60s}`. Writes apply
  per-client backpressure (bounded queue + `drain` resume; the stream is ended after repeated stalls). A
  flush whose `raw.write()` fails keeps draining and re-arms the `drain` listener, so later frames queue
  behind the unflushed ones instead of overtaking them (event order is never inverted).
  The session row is re-validated on every heartbeat and the stream is closed when the session disappears or
  expires; at most 32 concurrent streams are allowed, above that the endpoint answers `503 too_many_streams`.
  A heartbeat that throws (e.g. a database error inside the count query) is logged, never rethrown, and closes
  only that stream after three consecutive failures — an exception escaping a timer callback would kill the
  process. The heartbeat counts come from one `recentCounts(60s)` statement, shared by every connected client
  through a ~1 s memo, instead of two `COUNT(*)` scans per client per tick.
  `GET /admin/api/stats` is served from a short (~2s) TTL cache, and that cache plus the heartbeat memo are
  invalidated by the mutations that change the numbers (`DELETE /admin/api/logs`, `POST /admin/api/logs/prune`,
  `POST /admin/api/settings/import`), so the dashboard cannot keep showing cleared traffic.
- `GET /admin/api/activity?limit=20` → merged recent log rows + provider state changes. `limit` is validated
  like the logs route (`1..500`; a non-integer or out-of-range value is `400 invalid_request`).
- `GET /admin/api/diagnostics` → self-check report:
  `{scheduler:{running,lastSyncAt,lastSyncError,nextSyncInMs,lastRecoveryAt,lastBackupAt,lastBackupError},
  storage:{dbPath,walSizeBytes,dbSizeBytes,busyTimeoutMs,logRows,attemptRows,sessionRows,oldestLogTs},
  checks:[{id,status:'ok'|'warn'|'fail',detail}]}`. Check ids: `password.default` (warn while the shipped
  literal `123456` is in use — a custom `DASHBOARD_PASSWORD` bootstrap is not flagged), `providers.enabled`,
  `keys.active`, `models.enabled`, `version.schema`
  (`PRAGMA user_version` vs `SCHEMA_VERSION` **and** the presence of every expected table, including
  `schema_meta`, `request_logs_archive`, `api_key_usage` and `request_attempts`; a `user_version`
  **newer** than this build is reported as the mismatch, because the data file was written by a newer
  release), `clock.skew` (newest log/audit timestamp more than 60 s in
  the future) and `providers.cooldown`. `scheduler.nextSyncInMs` is `null` when the scheduler is stopped or
  `auto_sync_models=false`. Session-protected like every other `/admin/api/*` route. Every read it performs is
  guarded, so a database missing a table still yields a report (with `version.schema` = `warn`) instead of a
  `500` — that is the situation the endpoint exists to diagnose.
  The request-path handler uses the asynchronous scrypt verifier for `password.default`; the synchronous
  `buildDiagnostics()` remains for startup/tests.

**Providers**
- `GET /admin/api/providers` → `{providers:[{id,name,baseUrl,apiKeyMasked,hasApiKey,enabled,priority,status,cooldownUntil,lastError,lastCheckedAt,lastLatencyMs,successCount,failureCount,createdAt,updatedAt,headerNames,modelAliases,maxConcurrency,weight}]}` (never return raw keys or custom header values).
  `apiKeyMasked` reveals at most 4 characters and is `****` for keys shorter than 12 characters.
- `POST /admin/api/providers {id?, name, baseUrl, apiKey, enabled?, priority?, headers?, modelAliases?, maxConcurrency?, weight?}` → `{provider}` (validate: name and baseUrl required, baseUrl must start with http:// or https://, apiKey required; `id`/`name`/`baseUrl` reject control characters, `baseUrl` rejects userinfo; shared caps: `id` ≤ 64 chars, `name` ≤ 120 chars, `baseUrl` ≤ 2000 chars and `priority` an integer `0`…`10000`; custom headers reject reserved/hop-by-hop names and non-printable-ASCII values; aliases map model ids; concurrency is 0…1000; weight is 1…100).
  `apiKey` must additionally be a non-empty printable ASCII string (`0x20`–`0x7E`) of at most 4096 characters (control
  characters, NUL/CR/LF and other byte ranges that would make an HTTP header value invalid are rejected with
  `400 invalid_request`, without echoing the submitted value).
- `PATCH /admin/api/providers/:id {name?, baseUrl?, apiKey?, enabled?, priority?, headers?, modelAliases?, maxConcurrency?, weight?}` → `{provider}`.
  Changing `baseUrl`, `apiKey` or `enabled` resets `status='unknown'` and `cooldownUntil=null`.
- `DELETE /admin/api/providers/:id` → `{ok:true, modelsRemoved}` — the provider's **synced** models are removed
  (`modelsRemoved` counts only those), a manual model that referenced the provider survives with its
  `provider_id` cleared (manual rows are never deleted), and a `models_sync_provider_id` pointing at it is
  cleared, all in the same transaction. The delete also bumps the process config generation, so a model sync
  that was probing this provider concurrently aborts with `409 config_changed` instead of resurrecting rows.
- `POST /admin/api/providers/:id/test` → `{ok, status, latencyMs, models:number, error:null|string}` (GET `{baseUrl}/models`).
- `POST /admin/api/providers/:id/test-model {model}` and `POST /admin/api/providers/test-model {baseUrl, apiKey?, id?, model}` → `{ok, status, latencyMs, error, kind}`; sends one minimal non-streaming `/chat/completions` request (model-level 4xx does not cool the provider).
  A failed test updates the provider's status/failure counters/`lastError` and emits `provider:update`,
  exactly like a gateway failure. The detailed upstream error text kept for the server log is scrubbed of
  the provider credential (A-05 policy), so a provider echoing the request cannot leak its key into a log
  line, `providers.last_error` or a client-visible body. The probe body is capped: `upstream_response_max_bytes`
  when it is non-zero, otherwise 8 MiB (`DEFAULT_PROBE_MAX_BYTES`); a larger catalog fails the probe with a
  generic client-facing error (detail server-side only) instead of buffering an unbounded body. A **non-2xx**
  probe body is read through the same cap (never above the 256 KiB error-body ceiling), so a provider answering
  `503` with a huge body cannot exhaust memory before the log excerpt is built.
- `POST /admin/api/providers/test {baseUrl, apiKey?, id?}` → same shape, before saving. When `apiKey` is
  omitted and `id` names a stored provider, the stored key is reused **only** when the draft `baseUrl` origin
  equals the stored provider's origin (otherwise `400 api_key_required`); `404` for an unknown `id`, `400`
  when neither is given. The draft probe honours `upstream_response_max_bytes` exactly like the stored-provider
  test/sync path. A failed draft probe logs only `redactUrl(baseUrl)` (origin + path, never userinfo or query
  string), and provider create/update audit details likewise store only the redacted URL.
- `POST /admin/api/providers/:id/sync-models` → `{added, updated, removed, total, providerId, syncedAt}`.
  Test **and** sync (routes + scheduler) resolve the URL and refuse loopback/link-local/private hosts unless
  `PROVIDER_ALLOW_PRIVATE_HOSTS=true` (SSRF guard).

**Models**
- `GET /admin/api/models` → `{models:[ModelRow...], syncedAt, syncProviderId, providers:[{id,name}]}`.
- `POST /admin/api/models {id, name?, contextLength?, maxOutputTokens?, capabilities?, reasoning?, enabled?}` → `{model}` (source `manual`; `409` when the id exists; `id` and `name` are capped at 200 characters on both the create route and the snapshot import). `contextLength`/`maxOutputTokens` are optional non-negative safe integers or `null` (fractions, non-canonical strings and unsafe values are `400`). `capabilities` and `reasoning` use the shared strict metadata validators: when present, `tools`/`temperature`/`supported` must be booleans, `input`/`output` are arrays of at most 16 non-empty strings of at most 32 characters each (trimmed, deduped, control characters rejected; empty canonicalizes to `["text"]`), `efforts` has at most 16 entries from `EFFORT_LEVELS` (trimmed, deduped), and a non-null `defaultEffort` must be advertised by the same model. The same rules apply to snapshot import and provider sync normalization, so a route-created model always re-imports.
- `PATCH /admin/api/models/:id {...}` → `{model}`.
- `DELETE /admin/api/models/:id` → `{ok:true}`.
- `POST /admin/api/models/bulk {action:'enable'|'disable'|'delete', ids:[...]}` → `{updated}`; `ids` is capped
  at 1000 entries (`400` above) and the action is applied as one set-based statement inside a transaction.
- `POST /admin/api/models/sync {providerId?}` → per-provider result `{added, updated, removed, total,
  providerId, syncedAt}` plus an additive
  `providers:[{providerId,providerName,ok,added,updated,removed,total,latencyMs,error,warning}]`
  listing every provider that was synced. Without `providerId` **every enabled provider** is synced (one
  transaction per provider, so one failure does not abort the others) and the top-level counters are the
  sum; with `providerId` only that provider is synced. `400` when no provider exists.
  A failed provider entry carries the measured `latencyMs` (not `0`) and its probe failure is logged exactly
  once; the client-facing `error` stays the generic sync message, with upstream detail kept server-side.
  Sync semantics: upsert every model reported upstream with `source='sync'`, `providerId`, and delete
  rows with `source='sync'` from that provider that no longer exist upstream. Manual rows are never deleted.
  A `source='sync'` row already owned by a *different* provider is neither re-attributed nor deleted by this
  provider's sync (only its owner's sync garbage-collects it). A `2xx` response whose body does not contain a
  recognizable model array (for example `{}` or an HTML error page) is treated as a **skipped** sync: no row is
  deleted and `models_synced_at` is not advanced, and the result carries
  `warning: 'Upstream returned no recognizable model list; the synced catalog was left unchanged'`
  (also `providers[].warning`); hard failures such as a network error or a non-2xx status keep
  `providers[].error`. An explicit
  empty array (`{"data":[]}`) is a legitimate empty catalog and prunes. A successful per-provider round-trip
  refreshes that provider's health counters (`recordProviderSuccess`) and emits `provider:update`, exactly
  like the single-provider branch; a skipped (unrecognized) catalog does neither. Record `models_synced_at` +
  `models_sync_provider_id` in settings for the single-provider case. An in-flight sync re-checks the
  provider row and a process-level config generation inside its write transaction: if the provider was deleted
  or a snapshot was imported while the upstream probe ran, it writes nothing and the route answers
  `409 config_changed` ("Provider configuration changed while syncing models; nothing was written"). The
  multi-provider stamp update also verifies the generation before writing, so it cannot overwrite a restored
  snapshot. Synced catalog entries are normalized strictly: blank/control/over-long ids are skipped, names are
  trimmed/control-checked/capped at 200, numeric metadata must be a non-negative safe integer (malformed values
  become `null`), and capabilities/reasoning are salvaged into canonical, re-importable values.

**API keys**
- `GET /admin/api/keys` → `{keys:[{id,name,prefix,suffix,enabled,requestCount,lastUsedAt,createdAt,revokedAt,rateLimitRpm,allowedModels,allowedCidrs,allowedSurfaces,expiresAt,...quota limits/usage}]}`; `expiresAt` is epoch ms or `null` (never expires).
- `POST /admin/api/keys {name, rateLimitRpm?, allowedModels?, allowedCidrs?, allowedSurfaces?, expiresAt?, dailyRequestLimit?, dailyTokenLimit?, monthlyTokenLimit?}` → `{key, plaintext}` — plaintext returned
  **once** (`name` ≤ 120 characters). `rateLimitRpm` is an integer `0`…`100000` (`0` = unlimited) and
  `allowedModels` is an array of at most 200 non-empty exact model ids of at most 200 characters each with no
  control characters and with duplicates collapsed; an empty array means every model. `allowedCidrs` is an
  array of at most 64 IP/CIDR strings of at most 64 characters (bare IPs canonicalize to `/32` or `/128`,
  duplicates collapse; empty = any client) and `allowedSurfaces` is an array of at most 8 distinct values
  from `chat`, `responses`, `messages`, `embeddings`, `models` (empty = all). Invalid values are
  `400 invalid_request` and are never echoed back. Defaults: `rateLimitRpm: 0`, `allowedModels: []`,
  `expiresAt: null`. `expiresAt` accepts an ISO timestamp or epoch milliseconds and must be in the future on
  create/update (`null`/omitted = never expires); malformed, non-finite or past values are `400`.
- `PATCH /admin/api/keys/:id {name?, enabled?, rateLimitRpm?, allowedModels?, allowedCidrs?, allowedSurfaces?, expiresAt?, quota limits?}` → `{key}`. An omitted field
  keeps its stored value; `allowedModels: []`/`allowedCidrs: []`/`allowedSurfaces: []` clear the corresponding allowlist and `expiresAt: null`
  clears expiry. Setting `enabled: true` on a revoked key is `409 key_revoked` (a revoked key can never
  authenticate again); create a new key instead.
- `POST /admin/api/keys/:id/revoke` → `{key}` (sets `revokedAt`, disables).
- `POST /admin/api/keys/:id/rotate` → `{key, plaintext}` — replaces the stored hash with a new plaintext
  (returned exactly once) while keeping the id, name, counters, limits and expiry; disabled non-revoked keys
  may rotate, revoked keys answer `409 key_revoked` and keep their hash; `404 key_not_found` for unknown ids.
- `DELETE /admin/api/keys/:id` → `{ok:true}`; `404 key_not_found` for unknown ids.

**Logs**
- `GET /admin/api/logs?limit&offset&surface&model&providerId&keyId&ok&stream&search&since&until` →
  `{logs:[...], total, limit, offset}`. `surface` accepts exactly the gateway surface values
  (`chat`, `responses`, `messages`, `embeddings`); anything else is `400 invalid_request`. `model` is a case-insensitive **contains** match (the dashboard labels
  it "Model contains"); `%` and `_` in the value are matched literally. `search` is a substring scan over
  `model`/`key_name`/`provider_name`/`error_message`; a term longer than 200 characters is rejected with
  `400 invalid_request` at the route (the repository layer additionally truncates as defence in depth).
  `since`/`until` accept epoch milliseconds or an ISO date and must be finite and in range
  (`400 invalid_request` otherwise).
- `GET /admin/api/logs/:id` → `{log, attempts:[...]}` (`404` when missing).
- `DELETE /admin/api/logs` → `{ok:true, removed}`; `POST /admin/api/logs/prune {days}` → `{removed}`.
  `days` is a strict integer `1..3650`: fractional values, `"1e2"` and partial strings are `400`, not
  truncated.
- `GET /admin/api/logs/export?format=json|csv|ndjson` → file download of the current filter. `json` and
  `csv` are capped at 500 rows; when the cap truncates the result the response carries
  `X-Export-Truncated`. CSV cells starting with a formula trigger (`=`, `+`, `-`, `@`, tab, CR) are
  prefixed with `'` before quoting. `ndjson` streams every matching row without the 500-row cap:
  `content-type: application/x-ndjson; charset=utf-8`, `content-disposition: attachment;
  filename="opencode-router-logs-<stamp>.ndjson"`, `cache-control: no-store`, one JSON log object per
  line, read in 500-row pages until the filter is exhausted (a page read error ends the stream); it
  carries no `X-Export-Truncated` header and audits `log.export` with `format=ndjson streaming`.
  A repeated `format` parameter is `400 invalid_request` (same repeated-query rule as the other filters).

**Settings**
- `GET /admin/api/settings` → `{settings, passwordSet, sessions:[{id,createdAt,expiresAt,lastSeenAt,clientIp,userAgent,current}], dbPath, dataDir, version, uptimeMs, counts}`
  (`sessions` lists at most the 50 newest sessions; `passwordSet` reports whether a dashboard password hash exists).
  The response also includes `scheduler` (`{running,lastSyncAt,lastSyncError,nextSyncInMs,lastRecoveryAt,lastBackupAt,lastBackupError}`).
  `counts` is the documented dashboard contract — exactly `{providers, models, modelsEnabled, keys, logs,
  sessions, audit}`: every provider/model row, the enabled-model count, every gateway key row, every
  `request_logs` row, the number of **unexpired** session rows (`countActiveSessions()`, not the 50-row page)
  and every audit row. Raw table names are never published.
- `PATCH /admin/api/settings {..known keys..}` → `{settings, changed, ignored}`. Every entry is validated
  first and valid ones are applied in one transaction, so one bad value changes nothing. Unknown keys —
  inherited object properties such as `constructor` included — are reported as `ignored`;
  `log_store_bodies` no longer exists and is also reported as `ignored`. Ranges include
  `audit_retention_days` 1..3650, `stream_idle_timeout_ms` 1000..3600000 and
  `upstream_response_max_bytes` exactly `0` or 1024..1073741824; `response_cache_ttl_ms` 1000..86400000,
  `response_cache_max_entries` 1..10000, `backup_interval_ms` 60000..2592000000, `backup_keep` 1..100,
  `alert_error_rate_threshold_percent` 0..100; boolean settings `response_cache_enabled`,
  `auto_backup_enabled`, `alert_event_quota`, `alert_event_rate_limit`; `upstream_user_agent` rejects
  control characters. Integer settings use strict parsing: fractions, `"1e2"`, partial strings and unsafe
  values are `400` instead of being truncated. The route body is capped at 64 KiB; a patch with more than
  128 entries, or more than 32 unknown/ignored keys (or over 1024 ignored-key characters total), is
  `413 payload_too_large` so a huge unrecognized object is never materialized or echoed.
- `POST /admin/api/settings/password {currentPassword, newPassword}` → `{ok:true}` (`400` wrong current,
  `400` when shorter than 8 chars or equal to the shipped default); invalidates all other sessions. Wrong `currentPassword` values share the
  per-session transfer limiter: the 11th failure within 5 minutes answers `429 too_many_attempts` with
  `Retry-After`, failures are audited as `settings.password.denied` (the throttled rejection as
  `settings.password.throttled`) and a success clears that session's bucket.
- `DELETE /admin/api/settings/sessions` → `{ok:true, revoked}` (revokes **every** other session, not just the
  50 newest; keeps the current session).
- `DELETE /admin/api/settings/sessions/:id` → `{ok:true, revoked:1}` for one session by id;
  `400 cannot_revoke_current` for the caller's own session and `404 session_not_found` otherwise.
- `POST /admin/api/settings/rotate-secret` → `{ok:true, secret}` — refuse with `409 secret_from_env` when
  `ROUTER_SECRET` is set, because the environment value would win on the next restart. Otherwise generate a
  new secret, persist it to `<dataDir>/.secret` **before** swapping the in-memory `ctx.db.secret`, then
  invalidate all dashboard sessions and return the new secret so the operator can store it (response carries
  `cache-control: no-store`). The file is written `0600` and re-`chmod`ed to `0600` afterwards, because the
  `mode` option only applies when the file is created. Gateway key hashes are sha256 of the plaintext, so
  existing keys keep working.
- `POST /admin/api/alerts/test` → `{ok:true}` sends a signed test payload to the configured alert webhook;
  `400 invalid_request` when no webhook URL is configured; a transport failure or non-2xx delivery answer is
  `502 alert_delivery_failed` and is audited as `alerts.test.failed`. Webhook settings are `alert_webhook_url`,
  `alert_webhook_secret`, `alert_min_severity`, `alert_event_quota`, `alert_event_rate_limit` and
  `alert_error_rate_threshold_percent`; the URL passes the DNS-resolved SSRF guard on save and again before
  delivery. Payloads contain sanitized metadata only and are HMAC-SHA256 signed in
  `x-opencode-router-signature` when a secret is set. Events: provider state changes/all-providers-failed
  (existing), `key.quota.exhausted` (gated by `alert_event_quota`, severity error), `key.rate_limited` and
  `provider.rate_limited` (gated by `alert_event_rate_limit`, severity warn), and `request.error_rate` when the
  rolling 5-minute error rate strictly exceeds `alert_error_rate_threshold_percent` (`0` disables; 60s dedupe).
  The GET settings view never returns the webhook secret, only `alertWebhookSecretSet`.
- `GET /admin/api/audit?limit&offset&action&actor&since&until` → `{items, total, limit, offset}`.
  `limit` is `1..500` (default `100`) and `offset` `0..1000000` (default `0`), both strict integers; a repeated
  filter parameter or an out-of-range value is `400 invalid_request`. `action` is a literal **prefix** match
  (for example `provider.`), `actor` is exact, and `since`/`until` accept epoch milliseconds or an ISO date;
  `action`/`actor` are capped at 200 characters, and LIKE metacharacters in `action` are escaped. Results are
  ordered newest first (`ts DESC, rowid DESC`) with a stable `total`.
- `GET /admin/api/audit/export?format=json|csv&action&actor&since&until` → file download using the same
  filters. `format` defaults to `json` and is validated (`json`/`csv`; repeated parameter rejected); the
  export is capped at 5000 rows and carries `x-export-truncated: true` when more matched. JSON is
  `{exportedAt, total, count, truncated, items}` under `content-type: application/json`; CSV has the columns
  `id,ts,iso,actor,action,target,detail`, uses `csvEscape` (formula-leading cells prefixed with `'`) and CRLF
  records. Both set an attachment `content-disposition` with an `opencode-router-audit-<stamp>` filename and
  audit the export as `audit.export` with the format/row/total counts (no exported secrets beyond what the
  audit row already contains).
- `POST /admin/api/settings/export {password, encrypt?}` → JSON snapshot download (headers
  `content-type: application/json`, `content-disposition: attachment; filename="opencode-router-settings-<stamp>.json"`,
  `cache-control: no-store`). The snapshot is
  `{kind:'opencode-router.settings', version:1, exportedAt, app:{name,version}, settings, providers, models, apiKeys}`:
  all **known** settings (`DEFAULT_SETTINGS_ENTRIES` + the two internal model-sync keys) **including
  `dashboard_password_hash`**, every provider (with its plaintext `apiKey`), every
  model and every gateway key row (with `keyHash`, since the plaintext exists only at creation, plus
  `rateLimitRpm`, `allowedModels`, `allowedCidrs`, `allowedSurfaces`, quota limits and `expiresAt`). Request
  logs, audit rows and sessions are never exported. Requires a valid dashboard session and the password
  again (`401 invalid_password` otherwise); after 10 wrong passwords in 5 minutes one session gets
  `429 too_many_attempts` (with `Retry-After`) on both transfer routes, so the endpoints cannot be used as a
  password oracle; the bucket is the same per-session limiter `POST /admin/api/settings/password` uses and a
  success clears it; the action is audited as `settings.export`.
  Encryption is the default: omitting `encrypt` (or `encrypt:true`) returns an AES-256-GCM envelope; only an
  explicit `encrypt:false` returns the plaintext snapshot. The envelope is
  `{kind:'opencode-router.settings.encrypted', version:1, kdf:{name:'scrypt',N,r,p,salt}, cipher:'aes-256-gcm', iv, tag, data}`
  whose key is derived from the dashboard password; `import` accepts either the plain snapshot or this
  envelope (decrypting it with the supplied password) and rejects tampering/wrong passwords with 400.
  Export refuses configurations exceeding the import caps or the 16 MiB body ceiling with
  `413 payload_too_large` instead of producing a backup its own import would reject.
- `POST /admin/api/settings/import {password, data}` where `data` is such a snapshot → `{ok:true,
  imported:{settings,providers,models,apiKeys}, sessionsRevoked}`. The whole configuration is replaced in
  one transaction (`Repo.restoreSnapshot`); logs, audit rows and the signing secret are untouched. Unknown
  or malformed fields are rejected with `400 invalid_request` (never partially applied), the snapshot
  `kind`/`version` must match, provider URLs still pass the SSRF guard, duplicates and oversized collections
  (500 providers / 20 000 models / 1 000 keys) are refused, the body is capped at 16 MiB, and an empty
  `dashboard_password_hash` keeps the current password instead of resetting it — an invariant enforced inside
  `Repo.restoreSnapshot` itself (not only by the snapshot parser), so no future caller can silently
  reintroduce the shipped default password. Every imported setting runs
  through the **same validator as `PATCH /admin/api/settings`** (`validateSetting`): a range or boolean that
  the PATCH route rejects (`log_retention_days:'0'`, `request_timeout_ms:'999999999'`,
  `upstream_response_max_bytes:'1023'`, `auto_sync_models:'lol'`, control characters in `upstream_user_agent`)
  is a `400` and nothing is applied; booleans are normalized, and only `dashboard_password_hash` plus the two
  internal bookkeeping keys stay on the raw path. The hash itself is still validated:
  `^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$` with `N` a power of two inside the verifiable
  2^14…2^20 band (and under the 32 MiB scrypt memory ceiling), `r`/`p` in 1…32, canonical base64url for both
  fragments, and a decoded salt of at least 16 bytes and derived key of at least 32 bytes — otherwise
  `400 invalid_request` and the stored password is unchanged. A syntactically valid fragment that decodes
  empty/short is rejected, so import cannot install a hash that would lock out the dashboard.
  `verify_password` and the async verifier apply the same decoded validation, so a legacy/out-of-band hash
  answers `invalid_password` instead of accepting every password or throwing a masked 500. Imported providers,
  models and keys go through the **same
  field validators as their create/PATCH routes** (`crates/okr-admin/src/util.rs`): `apiKey` printable ASCII ≤ 4096 chars,
  `baseUrl` http(s) without userinfo and ≤ 2000 chars, provider `id` ≤ 64 / `name` ≤ 120,
  `priority` an integer `0`…`10000`, model `id`/`name` ≤ 200, key `name` ≤ 120 and the key request
  budget/allowlist (`rateLimitRpm` `0`…`100000`, `allowedModels` ≤ 200 exact ids — so an exported snapshot always
  re-imports and nothing is more permissive), key restrictions (`allowedCidrs` ≤ 64, `allowedSurfaces` ≤ 8 from
  the canonical surface list), and imported numeric fields
  must be non-negative integers — a fractional or present-but-unparsable value is a `400` (absent/`null` is
  still allowed). An exported snapshot therefore always re-imports, and no import path is more permissive than
  the route it mirrors; a snapshot written before generation 3 may omit the two key-limit fields, which then
  restore as `0` (unlimited) and `[]` (every model); a snapshot that omits `expiresAt` restores as
  never-expiring, while an explicitly past expiry is preserved (it only makes the key unusable at auth time).
  Snapshot keys also carry `dailyRequestLimit`, `dailyTokenLimit` and `monthlyTokenLimit` (all `0` when
  omitted by an older snapshot); providers carry optional `headers`, `modelAliases`, `maxConcurrency` and
  `weight`. Synced models must reference a provider present in the snapshot and enabled keys must not also
  carry `revokedAt`.
  The admin-internal bookkeeping keys an export writes (`models_synced_at`,
  `models_sync_provider_id`) are accepted so a snapshot always re-imports. A successful import also invalidates the stats TTL cache and the SSE heartbeat memo, resets
  the round-robin rotation cursor and drops the transfer rate-limit buckets, so no derived process state keeps
  pointing at the replaced configuration. Every other dashboard
  session is revoked (the caller's own session stays valid). Audited as `settings.import`.
- Audit every mutating admin action with `repo.audit(actor, action, target, detail)`: the actor is
  `session:<id>` on session-protected routes, the created session's id on `POST /admin/api/login` (a public
  route, so it is passed explicitly rather than falling back to `dashboard`), `session:<revoked-id>` for a
  resolved public logout, and `dashboard` on any other request-less call; the client IP is recorded in the
  detail. Audit rows are pruned by `audit_retention_days`, not by `log_retention_days`. One central `audit()`
  path bounds every caller: control characters in `target`/`detail` are folded to spaces, `target` is capped
  at 200 characters and `detail` (including the appended `ip=`) at 1000. The same 120-character bound is used
  for the gateway log `user_agent`, failed-login audit details and `sessions.user_agent`.
- `touchSession` throttling: `sessions.last_seen_at` is refreshed at most once per session per 30s, so the
  dashboard's polling cannot turn every authenticated GET into a SQLite writer. The throttle timestamp is
  recorded only **after** a successful write and the write itself is non-fatal (a failure is logged), so a
  database hiccup can neither suppress the next 30 s of touches nor turn an authenticated request into a `500`.
- Expired transfer rate-limit buckets (settings export/import password attempts) are pruned when a failure is
  recorded, so entries for sessions deleted by logout/rotate/import do not accumulate.

### Metrics (`GET /metrics`, root route)
Opt-in Prometheus scrape endpoint, unlocked by `METRICS_TOKEN` (`crates/okr-admin/src/metrics.rs`). Without a token
the route answers `404 not_found` (it does not advertise itself); with one configured, a request must carry
`Authorization: Bearer <token>` or `X-Metrics-Token: <token>` (constant-time comparison) or it gets
`401 unauthorized` with `WWW-Authenticate`. A successful scrape returns `text/plain; version=0.0.4` with
`cache-control: no-store` and no `request_logs` row (it is not a gateway request).

Families: `opencode_router_up`, `opencode_router_uptime_seconds`, `opencode_router_active_requests`,
`opencode_router_requests_last_60s`, `opencode_router_errors_last_60s`,
`opencode_router_requests{surface}` / `_request_errors{surface}` / `_responses{status}` /
`_tokens{kind}` / `_latency_ms{quantile}` / `_ttfb_ms_avg` / `_success_rate` (trailing
`METRICS_WINDOW_MS` = 1 hour, gauges, never derived counters), `opencode_router_providers_enabled`,
`opencode_router_providers_total`, `opencode_router_provider_health{provider,name,status}`,
`opencode_router_provider_cooldown_seconds{provider,name}`,
`opencode_router_provider_success_total{provider,name}` / `_failure_total` (lifetime counters from the
provider row), `opencode_router_provider_requests{provider,name}` / `_latency_ms_avg`,
`opencode_router_models_enabled`, `opencode_router_models_total`, `opencode_router_keys_total`,
`opencode_router_sessions_active` and `opencode_router_storage_rows{table}`. Label values are escaped and
non-finite numbers are reported as `0`, so the payload always parses. `statsOverview` sorts the window's
latencies, so the scrape interval should be ≥ 15 s.

### Scheduler (`crates/okr-admin/src/scheduler.rs`)
`start_scheduler(&AdminState)` returns a `SchedulerHandle` whose `stop()`/`Drop` aborts its tasks. It:
- every `model_sync_interval_ms` (default 3h, min 30s) syncs models when `auto_sync_models=true` — automatic
  sync is **off by default**, so the scheduler only probes cooldowns until the operator enables it — and an
  enabled provider exists (all enabled providers, see §3 Models). `runtime.lastSyncError` is derived from
  the per-provider outcomes: it is `null` only when every provider succeeded; otherwise it lists each failed
  provider's name and client-safe error/warning joined with `; `, capped at 1000 characters, so total upstream
  failure is visible in diagnostics instead of looking healthy. It is cleared by a later all-success run;
- probes providers whose cooldown is active and clears the cooldown when the probe succeeds; at most 3 probes
  run per tick and an in-memory cursor (reset on process restart) rotates through the cooling-down set, so providers beyond the first
  three are not starved. The candidate filter is `enabled && cooldown_until !== null && cooldown_until <= now`
  — deliberately **not** the `status` column, because a network/timeout/`408`/`409`/`425`/`3xx` failure stores
  `status='error'` together with a live cooldown and must still be recoverable. A **failed** recovery probe
  applies `max(5 min, provider_cooldown_ms)` as its next cooldown (monotonic, so the deadline cannot be
  shortened), which stops a permanently dead provider from being network-probed every 30 s forever.
  Probes go through the same SSRF guard as the admin test/sync routes, and the probe body is capped (§3
  Providers). Probe success is conditional like the gateway path (`recordProviderSuccess` returns whether
  the provider became healthy; the `ok` event fires only on that transition, so a probe cannot erase a fresh
  cooldown). Failed sync logs and provider audit details use `redactUrl` for provider URLs, so userinfo and
  query-string tokens never reach the log or audit trail;
- purges expired sessions every 10 minutes;
- runs a verified online SQLite backup when `auto_backup_enabled=true` (off by default), at most once per
  `backup_interval_ms` (default 24h, clamped 60s..30d), retaining `backup_keep` (default 14, 1..100) newest
  copies under `<dataDir>/backups` via `okr_db::backup_database` in a blocking task with an overlap guard;
  success/failure is audited as `settings.backup` (target `auto`) and exposed as
  `scheduler.lastBackupAt`/`lastBackupError` (and in `/admin/api/settings`);
- never throws out of the interval callback (log warnings instead);
- is owned by the returned handle (keep it alive until shutdown; the tasks stop on `stop()`/drop).

### Retention sweeper (`crates/okr-admin/src/retention.rs`)
`crates/okr-server/src/lib.rs` runs `sweep_retention(&admin)` once at boot and then `start_retention_sweeper(...)` (returned handle
wired into graceful shutdown). The sweeper deletes request logs older than `log_retention_days` and
audit rows older than `audit_retention_days`, then re-arms itself for the next **local midnight** (00:00),
recomputing the delay each run so a DST change cannot drift the schedule; the task is aborted when its handle is stopped. A failed
sweep is logged and never thrown. `ms_until_next_local_midnight(now)` is the pure helper behind the schedule.
The sweep deletes request logs older than the window and then removes `request_attempts` by parent identity
(attempts whose `request_id` no longer exists), never by an independent attempt timestamp, so no orphan
timeline rows remain and a retained log keeps its attempts.
After a successful sweep the sweeper also runs `PRAGMA wal_checkpoint(TRUNCATE)` outside any transaction
(`checkpointWal`, guarded like the rest of the sweeper) so the `-wal` file does not grow forever between
restarts; the outcome (`truncated`/`busy`/`skipped`/`failed`) and the frame counts are recorded in the
`retention sweep complete` log line. The sweep line keeps reporting `{ removed, walCheckpoint, walFrames }`.

## 4. Dashboard (`crates/okr-web/**`)

Leptos 0.8 CSR compiled to `wasm32-unknown-unknown`, packaged by Trunk v0.22.3, styled with Tailwind CSS v4
via the standalone CLI (`crates/okr-web/styles.css` -> `crates/okr-web/public/styles.css`). Icons are inline
Lucide SVG components (`crates/okr-web/src/icons.rs`), the font is self-hosted Inter Variable WOFF2
(`crates/okr-web/public/fonts/`), and routing uses `leptos_router` history routes. Build output MUST be
`web/dist` (`crates/okr-web/Trunk.toml`: `dist = "../../web/dist"`, `public_url = "/"`, `filehash = false`,
`inject_scripts = false`). There is no Node/Vite dev server: the server serves the built `web/dist`; rebuild
assets with the standalone Tailwind CLI and `trunk build --release --config crates/okr-web/Trunk.toml` (or
`cargo xtask build`).

Files: `crates/okr-web/index.html`, `crates/okr-web/Trunk.toml`, `crates/okr-web/styles.css`,
`crates/okr-web/src/main.rs`, `crates/okr-web/src/app.rs`,
`crates/okr-web/src/{api,format,theme,icons,components,layout,logic,realtime,readiness,state,toast,types,charts,auth}.rs`,
`crates/okr-web/src/pages/**` and `crates/okr-web/public/**` (favicons, fonts, licenses, compiled CSS).
The built WASM/JS/CSS/font bundles are served from `GET /assets/*` (path-contained inside `web/dist`), and the
shell assets from `crates/okr-web/public` are copied to `web/dist` root: `favicon-v3.ico` (also aliased as
`favicon.ico`) is the shortcut icon, `apple-touch-icon-v3.png` the apple-touch icon and the brand mark used
by the sidebar and the login card. `crates/okr-web/index.html` links both explicitly and must not fall back to an
inline data-URI icon.

Static serving accepts GET/HEAD only (other methods on `/assets/*` or static paths answer `405`/`404`), rejects
dotfiles, empty/dot-leading path segments, `CurDir`/`ParentDir`/`RootDir`, backslashes and non-regular or
escaping symlink targets, and never serves `index.html` directly (shell paths go through the session gate).
Assets are read asynchronously, carry an ETag derived from length+mtime (with `If-None-Match`/weak/`*` → `304`),
`Last-Modified`, `Vary: Accept-Encoding` and a precompressed sibling `.br`/`.gz` when `Accept-Encoding` accepts
it; `/assets/*` is `public, max-age=31536000, immutable`, root assets `max-age=3600`, and HTML shells `no-store`.

Routes: `/` → always `302` to `/dashboard`, which redirects to `/login` when there is no valid session;
`/login`; `/dashboard/overview`, `/dashboard/keys`, `/dashboard/providers`, `/dashboard/models`,
`/dashboard/logs`, `/dashboard/settings`. `/index.html` is never served directly by the static handler:
every shell path (`/`, `/login`, `/dashboard*`, `/index.html`, any unknown path) goes through the
server-side session gate first.

### Visual language (must look premium, not generic)
- Palette: pure black/white/neutral only. Accent = white (dark mode) / black (light mode) with subtle
  neutral glow; status colors limited to emerald (ok), amber (warn), rose (error).
- Glassmorphism: frosted panels `backdrop-blur-xl`, translucent surfaces, 1px hairline borders
  (`border-white/10` dark, `border-black/5` light), layered depth shadows, inner top highlight.
- Ambient background: fixed radial gradient mesh + fine noise/grid overlay, slow drift animation.
- Typography: Inter Variable; tabular-nums for all numbers; tight tracking on headings; clear hierarchy.
- Motion: 150–250ms ease transitions, hover lift on cards, animated number counters, skeleton shimmer.
  Respect `prefers-reduced-motion`.
- Theme preference is tri-state `system | light | dark`, persisted in `localStorage` (`okr-theme`) and
  applied via `.dark` class on `<html>`; Tailwind v4 dark variant wired with
  `@custom-variant dark (&:where(.dark, .dark *))`. With nothing stored the default is `system` (follow
  `prefers-color-scheme`), while legacy stored `light`/`dark` values remain explicit choices and unknown
  values fall back to `system`. The OS `matchMedia` listener is attached only in `system` mode. The header
  exposes a labelled three-state control (`System theme`, `Light theme`, `Dark theme`) with `aria-pressed`;
  the CSP-pinned inline early-paint bootstrap is unchanged and still honours a stored explicit value.
- Custom SVG charts (area/line/donut/bars) — no chart dependency. Gradient fills, hover tooltips.
- Tables: sticky header, hover row highlight, monospace ids with copy-to-clipboard, status badges,
  empty states with icon + hint, pagination.
- Forms in centered glass modals; inline validation; toasts for success/error.
- Login page: centered glass card, animated background, password field with show/hide, error shake.

### Behavior
- `crates/okr-web/src/api.rs`: `fetch` wrapper with `credentials:'include'`, JSON helpers, typed responses, error
  extraction `{error:{message,code}}`. Only a session-expiry `401` redirects to `/login`; a `401
  invalid_password` from backup/restore confirmation stays inline on the form and keeps the session.
- Overview: KPI cards (requests, success rate, tokens, avg latency), live area chart of requests/min from
  `/admin/api/events` + `/admin/api/stats`, active-requests pulse, provider health list, top models,
  recent errors, surface split. Auto-refresh every 5s; SSE when available.
- API Keys: table + create modal showing the plaintext key once with a copy button and warning,
  enable/disable, revoke, delete, per-key request counts, and an optional local `datetime-local` expiry
  field on create/edit (sent as epoch ms; blank clears to never-expiring). The table shows `Never`, the
  formatted expiry or an `Expired` badge, and active counts exclude expired keys. Revoked keys surface the
  documented `409 key_revoked` instead of appearing usable. Create/edit forms include `allowedCidrs` and
  `allowedSurfaces` fields (comma/newline separated; mirrored validation limits) and a Restrictions column.
- Providers: card/table list with status pill, cooldown countdown, latency, success/failure counters,
  add/edit modal (id, name, baseUrl, apiKey, priority, enabled), test connection, test-before-save,
  sync models, delete confirm.
- Models: search + filter, bulk enable/disable/delete, manual add modal (id, name, context, max output,
  capabilities toggles, reasoning efforts multi-select), sync button with provider picker, shows sync time.
- Logs: filter bar (surface/model/provider/status/stream/search/time range), live tail toggle,
  paginated table, row detail drawer with attempts timeline, export JSON/CSV, clear logs. The time range
  adds a `custom` option with accessible local `From`/`To` `datetime-local` inputs stored in the URL as
  epoch-ms `from`/`to`; invalid/incomplete or reversed ranges show an inline `role="alert"` error and keep
  the table/export from querying unfiltered data, while a valid custom range maps to explicit `since`/
  `until` rather than a clock-relative preset. Relative presets keep resolving against the request clock.
- Settings: gateway readiness checklist, rotation strategy + retry + cooldown + timeout, auto sync + interval,
  log retention, model_allow_unknown, change password, session list with per-session and revoke-all actions,
  rotate secret (with confirmation), audit log with action-prefix/actor/from/until filters, paging and
  JSON/CSV export (warning when the 5000-row cap truncates), system info/diagnostics (version, uptime, db
  path, counts) refreshed through the typed API with retry/error states, and a
  **Backup & restore** card that downloads/imports the JSON snapshot through a password-confirmed modal.
  It also exposes Response cache (`response_cache_enabled/ttl_ms/max_entries`), Automatic backups
  (`auto_backup_enabled/backup_interval_ms/backup_keep`, plus last backup time/error), and alert event toggles
  (`alert_event_quota`, `alert_event_rate_limit`, `alert_error_rate_threshold_percent`).
- Global: sidebar nav with active indicator, topbar with readiness pill (`Gateway ready` / `Setup needed`),
  live active-request counter, theme toggle, logout. All UI copy is English.
- Everything must degrade gracefully when the gateway has no provider/key/model yet: prominent
  "Setup needed" banners linking to the right tab.

### Dashboard hardening (accessibility and state)
- An `ErrorBoundary` wraps the shell: a render failure shows a `role="alert"` panel with Reload and a link to
  Overview instead of a blank page.
- Every overlay (`Modal`, `Drawer`) traps focus, holds one ref-counted body-scroll lock and must never set
  `inert` on a live region (the toast stack stays announceable and dismissable while a dialog is open).
- A modal **or drawer** is dismissed by a target-guarded click on the covering layer, Escape (unless `busy`) or
  the close button; a modal showing a one-time secret (a freshly created/rotated gateway key) is opened `busy`,
  so the only way out is the explicit "I copied it" action — and that action only reports success when the
  clipboard write actually succeeded (or the operator explicitly ticks the saved-elsewhere fallback checkbox);
  a failed copy shows a persistent error and keeps the dialog open. The same gate applies to the one-time
  rotated signing-secret modal.
- Data tables are keyboard-operable: a Logs row is clickable for pointer users and the row's details button is
  the single keyboard/AT entry point (no `role="button"`/`tabIndex` on the `<tr>`, so a row never nests
  interactive controls), charts expose their values without hover (bar/slice points are focusable and carry a
  label+value, the area chart's accessible name carries totals, peak and the newest bucket, and hover tooltips
  remain), the shell offers a "Skip to content" link, and the Logs search field carries
  `maxLength=200`, mirroring the server limit.
- A route-level `ErrorBoundary` wraps the shell outlet, keyed by route identity (`location.pathname`) rather
  than history-entry key, so query-string `replace` navigations on Logs do not remount the page and clear
  focus/state; a real path change still clears a boundary error. The app-level boundary stays as the last
  resort: a page crash no longer blanks the sidebar/topbar.
- Logs supports a URL-persisted absolute/relative time toggle (`?time=absolute`), client-side sorting of the
  fetched page (`aria-sort` on the headers) and drill-down links: model/provider/key cells and the Overview
  top-model/recent-error rows navigate to the matching filtered Logs query.
- Settings blocks saving only on invalid **dirty** keys (an out-of-range stored value is reported as
  informational and gets a per-field "reset to default" action), and the backup/restore card shows the
  snapshot's exported-at timestamp and provider/model/key counts next to the current counts and requires a
  typed confirmation before replacing the live configuration. Dirty keys are always computed against the
  **loaded** `GET /admin/api/settings` payload: no draft can exist before it resolves (Save is disabled and
  labelled "Loading settings", edits are inert), so the client-side defaults can never be PATCHed over the live
  configuration. The Security card reports the shipped-default-password warning only once `passwordSet` is
  known, never while the payload is in flight.
- Toast auto-dismiss pauses while a toast is hovered or focused and an evicted toast cancels its timer; the
  `prefers-color-scheme` listener is detached before re-registering and only attached in `system` mode;
  every busy mutation carries a same-tick
  in-flight guard, and an SSE reconnect closes the previous `EventSource`.
- A resource payload is never rendered under a different key: switching the Overview window or a Logs filter
  shows the loading/empty state while the new payload is in flight (the resource's `stale(key)` check hides the
  previous payload until the matching response lands).
- Settings exposes every server-side numeric setting, including `upstream_response_max_bytes`
  (`0` = unlimited, otherwise `1024`…`1073741824`).

### Response security headers
The canonical implementation lives in `crates/okr-core/src/security_headers.rs`; the server and gateway
wrappers share its single CSP hash store. `crates/okr-server/src/security.rs` applies the static header set to dashboard shell, static assets and
`/admin/api/*` responses; `crates/okr-gateway/src/security_headers.rs` writes the same set on every `/v1/*`
response, including buffered and streamed proxied replies, so a proxied response cannot carry a weaker header
policy than the shell. The set is `x-content-type-options: nosniff`, `x-frame-options: DENY`,
`referrer-policy: same-origin`, `permissions-policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()`,
`cross-origin-opener-policy: same-origin`, `strict-transport-security: max-age=31536000; includeSubDomains` and a
`content-security-policy` of `default-src 'self'; script-src 'self' 'wasm-unsafe-eval' <sha256 hashes of the shell's inline scripts>; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`.
The `'wasm-unsafe-eval'` token in `script-src` (alongside `'self'` and the inline-script sha256 hashes) is the
one deliberate security-header delta of the Rust rewrite, required to instantiate the Leptos WebAssembly
bundle; there is no `'unsafe-eval'` and no remote origin. The server refreshes the remembered inline-script
hashes when the dashboard shell is read/changed. `/admin/api/*` responses also carry `cache-control: no-store`;
the SSE `/admin/api/events` route writes its own transport headers and is unaffected.

### Operational extensions (schema generation 6)

- **Key quotas and usage**: `api_keys` carries `daily_request_limit`, `daily_token_limit` and
  `monthly_token_limit` (`0` = unlimited). Requests and tokens are accumulated per UTC day/month in
  `api_key_usage`; pre-auth rejects exhausted request/token quotas with `429 quota_exceeded` and a
  `Retry-After` until the period resets. `GET /admin/api/keys` includes current `usage.day`/`usage.month`.
  Key `allowed_cidrs`/`allowed_surfaces` restrictions are enforced pre-body as documented in § Auth.
- **Long-window analytics**: retention archives raw rows into `request_logs_archive` before deleting them;
  `request_logs_all` unions raw + archive for stats so 7d/30d windows survive the 3-day raw retention.
  `rollup_retention_days` (default 90) bounds the archive. When the runtime SQLite provides FTS5, an optional
  index accelerates log model/provider/key/error search; runtimes without FTS5 (some Linux builds) fall back
  to LIKE without failing boot. Log export accepts `format=ndjson` for streaming pages without the 500-row cap.
- **Gateway reliability**: provider rows support validated custom `headers`, `modelAliases`,
  `maxConcurrency` (in-flight bulkhead held through response completion, 0 = unlimited) and `weight`
  (honoured by round-robin/random/health ordering); rotation also supports `health`.
  `prompt_cache_key` or `x-opencode-router-sticky` pins a request to the last healthy provider for a bounded
  TTL. `request_total_timeout_ms` bounds all attempts; provider generation smoke tests use
  `/providers/:id/test-model` (and draft `/providers/test-model`) with minimal non-streaming requests.
  Legacy `/v1/completions`, buffered `/v1/moderations`, `/v1/images/generations` and audio
  speech/transcriptions/translations are pass-throughs. An opt-in exact-match response cache is documented in
  §2.2a (`response_cache_*` settings, `x-opencode-router-cache: hit`, cache-hit Prometheus counter).
- **Observability and operations**: upstream `x-request-id`/`request-id` values are persisted on attempts and
  request logs (CSV includes `upstreamRequestId`); `/metrics` adds process-lifetime request/token/attempt
  counters, the response-cache hit counter and a request-duration histogram; `/ready` reports readiness/draining.
  Provider transitions, all-providers-failed, key quota/rate-limit, provider 429 and rolling request-error-rate
  events can call an opt-in HMAC-signed webhook (`alert_webhook_url`, `alert_webhook_secret`,
  `alert_min_severity`, event toggles/threshold); `POST /admin/api/alerts/test` sends a test payload and
  reports delivery failures (`502 alert_delivery_failed`).
- **Backup/restore**: `POST /admin/api/settings/export {password, encrypt?}` encrypts by default into an
  AES-256-GCM envelope whose scrypt-derived key comes from the dashboard password (explicit `encrypt:false`
  is the plaintext opt-out); import decrypts it. Export refuses
  snapshots over the import count/16 MiB caps with `413 payload_too_large`. `cargo xtask backup` (or
  `okr-tools backup` in the container) runs `VACUUM INTO` a `.db.tmp` file, `PRAGMA integrity_check`,
  streaming SHA-256, then an atomic rename to the final `.db` name (a failed step removes the temp file;
  rotation ignores temps), prints size/SHA-256 and keeps the newest 14 copies. The scheduler can run the same
  verified backup automatically (`auto_backup_enabled`/`backup_interval_ms`/`backup_keep`).
- **CI supply chain**: external GitHub Actions are pinned to full commit SHAs (enforced by
  `cargo xtask check-workflows`), `Cargo.lock` is committed, the publish workflow runs the full
  `cargo xtask verify` gate on the tagged commit before pushing, and the optional `Browser UI smoke` job runs
  the screenshot harness only on manual dispatch.

## 5. Verification requirements
- `cargo fmt --all -- --check` and `cargo clippy --workspace --all-targets -- -D warnings` clean;
  `cargo test --workspace` green (including the dashboard crate `okr-web`).
  `cargo xtask build` produces `target/release/okr`, `target/release/okr-tools` and `web/dist/`.
- `cargo run -p okr-server` (or `target/release/okr`) starts on 20125; `GET /health` → `{status:'ok'}` with a real
  `uptimeMs`; `GET /` always `302`-redirects to `/dashboard`; `/dashboard` without a session `302`s to
  `/login`.
- `cargo run -p okr-e2e` is the self-contained acceptance suite: the harness boots the real `okr` binary plus
  two deterministic in-process mock upstreams (A/B) and a recording upstream on
  `E2E_PORT`/`E2E_MOCK_A_PORT`/`E2E_MOCK_B_PORT` (defaults 20197/20196/20195). It needs a built `okr` binary
  (`cargo xtask build` or `cargo build -p okr-server`); a missing binary exits 1 with a build hint unless
  `--skip-if-missing` or `E2E_SKIP_MISSING_BINARY=1` makes it print SKIP and exit 0. The harness checks 148
  named checks with a completeness floor (`MIN_E2E_CHECKS`); `--filter <substr>` is a debugging aid that
  disables the floor. `E2E_ALT_PORT` pins the auxiliary servers used by the SSRF, brute-force and
  secondary-server scenarios; boot-failure checks always use a free ephemeral port. Every fixed-port
  override (`E2E_PORT`/`E2E_MOCK_A_PORT`/`E2E_MOCK_B_PORT`/`E2E_ALT_PORT`)
  is validated as a digits-only port, so a non-numeric value fails with a message naming the knob instead of
  booting a server on `NaN`; the same validated parser covers `LIVE_PORT`, `MOCK_PORT` and the screenshot
  `--port`/`--mockPort`/`--cdpPort` flags (digits only, naming the bad knob). Every spawned server runs from its
  throw-away `DATA_DIR` (never the repository, so a repository `.env` cannot leak in), with an explicit
  `WEB_DIST_DIR`; the harness strips every documented server env key from the inherited environment before
  applying its own pinned values (`DASHBOARD_PASSWORD=123456`, `TRUST_PROXY=false`, empty
  `ROUTER_SECRET`, plus per-server overrides). It fails fast when a fixed port is occupied or a child exits
  before `/health`, and covers: the pass-through surfaces (stream + non-stream), tool calling, vision, reasoning,
  `include_usage` both directions, `x_opencode` stripping (including an injected SSE frame), byte-for-byte
  fidelity, client abort, round-robin (counters reset), 429/503/dead failover, non-retryable 400 single-attempt,
  timeout 504, retry-after, a `3xx → 502 upstream_redirect` refusal (single attempt, provider cooled down, the
  provider key is never replayed), the per-session revoke route (`404 session_not_found`,
  `400 cannot_revoke_current`, success), single-log-row assertions with a settle window, revoked/disabled keys,
  cookie attributes, brute-force 429, admin endpoints and the built dashboard shell. The Anthropic
  `GET /v1/models*` shapes (`anthropic-version` selecting the Anthropic list and single-model objects), the
  `anthropic-version` header forwarded upstream, a `204`-with-event-stream failover, oversized chunked bodies
  (both the buffered cap and the error-body cap), a `content-encoding: gzip` upstream body served without a
  forwarded `content-encoding`, and the security headers on buffered **and** streamed proxied replies are
  covered too. Every HTTP call goes through a helper that applies `E2E_REQUEST_TIMEOUT_MS` (default `30000`) so
  a wedged server fails with the phase and URL instead of stalling until the CI timeout; the long-lived SSE
  feeds opt out of the deadline. The harness installs its own idempotent `SIGINT`/`SIGTERM` teardown: a
  signal during setup or the run calls `Harness::shutdown` before exiting (code 130), so a killed run
  never leaves the server or the mock upstreams holding the fixed ports.
- Tooling checks: `cargo xtask check-docs` diffs every server env var read in `crates/okr-core/src/config.rs`,
  the registered routes (method included: a documented `GET` never matches a registered `POST`) and the
  default settings keys *and literal values* (`crates/okr-core/src/settings.rs`) against this file and
  `docs/API.md`, compares `.env.example` with every server env var read in both directions and checks the
  documented env defaults against the code defaults — including that every var with a comparable code default
  still has a documented default row (exits 1 on drift). Tool/harness knobs (`E2E_*`, `MOCK_*`, `LIVE_*`,
  `OKR_BIN`, `OKR_E2E_BIN`, `CHROME_PATH`, `TRUNK_BIN`, `TAILWIND_BIN`, `PR_TITLE`/`PR_BODY`) are documented
  in the README and crate READMEs and are not part of the server env table or `.env.example`.
  `cargo xtask check-docs --self-test`, `cargo xtask check-env-example --self-test` and
  `cargo xtask check-commits --self-test` prove the gates still reject deliberately broken fixtures, and
  **negative results are a failure**: if a checker stops reporting a real problem, the self-test fails rather
  than passing. Each self-test also enforces a floor on its fixture list (docs 20, env 7, commits 13 cases) and
  that every expected case name actually registered and ran, so an emptied or truncated list fails loudly
  instead of reporting "passed (0 fixture(s))". `--self-test-invert <case>` flips one case's expectation and must
  therefore exit non-zero with `[inverted expectation]`; an unknown case name fails and prints the valid names
  instead of silently passing. `check-docs` compares the documented `TRUST_PROXY` default against
  `TRUST_PROXY_DEFAULT` (`false`, `crates/okr-core/src/settings.rs`) and compares the `DATA_DIR` row against the
  `./data` default.
  `cargo xtask check-commits <base> <head> [<pr-title>]` lints Conventional Commits, supports
  `--single <sha>` for a one-commit range and fails on an explicitly supplied but empty range; the ignore-list
  for tooling-generated subjects (`fixup!`, `squash!`, `amend!`, `Revert "…"`, `Initial commit`) applies to
  **commit records only** — a PR title is user-authored and is always linted. A lone positional revision and a
  `--single` call combined with positionals are errors, and the default `origin/main..HEAD` range prints an
  explicit SKIP (exit 0) when the checkout has no `origin/main` ref. `PR_TITLE` (when no positional title is
  supplied) and `PR_BODY` are read from the environment by CI; a breaking `!` title must carry a
  `BREAKING CHANGE:`/`BREAKING-CHANGE:` footer in `PR_BODY`, and a missing/empty body is treated as no footer
  (matching the squash-commit body linted on `main`).
  `cargo xtask screenshots --strict` runs the headless-Chrome UI check and fails instead of skipping when Chrome
  is missing (`CHROME_PATH` overrides the binary and is validated like the default: a regular executable
  that answers `--version` as a Chromium browser); without `--strict` it prints SKIP and exits 0.
- `cargo xtask verify` runs `fmt`, `clippy`, `test`, `check-docs`, `check-env-example`, `check-workflows`,
  `self-test-docs`, `self-test-commits`, `lint-commits`, `build`, `smoke` and `e2e` in order, stopping at the first failure
  (`clippy` and `test` cover the whole workspace with `--workspace`, including `okr-web`)
  (`--fast` skips `build` and `e2e`; `smoke` stays in the fast gate and prints SKIP when the `okr` binary is
  absent, and `--fast` skips it with a logged reason when the binary is older than `Cargo.toml`, `Cargo.lock`,
  `rust-toolchain.toml` or any `crates/**/*.rs` or `Cargo.toml`; a missing binary still prints SKIP). It is the
  single local gate that mirrors CI, including the checkers' negative self-tests. Each stage is spawned as its
  own process group on Unix; on timeout the whole group receives `SIGTERM`, then `SIGKILL` after a five-second
  grace period (Windows uses `taskkill /T /F`), so a timed-out stage cannot leave an e2e server or a mock
  upstream on the fixed ports. The `lint-commits` stage prints SKIP (exit 0) when there is no `origin/main` ref.
  `cargo xtask build` runs `cargo build --release` (workspace binaries `okr` and `okr-tools`), then the
  standalone Tailwind CLI on `crates/okr-web/styles.css` → `crates/okr-web/public/styles.css` (`--minify`);
  then `trunk build --release --config crates/okr-web/Trunk.toml` → `web/dist`.
  `cargo xtask smoke` boots the built `okr` binary (`OKR_BIN`, else target/release/okr or target/debug/okr) on a
  free loopback port from a throw-away `DATA_DIR` with sanitized server env and asserts `GET /health` → `200`
  with `"status":"ok"`, `/dashboard` → `302` → `/login` and a clean `SIGTERM` shutdown; it SKIPs (exit 0) when
  no binary exists.
- CI runs the same gate instead of repeating the stage list: the required `Lint & test` job runs
  `cargo xtask verify --fast` on ubuntu-latest, the `Commit messages` job runs `okr-tools check-commits` on
  pushes to `main` and pull requests (using `--single` for a brand-new branch with an all-zero base SHA), and
  the `Build & e2e` job runs the full `cargo xtask verify` and uploads `target/release/okr`,
  `target/release/okr-tools`, `web/dist/` and the verify log as artifacts. A `windows-latest` leg
  (`Windows checks`) runs `cargo xtask verify --fast`, installs Trunk + Tailwind, then runs `cargo xtask build`
  and `cargo xtask smoke` to catch process-spawning, CRLF and signal-handling failures a Linux-only CI cannot
  see. No Node.js or pnpm is installed in CI.
- `cargo xtask live-check` applies `LIVE_REQUEST_TIMEOUT_MS` (default `60000`) to every request, so a wedged
  real provider cannot hang the smoke check; an upstream `429` reports SKIP instead of failing. It refuses
  to start when `LIVE_PORT` is already bound and fails fast (with the child's output tail) when the
  spawned server exits before `/health`; `screenshots` applies the same port-free check and
  child-liveness-aware readiness to its `--port`, `--mockPort` and `--cdpPort` children.
- CI also runs a non-required `Docker image` job: it validates `docker-compose.yml` with
  `docker compose config -q`, builds the shipped `Dockerfile` and boots a container against a throw-away
  volume, asserting `/health` returns `"status":"ok"`, `/dashboard` answers `302` to `/login`, and the image
  `HEALTHCHECK` turns healthy, then removes the container, volume and image.
- Publishes on a version tag: `.github/workflows/publish.yml` runs on `v*.*.*` tag pushes (plus a manual
  `workflow_dispatch` that takes an existing tag and an `allow_unmerged` override). The
  resolver fails a tag without the `v` prefix, one that is not strict `v<major>.<minor>.<patch>[-prerelease]`
  (validated by `okr-tools strict-semver`; build metadata is rejected too: `+` is not a legal Docker tag
  character) and one whose commit is not an ancestor of `origin/main`. It also fails when the tag's version
  differs from the `[workspace.package] version` in `Cargo.toml`, since `/health`, admin responses and
  snapshots read `APP_VERSION` from `CARGO_PKG_VERSION` at compile time. A separate `verify` job checks out
  the resolved tag commit, asserts its `HEAD` equals the resolver SHA, and runs the full `cargo xtask verify`
  gate; `publish` needs both `version` and `verify`, so a tagged commit whose gate is pending/failing is never
  pushed. The target platforms are fixed at workflow level to `linux/amd64,linux/arm64` — there is no dispatch
  override, which would let a re-publish replace an already-published multi-arch tag with a single-arch index —
  and the resolver still rejects a list without `linux/amd64`, the smoke runner's architecture, before
  anything is pushed. It derives the Docker tag from the git tag and decides `latest` from the highest stable
  tag merged into `origin/main` using the shared `okr-tools highest-stable-tag` selector (numeric
  major/minor/patch comparison, strict stable `v<major>.<minor>.<patch>` only), so a pre-release, a re-run of an
  older release, a tag kept on an unmerged branch or an `allow_unmerged` publish never claims `latest`. The
  push logs in with the `DOCKERHUB_USERNAME`/`DOCKERHUB_TOKEN` secrets (namespace overridable through the
  `DOCKERHUB_NAMESPACE` repository variable) and builds both architectures with buildx/QEMU and no attestation
  manifests. Because GitHub drops a job output whose value contains a secret and the namespace is one of them,
  the resolver exports only the repository name and each job rebuilds `<namespace>/<repo>` from the same
  secret/variable. The build checks out `refs/tags/<tag>` and asserts its `HEAD` equals the commit the resolver
  read from that tag — a dispatch would otherwise build the dispatch branch — and the smoke job pulls the
  published tag back to assert the image's `org.opencontainers.image.revision` label equals that same commit,
  `/health` → `"status":"ok"` and `/dashboard` → `302` `/login`; only then does a final job retag that manifest
  list as `latest` (`docker buildx imagetools`), so the default pull tag never points at an untested build.
  That final job shares a dedicated `publish-latest-<repo>` concurrency group (`cancel-in-progress: false`),
  checks out the tag with full history, re-fetches tags and `origin/main`, and re-runs `okr-tools
  highest-stable-tag` immediately before retagging: if the version is no longer the highest stable tag on
  `main` (for example a slow older release overtaken by a newer one), it skips the retag and leaves `latest`
  untouched. `latest` therefore only moves forward to the current highest stable tag; deleting a published tag
  upstream does not by itself retag `latest`. The CI `Docker image` job and the publish smoke job exercise this
  Dockerfile/compose wiring; the Docker Hub secrets are operator-supplied.

## 6. Container image (`Dockerfile`, `docker-compose.yml`)

- Multi-stage Rust build. The `builder` stage uses `rust:1-bookworm`, installs `ca-certificates` and `curl`,
  copies `rust-toolchain.toml`, `Cargo.toml`, `Cargo.lock` and `crates/`, installs the pinned toolchain and
  the `wasm32-unknown-unknown` target from `rust-toolchain.toml`, downloads the pinned standalone Tailwind CLI
  (`TAILWIND_VERSION=v4.1.14`, arch asset `x64`/`arm64` selected from `TARGETARCH`) and a prebuilt static
  musl Trunk release (`TRUNK_VERSION=v0.22.3`, arch asset `x86_64`/`aarch64`) and the static musl
  wasm-bindgen CLI matching `Cargo.lock` (`WASM_BINDGEN_VERSION=0.2.131`; release downloads are SHA-256
  verified, and base images are pinned by digest), then runs the same release build as
  `cargo xtask build`: `cargo build --release --bin okr --bin okr-tools`, the Tailwind build
  (`crates/okr-web/styles.css` → `crates/okr-web/public/styles.css`, `--minify`), and
  `trunk build --release --config crates/okr-web/Trunk.toml` → `web/dist`. The `runtime` stage uses
  `debian:bookworm-slim` with CA certificates only and copies the `okr` and `okr-tools` binaries plus
  `web/dist`. No Node.js, pnpm, build tools, dev dependencies or `.env` file end up in the final image.
- Runtime defaults: `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=20125`, `DATA_DIR=/data`,
  `WEB_DIST_DIR=/app/web/dist`; `EXPOSE 20125`; `VOLUME /data`; `USER 1000:1000`;
  `CMD ["/usr/local/bin/okr"]`.
- The container runs as uid/gid `1000` (the unprivileged `okr` user) and the data mountpoint is chowned to that
  user **before** the `VOLUME` declaration, so a fresh named volume is writable without a manual `chown`; the
  SQLite database and the persisted signing secret live under `DATA_DIR`.
- `HEALTHCHECK` runs `/usr/local/bin/okr healthcheck` every 30 s (5 s timeout, 20 s start period, 3 retries);
  the subcommand GETs `http://127.0.0.1:$PORT/health` and requires HTTP 200 with `"status":"ok"` (the image
  ships no curl/wget).
- `docker-compose.yml` defines one service (`router`) with host mapping `127.0.0.1:20125:20125` (loopback
  only, matching the README "Exposure" guidance and every documented `docker run` example), the named volume
  `router-data` mounted at `/data`, `restart: unless-stopped`, `stop_grace_period: 20s`, the same healthcheck
  (`["CMD", "/usr/local/bin/okr", "healthcheck"]`), and documented optional environment variables
  (`DASHBOARD_PASSWORD`, `ROUTER_SECRET`, `TRUST_PROXY`, `PUBLIC_URL`, `PROVIDER_ALLOW_PRIVATE_HOSTS`,
  `GATEWAY_CORS_ORIGINS`, `METRICS_TOKEN`); `NODE_ENV` is pinned to `production`.
- `.dockerignore` keeps the build context minimal and secret-free: `dist`, `web/dist`, `target`, `data`,
  `tmp`, `.git`, `.env*` (except `.env.example`), database files, logs, coverage, tests and docs are
  never sent to the daemon.
- Published images reuse the same `Dockerfile` and carry the OCI source/revision/version/license labels; the
  released tags are `<namespace>/opencode-router:<version>` and, for the highest stable release,
  `<namespace>/opencode-router:latest`.
