# okr-admin public API

Axum 0.8 handlers, session/CSRF guard, operations and background tasks. DB access is direct through
`okr_db::Repo` (no adapter trait). Everything is re-exported from the crate root.

## State and wiring (for okr-server / okr-gateway)

```rust
use okr_admin::{AdminState, EventBus, GatewayHooks, RequestInfo};

let repo = okr_db::Repo::open(&config)?;       // loads/creates <dataDir>/.secret
let state = AdminState::new(config.clone(), repo); // cheaply cloneable (Arc inside)
// Optional builders (call before cloning/sharing the state):
let state = state
    .with_started_at(started_at_ms)
    .with_active_requests(gateway_active_counter) // Arc<AtomicI64> shared with the gateway
    .with_gateway_hooks(Arc::new(MyGatewayHooks)) // resets rotation/key limiter/affinity on import/delete
    .with_events(event_bus);                       // or keep state.events() and hand it to the gateway

let bus = state.events();                          // cloneable publisher
bus.emit_request_start(&RequestStartEvent { ... });
bus.emit_request_end(&RequestEndEvent { log: row.clone() });
bus.emit_provider(&ProviderEvent { ... });
okr_admin::record_request_metrics(&state, &row);   // process counters for /metrics
```

- `AdminState` derefs to `AdminStateInner` with `config: AppConfig`, `repo: okr_db::Repo`,
  `events: EventBus`, `started_at: i64`, `active_requests: Arc<AtomicI64>`,
  `gateway_hooks: Arc<dyn GatewayHooks>`.
- `state.active_requests()`, `inc_active_requests()`, `dec_active_requests()` expose the
  shared counter; `/stats`, `/bootstrap`, `/events`, `/metrics` read it.
- `GatewayHooks` (all methods have no-op defaults): `reset_rotation_cursor`,
  `reset_key_rate_limiter`, `reset_auth_failure_throttle`, `reset_api_key_touch_throttle`,
  `reset_model_affinity`, `forget_key(key_id)`. Called on snapshot import / key delete.
  The server/gateway implements it against its in-memory state; `NoopGatewayHooks` is the default.
- `EventBus` (`Clone`): `emit_request_start/end`, `emit_provider` (aliases
  `publish_*`), and `on_request_start/on_request_end/on_provider` returning a
  `Subscription` that unsubscribes on drop. Event payloads serialize camelCase:
  `RequestStartEvent { id, ts, surface, model, stream, keyName }`,
  `RequestEndEvent { log }`, `ProviderEvent { providerId, state, status, message, ts }`.
  Listener panics are caught/logged (safe-emit behavior).

### Request metadata (IP / protocol / User-Agent)

`admin_auth_middleware` builds a `RequestInfo` for every matched `/admin/api/*` route.
If okr-server inserts an `axum::Extension<RequestInfo>` before the admin router (or as an
outer layer), its `ip` and `protocol` are preserved; missing `user_agent`/`ip` fall back
to the headers / `127.0.0.1`, and `protocol` falls back to `"http"` (or `"https"` from
`X-Forwarded-Proto` only when `TRUST_PROXY` is enabled). To honor Fastify's
`request.protocol` / `request.ip` semantics with `TRUST_PROXY`, the server should resolve
the socket scheme and trusted-proxy IP and insert:

```rust
RequestInfo { ip: Some(peer_or_forwarded_ip), protocol: "http".into(), user_agent: None, session: None }
```

Session resolution overwrites `session` for protected routes. Audit rows use
`session:<id>` as actor and append `ip=<ip>` to the detail.

## Router entry points

```rust
pub fn admin_router(state: AdminState) -> axum::Router;   // nests /admin/api/* (state already applied)
pub fn metrics_router(state: AdminState) -> axum::Router; // GET /metrics (mount at root)
pub async fn metrics_handler(State<AdminState>, HeaderMap) -> Response; // direct handler
```

`admin_router` applies the auth guard (public: `POST /login`, `POST /logout`,
`GET /session`), CSRF checks on session-authenticated `POST/PATCH/PUT/DELETE`, throttled
session touch, per-route body caps (4 KiB credentials, 1 KiB logout, 64 KiB mutations,
16 MiB import), and returns the `{error:{message,code}}` envelope (429 includes
`retryAfter` + `Retry-After`; `HttpError` messages pass through; DB failures are masked
as 500 `internal_error`). Unknown routes/methods return 404 `not_found`.

`metrics_router` implements `METRICS_TOKEN` gating: 404 when unset, 401 with
`WWW-Authenticate: Bearer realm="opencode-router-metrics"` when missing/wrong
(`Authorization: Bearer <token>` or `X-Metrics-Token`), 200
`text/plain; version=0.0.4; charset=utf-8` + `cache-control: no-store` on success.
It never writes a request log row.

