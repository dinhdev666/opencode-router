# okr-gateway public API

Rust port of `src/gateway/**` plus the upstream/SSE helpers from `src/util/{upstream,sse,models}`.
All observable behavior follows the TypeScript oracle at commit `51f8121` and `docs/SPEC.md` §2.

## Mounting the gateway (okr-server)

```rust
use std::sync::Arc;
use okr_db::Repo;
use okr_gateway::router::gateway_router;
use okr_gateway::state::GatewayState;

let repo = Repo::open(&config)?;
let state = GatewayState::new(config.clone(), Arc::new(repo.clone()))
    .with_active_requests(active_requests.clone())   // shared Arc<AtomicI64>
    .with_generation(generation.clone())             // shared Arc<AtomicU64>
    .with_events(events_adapter)                     // Arc<dyn GatewayEvents>
    .with_alerts(alerts_adapter)                     // Arc<dyn GatewayAlerts>
    .with_metrics(metrics_adapter);                  // Arc<dyn GatewayMetrics>
let app = axum::Router::new()
    // ... admin, health, static routes ...
    .merge(gateway_router(state));
```

`gateway_router` claims only `/v1` and `/v1/{*rest}` (Axum 0.8 catch-all) and does not install a
router-wide fallback, so it can be merged with the root router. Unknown `/v1/*` paths are handled by
the authenticated gateway catch-all (one log row, `404 unknown_endpoint` / `405` + `Allow`).

**Body limit:** the gateway reads the request body itself after authentication and enforces
`config.body_limit` with the documented `413 payload_too_large` envelope. Do not wrap the merged
router with an Axum `DefaultBodyLimit` smaller than `config.body_limit` (Axum's rejection would
bypass the gateway envelope/logging); use `DefaultBodyLimit::disable()` for the gateway scope or a
limit >= `config.body_limit`.

**Client IP:** insert `okr_gateway::state::ClientIp(ip_string)` as a request extension after
resolving `TRUST_PROXY` (exact IP/CIDR list semantics belong to the server), or serve with
`into_make_service_with_connect_info::<SocketAddr>()` so `ConnectInfo` supplies the peer address.
Without either, the gateway falls back to `X-Forwarded-For` only when `trust_proxy` is `Bool(true)`
and otherwise uses `"unknown"`. This value drives the auth-failure throttle and `client_ip` logs.

**Security headers:** the gateway applies the full static header set (including the CSP with
`'wasm-unsafe-eval'`) to every `/v1/*` response, including proxied/streamed replies. When the
dashboard shell is read/changed, call `okr_gateway::security_headers::remember_inline_script_hashes(html)`
so the CSP includes the shell's inline-script hashes; the root app should also apply
`security_headers::security_headers()` to non-gateway responses.

## Shared state and seams

```rust
pub struct GatewayState { /* Clone; all shared handles are Arc */ }
impl GatewayState {
    pub fn new(config: AppConfig, repo: Arc<dyn GatewayRepo>) -> Self;
    pub fn with_events(self, events: Arc<dyn GatewayEvents>) -> Self;
    pub fn with_alerts(self, alerts: Arc<dyn GatewayAlerts>) -> Self;
    pub fn with_metrics(self, metrics: Arc<dyn GatewayMetrics>) -> Self;
    pub fn with_active_requests(self, active: Arc<AtomicI64>) -> Self;
    pub fn with_generation(self, generation: Arc<AtomicU64>) -> Self;
}
```

`GatewayRepo` is implemented for `okr_db::Repo` (`src/db_impl.rs`) and covers the gateway hot path:
`all_settings`, `list_providers`, `get_provider`, `record_provider_success`,
`record_provider_failure`, `list_models`, `get_model`, `has_enabled_model`,
`find_api_key_by_plaintext`, `has_active_api_key`, `touch_api_key`, `get_api_key_usage`,
`insert_log`, `insert_attempt`. All are synchronous; DB errors are mapped to strings and an
unexpected auth/quota DB failure is logged server-side and answered with the masked
`500 internal_error` envelope.

- `GatewayEvents` — `emit_request_start(RequestStartEvent)`,
  `emit_request_end(RequestEndEvent)`, `emit_provider(ProviderEvent)`. Implement by bridging to
  the admin SSE event bus. Event listener panics are caught in the gateway logging helpers.
- `GatewayAlerts` — `provider_event(&ProviderEvent)` and
  `all_providers_failed(status, message)`; implement by calling the admin alert dispatcher.
- `GatewayMetrics` — `record_request(&RequestLogRow)`; implement by calling the admin metrics
  recorder (`recordRequestMetrics`). Default implementations are no-ops.

`active_requests` is incremented once per non-preflight `/v1/*` request (before auth) and
decremented when the response body finishes or the client disconnects. Share the same
`Arc<AtomicI64>` with `/admin/api/stats` so `activeRequests` matches in-flight requests.
`generation` is accepted/stored for server-side sync/import race detection; the gateway does not
mutate it.

## Routing and response contract

