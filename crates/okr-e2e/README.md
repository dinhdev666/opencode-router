# okr-e2e — Rust acceptance harness

Rust port of `scripts/e2e.ts`, `scripts/lib/e2e-http.ts`, `scripts/lib/harness.ts` and
`scripts/mock-upstream.ts`. It boots the built `okr` binary against a throw-away `DATA_DIR`,
runs deterministic in-process mock upstreams (A/B) plus a recording upstream, and exercises the
HTTP/SSE/Admin contract from `docs/SPEC.md` §2 and §3 with 148 named checks.

No Node.js is involved.

## Usage

```bash
# 1. build the server binary
cargo build -p okr-server            # produces target/debug/okr (or use --release)

# 2. run the full acceptance suite (default subcommand is `run`)
cargo run -p okr-e2e
# or directly:
target/debug/okr-e2e run

# missing binary → SKIP (exit 0) instead of failure:
cargo run -p okr-e2e -- run --skip-if-missing

# run only checks whose name contains a substring (debugging aid; disables the floor):
cargo run -p okr-e2e -- run --filter "C2:"

# standalone mock upstream (for okr-tools live-check / screenshots):
cargo run -p okr-e2e -- mock-upstream
# alias: `okr-e2e mock`
```

`okr` binary resolution: `OKR_BIN` env var, else `$CARGO_TARGET_DIR/{debug,release}/okr`, else
`<repo>/target/{debug,release}/okr`. If no binary exists, `run` exits 1 with a build hint unless
`--skip-if-missing` (or `E2E_SKIP_MISSING_BINARY=1`) is set, in which case it prints `SKIP: ...`
and exits 0.

Exit codes: `0` all checks pass (and completeness floor holds), `1` any check failed /
completeness failure / setup error / missing binary without skip.

## Env knobs (same defaults as the TS harness)

| Knob | Default | Meaning |
| --- | --- | --- |
| `E2E_PORT` | 20197 | Gateway port of the main harness |
| `E2E_MOCK_A_PORT` | 20196 | Mock upstream A port |
| `E2E_MOCK_B_PORT` | 20195 | Mock upstream B port |
| `E2E_ALT_PORT` | free ephemeral port | Fixed port for auxiliary servers (SSRF, brute-force, boot failures, secondary server) |
| `E2E_REQUEST_TIMEOUT_MS` | 30000 | Per-request deadline for every harness HTTP call |
| `OKR_BIN` | target/{debug,release}/okr | Path to the built `okr` binary |
| `E2E_SKIP_MISSING_BINARY` | unset | `1`/`true` = exit 0 with `SKIP:` when the binary is missing |
| `MOCK_PORT` | 20196 | `mock-upstream` listen port |
| `MOCK_NAME` | `mock` | Provider/model name the mock advertises |
| `MOCK_KEY` | `sk-dummy-123` | API key the mock expects |

Ports are validated like the TS `parsePort`: non-digit / out-of-range overrides fail naming the
knob (`E2E_PORT must be a port number, got "abc"`).

## Mock upstream (`mock-upstream` subcommand)

Standalone deterministic upstream, same behavior as `scripts/mock-upstream.ts` plus extra
OpenAI surfaces:

- `GET /v1/models` (and `/models`), `POST /v1/chat/completions`, `/v1/responses`,
  `/v1/messages`, `/v1/embeddings`, `/v1/completions`, `/v1/moderations`,
  `/v1/images/generations`, `/v1/messages/count_tokens`, `/v1/responses/input_tokens`.
- Auth: `Authorization: Bearer <MOCK_KEY>` or `x-api-key: <MOCK_KEY>`; otherwise `401` with
  `error.code = invalid_api_key` and the rejection recorded in `authFailures`.
- `GET /__stats` → `{name, served, total, failAfter, alwaysStatus, anthropicVersion}`.
- `POST /__control` accepts `{reset?, failAfter?, alwaysStatus?, delayMs?, retryAfterSeconds?,
  frameDelayMs?, fidelityFrames?, omitUsage?, chatStreamXOpencode?, frameTerminator?,
  streamNoBody?, streamEmpty200?}` and returns the full control state plus the last 5
  `authFailures`.
- Prints `mock upstream "<name>" listening on http://127.0.0.1:<port>/v1`; exits 0 on
  SIGTERM/SIGINT.

## Recording upstream

The harness also runs an in-process recording upstream on an ephemeral port (no fixed knob). It
records every forwarded request (`method`, `url`, `path`, lowercased `headers`, `body`,
`userAgent`) and serves a configurable response (`status`, `body`, `contentType`, `headers`,
`delayMs`, `gzip`, `chunked`, `writeDelayMs`, `partial`) with last-write tracking
(`bytesWritten`, `finished`, `aborted`). This is what proves query-string/header forwarding,
error scrubbing, buffered/chunked/error-body caps, gzip decoding, redirect handling, early
aborts and the sync catalog semantics.

## Scenario groups (`src/scenarios/`)