Routes: all `/admin/api/*` documented in `docs/SPEC.md` §3: `/bootstrap`, `/stats`,
`/events` (SSE), `/activity`, `/diagnostics`, providers CRUD + `/providers/test`,
`/providers/test-model`, `/providers/{id}/test`, `/providers/{id}/test-model`,
`/providers/{id}/sync-models`, models CRUD + `/models/bulk`, `/models/sync`, keys CRUD +
revoke/rotate, logs list/detail/export(`json|csv|ndjson`)/clear/prune, settings
GET/PATCH/password/sessions/rotate-secret/export/import, `/alerts/test`, audit
list/export.

## Operations / helpers

```rust
// Seeding & credentials
pub fn seed_defaults(state: &AdminState) -> AdminResult<()>;
pub fn migrate_legacy_defaults(state: &AdminState) -> AdminResult<Vec<String>>;
pub fn prune_logs(state: &AdminState) -> AdminResult<i64>;
pub fn verify_dashboard_password(state: &AdminState, password: &str) -> bool;
pub async fn verify_dashboard_password_async(state: &AdminState, password: &str) -> bool;
pub fn set_dashboard_password(state: &AdminState, password: &str) -> AdminResult<()>;

// Retention
pub fn ms_until_next_local_midnight(now_ms: i64) -> i64;
pub fn checkpoint_wal(state: &AdminState) -> WalCheckpointResult;
pub fn sweep_retention(state: &AdminState) -> i64; // never throws; logs outcome
pub fn start_retention_sweeper(state: AdminState, on_sweep: Option<Arc<dyn Fn(i64)+Send+Sync>>) -> RetentionSweeper; // stop()/Drop aborts
// boot order: seed_defaults -> sweep_retention once -> start_retention_sweeper

// Scheduler
pub fn start_scheduler(state: &AdminState) -> SchedulerHandle; // stop()/Drop aborts tasks
pub fn get_scheduler_status(state: &AdminState) -> SchedulerStatus; // includes lastBackupAt/lastBackupError
pub fn reset_scheduler_status(state: &AdminState);
// call start_scheduler(state) at boot; keep the handle alive until shutdown

// Sessions / auth
pub fn resolve_session(state: &AdminState, headers: &HeaderMap) -> Option<SessionRow>; // for /dashboard gate
pub fn resolve_session_headers(state: &AdminState, headers: &HeaderMap) -> Option<ResolvedSession>;
pub fn resolve_session_with_cookie(state: &AdminState, cookie: Option<&str>) -> Option<ResolvedSession>;
pub fn session_cookie_from_headers(headers: &HeaderMap) -> Option<String>;
pub fn parse_session_cookie(value: Option<&str>) -> Option<SessionCookiePayload>;
pub fn build_session_cookie(secret: &str, sid: &str, expires_at: i64) -> String;
pub fn sign_session(secret: &str, sid: &str, expires_at: i64) -> String;
pub const SESSION_COOKIE: &str = "okr_session";
pub fn is_secure_request(info: &RequestInfo, config: &AppConfig) -> bool;
pub fn reset_login_attempts(state: &AdminState);
pub fn check_login_rate_limit(state: &AdminState, ip: &str) -> Option<RateLimitHit>;
pub fn reserve_login_attempt(state: &AdminState, ip: &str) -> Option<RateLimitHit>;
pub fn finish_login_attempt(state: &AdminState, ip: &str, failed: bool);
pub fn record_login_failure(state: &AdminState, ip: &str);
pub const LOGIN_MAX_ATTEMPTS: i64 = 10;
pub const LOGIN_GLOBAL_MAX_ATTEMPTS: i64 = 500;

// Events / SSE
pub use okr_admin::stats::{
    MAX_EVENTS_STREAMS, EVENTS_HEARTBEAT_MS, stats_heartbeat, clear_stats_cache,
    clear_heartbeat_memo, reset_event_streams, active_event_stream_count,
    acquire_event_stream, release_event_stream, event_stream_authorized,
    format_sse_frame, format_sse_json,
};

// Alerts
pub fn notify_provider_event(state: &AdminState, event: &ProviderEvent);
pub fn notify_all_providers_failed(state: &AdminState, status: i64, message: &str);
pub fn notify_key_quota_exhausted(state: &AdminState, key_id: &str, key_name: &str, period: &str, retry_after_seconds: i64);
pub fn notify_key_rate_limited(state: &AdminState, key_id: &str, key_name: &str, retry_after_seconds: i64);
pub fn notify_provider_rate_limited(state: &AdminState, provider_id: &str, provider_name: &str, status: i64);
pub fn observe_request(state: &AdminState, log: &RequestLogRow);
pub async fn send_test_alert(state: &AdminState) -> AdminResult<()>;
pub fn reset_alerts_for_tests(state: &AdminState);

// Metrics
pub const METRICS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";
pub const METRICS_WINDOW_MS: i64 = 3_600_000;
pub fn record_request_metrics(state: &AdminState, log: &RequestLogRow);
pub fn record_cache_hit_metric(state: &AdminState);
pub fn reset_runtime_metrics(state: &AdminState);
pub fn render_prometheus_metrics(state: &AdminState, now: Option<i64>) -> AdminResult<String>; // Some(now) bypasses 2s cache

// Diagnostics
pub fn build_diagnostics(state: &AdminState) -> DiagnosticsReport; // sync, for startup/tests
pub async fn build_diagnostics_async(state: &AdminState) -> DiagnosticsReport;

// Transfer / snapshots
pub fn encrypt_snapshot_json(snapshot: &serde_json::Value, password: &str) -> AdminResult<Value>;
pub fn decrypt_snapshot_envelope(envelope: &Value, password: &str) -> AdminResult<Value>;
pub fn parse_snapshot(state: &AdminState, raw: &Value) -> AdminResult<okr_db::SnapshotData>;
pub fn build_snapshot(state: &AdminState) -> AdminResult<Value>;
pub fn reset_transfer_attempts(state: &AdminState);
pub fn transfer_attempt_count(state: &AdminState) -> usize;

// Provider sync
pub const DEFAULT_PROBE_MAX_BYTES: usize = 8 * 1024 * 1024;
pub fn probe_max_bytes(state: &AdminState) -> usize;
pub async fn probe_provider(creds: &ProviderCredentials, timeout_ms: Option<i64>, max_bytes: usize) -> ProviderProbe;
pub async fn probe_and_record(state, provider, cooldown_ms, timeout_ms, max_bytes, log: &(dyn Fn(&str,&ProviderProbe)+Sync)) -> AdminResult<ProviderProbe>;
pub fn record_probe_success(state, provider_id, latency_ms, status) -> AdminResult<()>;
pub async fn run_provider_sync_route(state, provider, info, audit_action, log_message) -> AdminResult<SyncResult>;
pub async fn sync_all_enabled_providers(state, concurrency: Option<usize>) -> AdminResult<SyncAllResult>;

// Config generation (B-13)
pub fn bump_config_generation() -> u64;
pub fn current_config_generation() -> u64;

// Validation / views (util.rs, used by tests and gateway helpers)
validate_setting, assert_public_provider_url, assert_public_provider_url_resolved,
is_blocked_address, http_base_url, mask_api_key, csv_escape, parse_log_query,
sanitize_settings, build_health, effective_provider_status, setting_timestamp,
audit, bound_user_agent, read_json_body, ...
```