- Proxy routes (POST): `/v1/chat/completions`, `/v1/completions`, `/v1/responses`,
  `/v1/responses/input_tokens`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/embeddings`,
  `/v1/moderations`, `/v1/images/generations`.
- `GET|HEAD /v1/models` and `/v1/models/{id}` (Anthropic shape when `anthropic-version` is present).
- `OPTIONS` with an allowlisted `Origin` is a CORS preflight (`204`, no auth, no log row/events,
  no active-request count) when `config.gateway_cors_origins` is non-empty.
- Every other `/v1`/`/v1/*` request requires a gateway API key and writes exactly one
  `request_logs` row plus a paired `request:start`/`request:end` event pair (the documented
  auth-failure-throttle exception writes no row/events).
- One log row is written before a buffered/error response completes; streaming success logs when
  the stream ends. Auth, key rate-limit and quota rejections are logged with `emit_start`.
- Proxy responses carry `x-opencode-router-request-id`; proxied/failed-attempt responses also carry
  `x-opencode-router-provider`, `x-opencode-router-name`, `x-opencode-router-attempts`.
  Upstream allowlisted headers are relayed; `content-encoding` is never forwarded and upstream
  gzip/deflate/br bodies are decoded by the reqwest client.

## Pure helpers exposed for admin/server/tests

- `payload`: `strip_x_opencode`, `strip_x_opencode_text`, `strip_top_level_x_opencode`,
  `rewrite_sse_frame`, `next_boundary`.
- `normalize`: `normalize_body`, `requested_effort_for`, `effort_from_thinking`.
- `rotation`: `parse_rotation_strategy`, `order_providers`, `RotationCursor`,
  `RotationOptions`, strategies `round-robin`/`priority`/`random`/`health`.
- `affinity`: learned model-owner and sticky affinities with TTL/cap constants.
- `throttle`: `IpFailureThrottle` (auth-failure bucket), `KeyRateLimiter` (per-key RPM bucket).
- `limits`: `ProviderSlots` per-provider concurrency bulkhead.
- `cors`: `is_allowed_origin`, `merge_vary`, `allowed_request_headers`, `preflight_headers`,
  `cors_response_headers`, `apply_cors_response_headers`, exposed/allowed constants.
- `security_headers`: `security_headers()`, `apply_security_headers`,
  `remember_inline_script_hashes`, `content_security_policy`.
- `forward_headers`: client header allowlist builder.
- `upstream`: `join_url`, `redact_url`, `parse_retry_after`, `parse_upstream_response_max_bytes`,
  `forwarded_response_headers`, `sanitize_header_value`, `sanitize_credential`,
  `is_valid_header_value`, `upstream_fetch`, `AbortHandle`, `UpstreamResponse` capped/prefix reads.
- `ssrf`: `assert_public_provider_url(raw_url, allow_private)`,
  `assert_public_provider_url_resolved(raw_url, allow_private)` (tokio DNS lookup),
  `check_resolved_addresses(addrs, allow_private)`, `is_blocked_ip`, `SsrfError::to_api_error()`
  (`400 invalid_request` with the documented `PROVIDER_ALLOW_PRIVATE_HOSTS` message). The proxy
  itself does not re-check provider URLs on every request (the TS oracle only guards admin
  save/probe/sync/transfer paths); admin/server should call these helpers on those paths.
- `auth`: `extract_api_key`, `authenticate`, `AuthFailure`, touch-throttle reset.
- `logging`: `record_request_log`, `log_rejected_request`, `new_attempt`,
  `emit_request_start`, `emit_request_end`, `emit_provider_transition`,
  `provider_failure_state`, `RequestLogInput`, `NewAttempt`.
- `usage`: OpenAI/Anthropic/Responses usage extraction and merge.
- `sse`: `SseParser`, `format_sse_frame`, `format_sse_json`.
- `proxy`: `proxy_route_for`, `unsupported_parameter_name`, `parseRetryAfter` equivalent
  (`upstream::parse_retry_after`), `body_read_failure_status`, `pre_body_write_failure_status`,
  `smallest_cooldown_until`, `retry_after_seconds`, `SSE_MAX_FRAME_BYTES`,
  `run_proxy_task`, `reset_state_seams`.
- `router`: `gateway_router`, `gateway_dispatch`, `surface_for_url`,
  `ROUTER_REQUEST_ID_HEADER`.

## Dependencies added to this crate

`reqwest` features `gzip`, `deflate`, `brotli` (matches Node fetch auto-decompression);
`chrono`, `regex`, `rand`, `uuid`, `sha2`, `base64` (already workspace dependencies);
`serde_json` feature `preserve_order` (byte-order fidelity for rewritten JSON). `tower` is a
dev-dependency for router tests.

## Tests

```bash
cargo test -p okr-gateway
```

- `tests/unit.rs`: payload rewrite/SSE boundaries, reasoning normalization, usage shapes,
  rotation/cooldown/health, throttles, CORS, SSRF literal/resolved, auth extraction, upstream URL/
  retry-after/header helpers, CSP hashes, affinity TTL/caps.
- `tests/proxy_integration.rs`: real `okr-db` in-memory repo + mock upstream HTTP servers covering
  auth/limits/quotas, models shapes/allowlist, buffered byte pass-through, SSE rewrite/usage,
  failover/all-429 aggregation, fatal 4xx/3xx, response caps/error-body prefixes, validation/405/
  404/body limit, key rate limit/daily quota, reasoning + compat retry, CORS preflight/response,
  events pairing, gzip decode, retry-after clamp, round-robin both providers, anthropic-version
  forwarding, stream negotiation, idle timeout, embeddings and count_tokens.

## Known integration notes / gaps

- The gateway is self-contained on Axum; `okr-server` must bridge `GatewayEvents`/`GatewayAlerts`/
  `GatewayMetrics` to the admin implementations for dashboard SSE, webhooks and metrics parity.
- `TRUST_PROXY` CIDR-list resolution is the server's responsibility (insert `ClientIp`).
- SSRF DNS pinning (connecting to the validated resolved address) is not implemented at the
  reqwest transport layer; the literal and resolved-address guards are provided for admin paths.