| Module | Coverage |
| --- | --- |
| `health_auth.rs` | `/health` uptime, `/`→`/dashboard`→`/login` redirects, dashboard shell/assets, admin auth gate, login + cookie flags, trusted-proxy `Secure`, gateway auth preconditions |
| `providers_keys.rs` | provider create/test/draft-test/failure, model sync + metadata, gateway key create/rotate/delete, revoked/disabled keys with single-log-row, per-key RPM budget, model allowlist + filtered `/v1/models`, apiKey validation, SSRF guard (loopback + extended ranges + stored-row sync paths), availability gates, `model_allow_unknown`, deleting syncing provider |
| `gateway.rs` | chat/responses/messages/embeddings/completions/moderations/images surfaces (stream + non-stream), usage accounting, tool calls, vision, reasoning normalization, `/v1/models*` + Anthropic envelopes, streaming BOM/invalid-UTF-8 byte fidelity, mixed-EOL SSE frames, recorded-upstream forwarding (query string, attribution headers, key redaction, 500-char clamp, buffered/chunked caps), 413 body limit, 405/404 catch-all, 204/empty-stream retryable 502s, security headers, gzip decoding, buffered client abort, activeRequests, sync catalog semantics |
| `rotation.rs` | second provider, round-robin distribution, dead-provider failover, 429 failover, cooldown-skipped attempts, non-retryable 400, 3xx `upstream_redirect` + cooldown, 503/501 failover, request timeout, Retry-After > configured cooldown, Retry-After one-hour clamp, all-dead / all-rate-limited aggregates |
| `logging.rs` | log rows (tokens/surfaces/attempts, `/v1/models` row), stats overview, attempt timeline, SSE live events lifecycle, unauthenticated/authenticated malformed JSON single-log-row + start/end pairing, JSON/CSV export, CSV formula escaping + truncation flags, query validation, audit/activity limit validation, model contains filter with literal `%`/`_` |
| `admin_ops.rs` | settings defaults/patch/no hash leak, export→import round-trip, encrypted export→import, prototype-key ignoring, strict validation without partial apply, password rotation/rejection, logout, audit rows, revoke-all >50 sessions, per-session revoke, diagnostics shape + fresh-DB warnings + custom bootstrap password, CSRF Origin/Sec-Fetch-Site, alerts test validation, logs prune validation, secret-masking sweep, log clear + stats cache invalidation |
| `security.rs` | `/metrics` token gate + Prometheus families + no log row + disabled 404, `rotate-secret` env refusal + success rotation, login brute-force 10→429, gateway auth-failure throttle (21st 429, no log row), security headers + CSP without `unsafe-eval` |
| `cors_metrics.rs` | allowlisted CORS preflight (204, no log row, no events), CORS headers on buffered/streamed/error replies, disallowed/absent origin unchanged, malformed `GATEWAY_CORS_ORIGINS` boot abort without echoing the value |

`MIN_E2E_CHECKS` (148) and the required name substrings (`exactly one log row`, `round-robin
distributes`, `CORS preflight`, `embeddings surface`) live in `src/report.rs`; a filtered run
skips the completeness floor.

## Tests

```bash
cargo test -p okr-e2e
# unit tests: config/port parsing, env sanitization, HTTP/SSE/cookie/gzip helpers, mock reply
#             and usage logic, recorder defaults, reporter + completeness floor
# integration: tests/mock_recorder.rs boots the real mock + recorder HTTP servers
# ignored:     tests/acceptance.rs runs the full suite (needs okr binary + free ports):
cargo test -p okr-e2e --test acceptance -- --ignored --nocapture
```

## Deliberate differences from the TS harness

- Mock upstreams A/B and the recorder run in-process (real HTTP servers on the fixed/ephemeral
  ports) instead of as spawned Node children; `/__control` and `/__stats` behave identically.
- Extra checks not in TS: `/v1/completions` (plain + stream), `/v1/moderations`,
  `/v1/images/generations`, encrypted settings export/import round-trip, wrong-current/short
  password rejection, rotate-secret success path, gateway auth-failure throttle, security
  headers/CSP on `/login` and `/health`, fresh-DB custom `DASHBOARD_PASSWORD` diagnostics.
- Dashboard shell check asserts HTML + `/assets/` instead of the React mount id `id="root"`
  (Leptos mount id may differ while rendering the same shell).
- `round-robin` waits (≤4s) for the `/stats` short TTL cache before asserting `byProvider`.
- The 55 session logins for revoke-all run in parallel to keep debug-build scrypt runtime bounded.
- `--filter` is a debugging aid not present in TS.

## Known gaps

- Live-provider smoke (`scripts/live-check.ts`) is not part of this crate.
- Alert webhook delivery is only covered by the no-webhook `400` validation; no outbound
  webhook receiver is started.
- Scheduler/retention interval ticks are covered indirectly (diagnostics scheduler shape, prune
  endpoint validation, log clear); no check waits for a real midnight sweep.
- Browser/dashboard interaction checks belong to the screenshots/CDP harness.