## Compatibility notes

- Session cookies: `<sid>.<expiresAt>.<base64url HMAC-SHA256>` with the DB signing secret
  (`repo.secret()`); flags `HttpOnly; SameSite=Lax; Path=/; Max-Age=...` plus `Secure` when
  the resolved protocol is https or `PUBLIC_URL` is https. Public logout clears it.
- Login brute-force: 10 failures/IP + 500 failures/process per 5 minutes (429 +
  `Retry-After` + `error.retryAfter`); in-flight scrypt reservations are counted.
- Password/transfer limiter: shared per-session bucket (10 failures / 5 min, 429 +
  `Retry-After`); used by `/settings/password`, `/settings/export`, `/settings/import`.
- Snapshot encryption: AES-256-GCM with scrypt(N=16384,r=8,p=1), 16-byte salt, 12-byte IV,
  AAD `opencode-router.settings.encrypted:1`, base64url fields; verified both directions
  against `tests/fixtures/snapshot-encrypted.json` (TS oracle vector). Import of an
  encrypted envelope with a wrong password (including a wrong dashboard password, after
  the shared throttle/audit runs) answers `400 invalid_request`; a plain snapshot keeps
  `401 invalid_password`.
- `/events`: bounded per-client queue (256 frames, oldest dropped when full), ordered
  flush, initial `stats` frame, 5 s heartbeat with session revalidation and close after 3
  consecutive heartbeat failures, max 32 streams (`503 too_many_streams`), and the shared
  1 s heartbeat counts memo. Axum's streaming body applies kernel/HTTP backpressure; the
  TS `drain`-timeout disconnect heuristic is approximated by the bounded queue.
- Scheduler/retention tasks use Tokio tasks and are aborted by their handle's `stop()` /
  `Drop` (the `unref()` equivalent; they never keep the runtime alive).
- SSRF guard checks literal hosts and resolves DNS for provider create/update/test/sync
  and snapshot import when `PROVIDER_ALLOW_PRIVATE_HOSTS=false`.
- Request logs/audit/SSE/metrics never include raw provider keys; provider views mask keys.

## Known gaps / deliberate simplifications

- `audit_filter`/`parse_log_query` count characters rather than UTF-16 code units for
  caps; identical for ASCII/BMP test data.
- ISO timestamps without a timezone are parsed as UTC (TS `Date.parse` uses local time).
- The `GatewayHooks` resets are no-ops unless okr-server wires its gateway state.
- SSE does not implement the raw-socket `drain` 15 s stall counter exactly; it keeps the
  same bounded ordered queue and heartbeat failure semantics.
- `AdminState::with_*` builders must be called before the state is cloned/shared
  (`Arc::get_mut`); construct the state once at boot then clone freely.
