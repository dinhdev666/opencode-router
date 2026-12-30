# OpenCode Router

[![CI](https://github.com/dinhdev666/opencode-router/actions/workflows/ci.yml/badge.svg)](https://github.com/dinhdev666/opencode-router/actions/workflows/ci.yml)
[![Publish image](https://github.com/dinhdev666/opencode-router/actions/workflows/publish.yml/badge.svg)](https://github.com/dinhdev666/opencode-router/actions/workflows/publish.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)

Multi-provider **LLM gateway** with a premium glassmorphism dashboard.
One endpoint for every client: OpenAI **Chat Completions**, OpenAI **Responses**, OpenAI **Embeddings**, and
Anthropic **Messages** — all four forwarded to a pool of interchangeable upstream providers with automatic
round-robin failover so a single rate-limited provider never stops your traffic.

Written in Rust: Axum/Tokio server, bundled SQLite via `rusqlite`, and a Leptos CSR dashboard compiled to
WebAssembly. One native binary plus static assets — no Node.js or pnpm in the build, run or release path.

```
client (OpenAI SDK / Anthropic SDK / curl) ──▶ OpenCode Router :20125 ──▶ provider A (round-robin)
                                                                      ├─▶ provider B (failover on 429/5xx)
                                                                      └─▶ provider C (cooldown aware)
```

## Screenshots

| Login | Overview (dark) |
| --- | --- |
| ![Login](docs/screenshots/login.jpg) | ![Overview](docs/screenshots/overview.jpg) |

| Overview (light) | Logs |
| --- | --- |
| ![Light theme](docs/screenshots/overview-light.jpg) | ![Logs](docs/screenshots/logs.jpg) |

| Providers | Models |
| --- | --- |
| ![Providers](docs/screenshots/providers.jpg) | ![Models](docs/screenshots/models.jpg) |

![Settings](docs/screenshots/settings.jpg)

## Features

- **Native API surfaces**: `POST /v1/chat/completions`, `POST /v1/responses`, `POST /v1/messages`,
  `POST /v1/embeddings`, plus legacy `/v1/completions` and buffered `/v1/moderations` /
  `/v1/images/generations` pass-throughs, audio `/v1/audio/speech` and multipart
  `/v1/audio/transcriptions`/`translations` (+ `POST /v1/messages/count_tokens`, `POST /v1/responses/input_tokens`,
  `GET /v1/models`). Embeddings/moderation/image/audio routes are buffered-only.
- **Full pass-through fidelity**: tool calling, vision/image/video/audio/PDF content parts, and reasoning
  (`reasoning_effort`, `reasoning.effort`, Anthropic `thinking`) are preserved end-to-end.
- **Byte-level pass-through**: request bodies are forwarded unchanged unless reasoning or
  `stream_options` normalization applies, and streamed frames keep the upstream bytes (invalid UTF-8 and a
  leading BOM included).
- **Provider rotation**: round-robin (default), `priority`, `random` or `health` ordering with automatic failover on
  retryable upstream errors (`408`/`409`/`425`/`429`/`5xx`, network errors and timeouts), per-provider
  cooldowns, and per-attempt logging (timed-out attempts included). A synced model keeps rotating across the
  whole pool; when a provider that does not own the model answers `404`, the router retries the owner and
  remembers it for a short TTL, so a mixed-vendor setup works without pinning a shared catalogue to one
  account. A provider that rejects the `prompt_cache_key` cache hint (`400 unsupported_parameter`) is retried
  once without that hint, so standard OpenAI clients keep working against providers without prompt caching.
  Prompt-cache/session affinity (`prompt_cache_key` or `x-opencode-router-sticky`) keeps repeated requests on
  the same healthy provider. Providers also support custom headers, model aliases, concurrency bulkheads and
  weights (honoured by round-robin/random/health ordering; the bulkhead is held through streaming); the
  whole-request deadline (`request_total_timeout_ms`) bounds failover time. An optional exact-match response
  cache (`response_cache_enabled`) returns buffered JSON responses with `x-opencode-router-cache: hit` and
  records hits in Prometheus.
- **Gateway API keys are mandatory** (`okr-…`, accepted as `Authorization: Bearer` or `x-api-key`; other
  `Authorization` schemes are rejected). Rotate a key without changing its id or counters, or give it an
  optional **expiry** (`401 key_expired` afterwards); revoked keys cannot be re-enabled or rotated
  (`409 key_revoked`). Each key can carry a **per-minute request budget** (`429 rate_limit_exceeded` +
  `Retry-After`), **daily/monthly request and token quotas** (`429 quota_exceeded`), a **model allowlist**
  (`403 model_not_allowed` before any provider is called), **CIDR/IP restrictions** (`403 ip_not_allowed`) and
  **surface restrictions** (`403 surface_not_allowed`). Rejected
  credentials are token-bucketed per client IP (`429` past the budget, without inflating the log), and the
  upstream answer must match the negotiated shape — a JSON body on a streaming call (or an event stream on a
  buffered call) fails over instead of leaving the SDK with an empty completion.
- **Model registry**: synced from any single provider (all providers expose the same catalogue) or added manually.
  Empty until you configure a provider.
- **Dashboard** (login required, default password `123456`): Overview with live traffic, API Keys (create,
  enable/disable, rotate, revoke, optional expiry), Providers (test, sync, cooldown state), Models (filters,
  bulk actions), Logs (filters, live tail, absolute or relative windows, export), Settings (routing,
  retention, sessions, secret rotation, filterable/exportable audit trail). System/light/dark, Inter, Lucide,
  glassmorphism. Every document/API response carries `nosniff`, frame-denial and CSP headers (the hijacked
  `/admin/api/events` SSE stream writes its own transport headers, as documented in SPEC), and the Logs page offers an
  absolute/relative time toggle plus drill-down links from Overview. The dashboard is Leptos CSR compiled to
  `wasm32-unknown-unknown` and packaged by Trunk into `web/dist`; the CSP adds `'wasm-unsafe-eval'` to
  `script-src` alongside the inline-script hashes for WebAssembly (the one deliberate security-header delta).
- **Minimal logging by default**: request logs are metadata only (no request/response bodies), a
  `User-Agent` is truncated to 120 characters, a first-attempt success stores no extra attempt row, and
  history older than **3 days** is archived into compact rollups for long-window stats, then purged at boot
  and every local midnight. Log search uses SQLite FTS5 when the runtime provides it (otherwise a LIKE
  fallback); exports can stream NDJSON without truncation.
  Both windows stay configurable in Settings (`log_retention_days`, `audit_retention_days`,
  `rollup_retention_days`, optional `log_max_rows` cap).
- **Settings backup & restore**: export every setting, provider, model and gateway key (plus the dashboard
  password hash) to a JSON file — encrypted with AES-256-GCM from the dashboard password by default (explicit
  `encrypt:false` opts into plaintext) — and import it back. Logs are never included, and both directions
  re-ask for the dashboard password. `cargo xtask backup` creates a verified online SQLite copy under
  `<DATA_DIR>/backups`; the scheduler can run the same verified backup automatically (`auto_backup_enabled`,
  `backup_interval_ms`, `backup_keep`).
- **Optional CORS** for browser clients (`GATEWAY_CORS_ORIGINS`, exact origins only) and **Prometheus
  metrics** (`GET /metrics`, token-gated by `METRICS_TOKEN` (≥16 chars when set), never a logged request; native
  counters, a response-cache hit counter and a request-duration histogram alongside trailing-window gauges).
- **Operations**: `GET /ready` readiness/draining, provider generation smoke tests, HMAC-signed incident
  webhooks (provider failures, key quota/rate limits, provider 429s and optional rolling error-rate alerts),
  upstream request correlation IDs, and provider concurrency/weight controls.
- **SQLite** storage via bundled `rusqlite` — no external SQLite library or Node runtime required.

## Requirements

- **Rust** toolchain pinned by `rust-toolchain.toml` (channel `1.100.1`, with `rustfmt`, `clippy` and the
  `wasm32-unknown-unknown` target); `rustup` installs it on first use inside the repository.
- **Trunk** `v0.22.3` on `PATH` (or `TRUNK_BIN` pointing at the binary).
- **Tailwind CSS standalone CLI** `v4.1.14` (or newer v4.1) on `PATH` as `tailwindcss` (or `TAILWIND_BIN`).
  No Node.js, npm or pnpm is needed.
- `git` for the commit-message linter and release tag selection.
- Chrome/Chromium only for `cargo xtask screenshots`; Docker only for the container image.

## Quick start

```bash
cargo xtask build     # release build of okr + okr-tools, standalone Tailwind CSS, Trunk dashboard -> web/dist
target/release/okr    # http://127.0.0.1:20125

# development loop
cargo run -p okr-server    # debug build; serves web/dist (run cargo xtask build first for dashboard assets)
cargo test --workspace     # all workspace crates, including okr-web

# before opening a pull request
cargo xtask verify         # fmt -> clippy -> tests -> docs drift -> env-template parity -> checker self-tests -> commit lint -> build -> boot smoke -> e2e
```

Dashboard-only rebuilds (the server picks up `web/dist` on the next request):

```bash
tailwindcss -i crates/okr-web/styles.css -o crates/okr-web/public/styles.css --minify
trunk build --release --config crates/okr-web/Trunk.toml
```

Open <http://127.0.0.1:20125> → you are redirected to the dashboard login. Default password **`123456`**
(change it in *Settings → Security*).

Then: **Providers → Add provider** (id, display name, base URL such as `http://127.0.0.1:20123/v1`, API key)
→ **Test** → **Sync models** → **API Keys → Create key**. The gateway refuses traffic until at least one
enabled provider, one enabled model *and* one API key exist (the dashboard shows `Gateway ready` only then).

## Configuration

| Env | Default | Meaning |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Bind address |
| `PORT` | `20125` | HTTP port |
| `DATA_DIR` | `./data` | SQLite database + persisted signing secret |
| `LOG_LEVEL` | `info` | Log level (`tracing` filter) |
| `BODY_LIMIT` | `134217728` | Max request body in bytes (base64 media); must be a positive integer |
| `DASHBOARD_PASSWORD` | `123456` | Only used when the password hash is first created; trimmed, and empty/whitespace falls back to the shipped `123456` |
| `ROUTER_SECRET` | generated in `<DATA_DIR>/.secret` | HMAC secret for dashboard sessions; trimmed, and whitespace-only counts as unset. When set, rotation is refused with `409 secret_from_env` |
| `SESSION_TTL_MS` | `604800000` | Dashboard session lifetime (7 days) |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-*` for `request.ip` (login brute-force guard + `client_ip` logs). Accepts `true`/`false` (also `yes`/`no`/`on`/`off`) or a comma-separated list of proxy IPs/CIDRs; numeric hop counts and malformed entries abort the boot. `X-Forwarded-For` resolves right-to-left, skipping trusted hops, and `X-Forwarded-Proto` is trusted only from a trusted peer. Enable only behind a trusted proxy |
| `PROVIDER_ALLOW_PRIVATE_HOSTS` | `false` | Allow provider test/sync to reach loopback/link-local/private hosts (SSRF guard off) |
| `GATEWAY_CORS_ORIGINS` | unset | Comma-separated exact browser origins allowed to call `/v1/*` (CORS); unset = disabled. Never `*`; a malformed entry aborts the boot |
| `METRICS_TOKEN` | unset | Bearer token for the Prometheus `GET /metrics` endpoint; unset = the endpoint answers `404`; when set must be at least 16 characters |
| `WEB_DIST_DIR` | `<repo>/web/dist` | Directory served as the dashboard build |
| `PUBLIC_URL` | unset | Optional absolute public base URL of this deployment; trimmed, empty counts as unset, and a malformed or non-http(s) value aborts the boot. An `https://` value also forces `Secure` session cookies |
| `NODE_ENV` | `development` | Read by the server logger (`crates/okr-server/src/logging.rs`): `production` disables the pretty logger and keeps JSON logs (not read by config) |

[.env.example](.env.example) is the same list as a copy-paste template. Copy it to `.env` in the
repository root — the server loads that file automatically at boot (`load_dot_env`); variables already set in
the environment always win over the file. The template binds to `127.0.0.1` by default — set
`HOST=0.0.0.0` only behind a reverse proxy with TLS and after changing the dashboard password. Providers that
live on the same machine or LAN (`http://127.0.0.1:…`) additionally need
`PROVIDER_ALLOW_PRIVATE_HOSTS=true` **before start**: the value is read once at boot.
`cargo xtask check-docs` fails when the template and the env vars read by the server configuration disagree,
or when a documented default contradicts the code.

Runtime settings (rotation strategy, retry budget, provider cooldown, request timeout, SSE idle timeout,
automatic model sync — **off by default**, every three hours once enabled — log retention, audit retention,
response cache, automatic backups, alert event thresholds, …)
live in **Dashboard → Settings**.

## Docker

The image is a multi-stage Rust build: the `builder` stage uses a digest-pinned `rust:1-bookworm`, installs the pinned
`wasm32-unknown-unknown` target from `rust-toolchain.toml`, the pinned standalone Tailwind CLI and a prebuilt
Trunk binary and static musl wasm-bindgen CLI for the target architecture (all release downloads are SHA-256 verified), then runs the same release build as `cargo xtask build`
(`cargo build --release --bin okr --bin okr-tools`, Tailwind, Trunk → `web/dist`). The `runtime` stage is
a digest-pinned `debian:bookworm-slim` with CA certificates only; it runs as the unprivileged `okr` user (**uid/gid 1000**)
and ships `/usr/local/bin/okr`, `/usr/local/bin/okr-tools` and `/app/web/dist`. The same Dockerfile builds
`linux/amd64` and `linux/arm64` (Tailwind and Trunk assets follow `TARGETARCH`). No Node, pnpm, build tools,
dev dependencies or `.env` file end up in the final image.

```bash
docker build -t opencode-router:dev .

# SQLite + signing secret persist in the named volume; 20125 is the gateway port
# The mapping is published on loopback only — see "Exposure" below.
docker run -d --name opencode-router \
  -p 127.0.0.1:20125:20125 \
  -v opencode-router-data:/data \
  -e DASHBOARD_PASSWORD='change-me' \
  opencode-router:dev
```

Or use the bundled stack: `docker compose up -d --build` (`docker-compose.yml` publishes `127.0.0.1:20125:20125`, keeps
`/data` in the `router-data` volume, sets `restart: unless-stopped` and declares the health check). See the
commented optional environment variables in `docker-compose.yml` (`DASHBOARD_PASSWORD`, `ROUTER_SECRET`,
`TRUST_PROXY`, `PUBLIC_URL`, `PROVIDER_ALLOW_PRIVATE_HOSTS`, `GATEWAY_CORS_ORIGINS`, `METRICS_TOKEN`);
`docker compose down` keeps the volume, `docker compose down -v` deletes it. `cargo xtask backup` is available
inside the container as `docker compose exec router okr-tools backup`.

### Release images (Docker Hub)

A version tag publishes the image built from that commit — no manual `docker build`/`docker push`:

```bash
git tag v2.0.0 && git push origin v2.0.0
# → <namespace>/opencode-router:2.0.0  (+ :latest when this is the newest stable release on main)
```

`.github/workflows/publish.yml` first runs the full `cargo xtask verify` gate on the tagged commit itself (the
`Verify tagged commit` job), then pushes `<namespace>/opencode-router:2.0.0`, builds `linux/amd64` and
`linux/arm64`, and **pulls the published tag back** to smoke-test it (`/health` → `"status":"ok"`,
`/dashboard` → `302 /login`). Only after that smoke test passes does it move
`<namespace>/opencode-router:latest` onto the same digest (`docker buildx imagetools`, no second build), so
the default pull tag never points at an unverified image. So a release is only green when the artifact on
Docker Hub actually boots.

- **One-time setup.** Add the repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` (a Docker Hub
  access token with **Read & Write** scope; never your account password) under *Settings → Secrets and
  variables → Actions*. The optional repository **variable** `DOCKERHUB_NAMESPACE` publishes into an
  organisation; without it the namespace is `DOCKERHUB_USERNAME` itself.
- **`latest` follows the newest stable release.** It only moves for a stable tag (`v2.0.0`, not
  `v2.0.0-rc.1`) that is the highest stable tag merged into `main`, compared numerically by
  `okr-tools highest-stable-tag` (`v1.10.0` > `v1.9.0`);
  tags kept on unmerged branches and `allow_unmerged` publishes never touch it. Re-running an older tag
  republishes that version alone, the build always comes from the tagged commit (checked out as
  `refs/tags/<tag>`) and the smoke job compares the image's `org.opencontainers.image.revision` label with
  the tag's commit. The `latest` job is serialized in its own `publish-latest-*` concurrency group and
  re-fetches tags and `origin/main`, then recomputes the highest stable tag immediately before retagging: a
  slow older release that is no longer the highest skips the move, so `latest` cannot move backwards. Deleting
  a published tag upstream does not by itself retag `latest`; it only changes what a later run computes.
- **Guards.** A tag that is not `v<major>.<minor>.<patch>[-prerelease]` (validated by
  `okr-tools strict-semver`), or that does not point to a commit already on `main`, fails the run instead of
  publishing; the `Verify tagged commit` job additionally proves that exact tag commit passes the full
  `cargo xtask verify` gate before `Build & push` can start. The tag version must also equal the
  `[workspace.package] version` in `Cargo.toml`, because the app reads its runtime version from that
  manifest via `CARGO_PKG_VERSION`. Both architectures (`linux/amd64`, `linux/arm64`) are always built —
  there is no per-run override, so re-publishing an existing tag can never quietly drop an architecture.
- **Re-publishing.** *Actions → Publish image → Run workflow* takes an existing tag and an
  `allow_unmerged` escape hatch for the `main` check. Target platforms are **not** a run input — the
  workflow fixes `linux/amd64,linux/arm64` in its `env`, so a re-publish can never drop an architecture.

Then run the published image instead of building locally:

```bash
docker run -d --name opencode-router -p 127.0.0.1:20125:20125 \
  -v opencode-router-data:/data \
  -e DASHBOARD_PASSWORD='change-me' \
  <namespace>/opencode-router:latest
```

- **Volumes and permissions.** The image creates `/data` owned by uid/gid `1000` before declaring
  `VOLUME /data`, so a fresh named volume inherits that ownership and the non-root process can bootstrap
  `opencode-router.db`, its WAL files and `.secret` without any manual `chown`. When bind-mounting a host
  directory instead, `chown -R 1000:1000 <dir>` first or the process cannot write.
- **Build context.** `.dockerignore` keeps `target/`, `web/dist/`, `data/`, `tmp/`, `.git` and every
  `.env*` file (except the `.env.example` template) out of the context, so the build is fast and no host
  secret is ever copied into a layer.
- **Health check.** `GET /health` must answer `200` with `"status":"ok"`; the image `HEALTHCHECK` runs
  `/usr/local/bin/okr healthcheck` every 30 s (no `curl` or Node in the slim image), and compose reuses the
  same command.
- **Dashboard password.** The built-in default is **`123456`** and must be changed (*Settings → Security*, or
  set `DASHBOARD_PASSWORD` before the first boot — it is only read while no password hash exists yet).
- **Providers on the Docker host** (`http://host.docker.internal:20123/v1`) count as private/loopback hosts, so
  the SSRF guard has to be disabled explicitly for the container: `-e PROVIDER_ALLOW_PRIVATE_HOSTS=true`
  (read once at boot). Keep it `false` when providers are public.
- **Exposure.** `HOST` is `0.0.0.0` inside the container; publish the port on `127.0.0.1` or terminate TLS in a
  reverse proxy and set `TRUST_PROXY=true` there — the login brute-force guard and `client_ip` logs key on
  `X-Forwarded-*` only behind a trusted proxy.

## Using the gateway

### OpenAI SDK (Python)

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:20125/v1", api_key="okr-...")

# Chat Completions (default surface)
print(client.chat.completions.create(model="opencode/flint-40b-free",
                                     messages=[{"role": "user", "content": "hello"}]).choices[0].message.content)

# Responses surface
print(client.responses.create(model="opencode/flint-40b-free", input="hello").output_text)

# Embeddings surface (buffered pass-through)
print(client.embeddings.create(model="opencode/flint-40b-free", input=["hello"]).data[0].embedding)
```

### Anthropic SDK (TypeScript)

```ts
import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({ baseURL: 'http://127.0.0.1:20125', apiKey: 'okr-...' });
const message = await client.messages.create({
  model: 'opencode/flint-40b-free',
  max_tokens: 512,
  thinking: { type: 'enabled', budget_tokens: 2048 },
  messages: [{ role: 'user', content: 'hello' }],
});
```

### curl

```bash
# chat completions (streaming)
curl -N http://127.0.0.1:20125/v1/chat/completions \
  -H "Authorization: Bearer okr-..." -H 'content-type: application/json' \
  -d '{"model":"opencode/flint-40b-free","stream":true,"reasoning_effort":"low",
       "messages":[{"role":"user","content":"hello"}]}'

# messages (Anthropic)
curl http://127.0.0.1:20125/v1/messages \
  -H "x-api-key: okr-..." -H 'anthropic-version: 2023-06-01' -H 'content-type: application/json' \
  -d '{"model":"opencode/flint-40b-free","max_tokens":256,"messages":[{"role":"user","content":"hello"}]}'

# embeddings
curl http://127.0.0.1:20125/v1/embeddings \
  -H "Authorization: Bearer okr-..." -H 'content-type: application/json' \
  -d '{"model":"opencode/flint-40b-free","input":["hello"]}'

# models
curl http://127.0.0.1:20125/v1/models -H "Authorization: Bearer okr-..."
```

Every `/v1/*` response carries `x-opencode-router-request-id`. Responses served (or failed) by an upstream
provider also carry `x-opencode-router-provider`, `x-opencode-router-name` and `x-opencode-router-attempts`;
errors raised before an attempt (auth, routing, validation) carry the request id only. A `429
all_providers_rate_limited` answer includes `Retry-After` and `x-opencode-router-cooldown-until`, and relayed
upstream headers (`retry-after`, `x-ratelimit-*`, `openai-*`, `anthropic-*`, `x-stainless-*`) pass through.

Browser clients are supported opt-in: set `GATEWAY_CORS_ORIGINS` to the exact origins allowed to call
`/v1/*` (never `*`) and the gateway answers preflights and exposes the router headers to those origins, while
dashboard sessions and CSRF rules stay untouched. See [docs/SPEC.md](docs/SPEC.md) §2.8.

See [docs/API.md](docs/API.md) for the full gateway reference and [docs/SPEC.md](docs/SPEC.md) for the
dashboard/admin API contract.

## Project layout

```
Cargo.toml / Cargo.lock    workspace + committed lockfile
rust-toolchain.toml        pinned Rust channel, rustfmt/clippy, wasm32-unknown-unknown
crates/
  okr-core/                config, domain types, error envelopes, crypto (scrypt/HMAC),
                           model normalization, validation, shared settings registry
  okr-db/                  SQLite schema, migrations, repositories, transactions
  okr-gateway/             API-key auth, rotation/failover, affinity, payload rewrite,
                           streaming proxy, logging/usage, CORS, IP throttle, /v1/models
  okr-admin/               dashboard API (auth, providers, models, keys, logs, settings,
                           transfer/backup, audit, metrics, diagnostics, scheduler, SSE)
  okr-server/              Axum app assembly, middleware, static/SPA serving, boot/shutdown,
                           health/ready, binary `okr` (and `okr healthcheck`)
  okr-tools/               `xtask` + `okr-tools` binaries: build, verify, checkers, smoke,
                           backup, live-check, screenshots, release-tag helpers
  okr-e2e/                 Rust acceptance harness + in-process mock upstreams/recorder
  okr-web/                 Leptos 0.8 CSR dashboard (Trunk.toml, styles.css, public assets)
web/dist/                  generated static dashboard served by okr-server (git-ignored)
tests/fixtures/            oracle SQLite fixture + encrypted snapshot fixture for Rust tests
docs/                      SPEC.md (contract), API.md (gateway reference), screenshots
.github/workflows/         CI and image publishing
```

## Verification

```bash
cargo xtask verify          # ordered gate mirroring CI: fmt -> clippy -> test -> check-docs -> check-env-example
                            # -> check-workflows -> checker self-tests -> commit lint -> build -> smoke -> e2e
cargo xtask verify --fast   # same gate without build + e2e; smoke is skipped when the okr binary is older than its sources
cargo xtask verify --list   # print the ordered stages and their commands
cargo test --workspace      # all workspace crates, including okr-web
cargo xtask check-docs      # doc drift: env vars, routes, settings, .env.example and documented defaults
cargo xtask check-env-example  # .env.example <-> server config env parity + documented-default comparison
cargo xtask check-workflows # GitHub Actions must stay pinned to full commit SHAs
cargo xtask check-commits   # Conventional Commits check (origin/main..HEAD; SKIPs without that ref)
cargo xtask build           # release binaries + standalone Tailwind CSS + Trunk build -> web/dist
cargo xtask smoke           # boots the built okr binary: /health 200, /dashboard 302 -> /login, clean SIGTERM
cargo xtask backup          # consistent online SQLite backup into <DATA_DIR>/backups (keeps newest 14)
cargo xtask live-check      # smoke-tests a real provider (skips when it answers 429)
cargo xtask screenshots --strict   # headless Chrome UI check + PNG screenshots
cargo run -p okr-e2e        # full acceptance suite (needs a built okr binary; missing binary -> SKIP with --skip-if-missing)
cargo run -p okr-e2e -- mock-upstream   # standalone mock upstream
```

`cargo xtask verify` stops at the first failing stage, prints a per-stage timing line and exits non-zero. Each
stage runs in its own process group on Unix; on timeout the whole group gets `SIGTERM` and, after a 5 s grace
period, `SIGKILL` (Windows uses `taskkill /T /F`). The `lint-commits` stage prints an explicit SKIP when the
checkout has no `origin/main` ref. In `--fast`, `build` and `e2e` are skipped and `smoke` is skipped with a
logged reason when the `okr` binary is older than `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` or any
`crates/**/*.rs`/`Cargo.toml`; a missing binary makes `smoke` print SKIP.

CI calls the same gate instead of repeating the command list in YAML: the required `Lint & test` job runs
`cargo xtask verify --fast`, the `Build & e2e` job runs the full `cargo xtask verify` and uploads the
`okr`/`okr-tools` binaries, `web/dist/` and the verify log, and a `windows-latest` leg (`Windows checks`) runs
the same fast gate, installs Trunk + Tailwind, then runs `cargo xtask build` and `cargo xtask smoke` to catch
process-spawning, CRLF and signal-handling failures a Linux-only CI cannot see. The non-required `Docker
image` job builds the image and boots it against a throw-away volume, asserting `/health`, the
`/dashboard` gate and that the image `HEALTHCHECK` turns healthy. The optional `Browser UI smoke` job runs
`cargo xtask screenshots --strict` only on manual `workflow_dispatch`; it is not part of the required PR gate.

The checkers ship negative self-tests: `--self-test` builds throw-away fixture trees/commits and requires
every known bad input (undocumented env var/route/setting, missing route, bad `.env.example` entry,
contradicting documented default, bad commit type, uppercase description, trailing period, missing
`BREAKING CHANGE:` footer, breaking PR title without a body footer, empty range, unknown `--single` sha,
tooling-prefixed PR title) to be rejected. CI runs them, so a silently disabled check cannot pass.
`--self-test-invert <case>` flips one case on purpose and must exit non-zero with `[inverted expectation]`;
a misspelled case name fails and lists the valid names. Every self-test enforces a fixture floor (docs 20,
env 7, commits 13 cases) and that each expected case registered and ran, so an emptied or truncated fixture
list fails instead of passing vacuously.

### Tooling reference

All tooling lives in `crates/okr-tools` (`cargo xtask <command>` is an alias for
`cargo run -p okr-tools --bin xtask -- <command>`; the `okr-tools` binary exposes the same commands) and
`crates/okr-e2e`. See [crates/okr-tools/README.md](crates/okr-tools/README.md) and
[crates/okr-e2e/README.md](crates/okr-e2e/README.md).

| Command | Purpose | Env knobs / flags |
| --- | --- | --- |
| `cargo xtask build` | Release `okr` + `okr-tools`, Tailwind CSS, Trunk dashboard | `TAILWIND_BIN`, `TRUNK_BIN` |
| `cargo xtask verify [--fast] [--list]` | Ordered CI-mirroring gate | `--fast` skips build + e2e; `--list` prints stages |
| `cargo xtask smoke [--bin <path>]` | Boot the built `okr` binary and assert health, the `/dashboard` gate and a clean `SIGTERM` | `OKR_BIN`; SKIPs (exit 0) when no binary exists |
| `cargo run -p okr-e2e -- run [--filter <substr>] [--skip-if-missing]` | Full acceptance run against the built `okr` binary | `OKR_BIN`, `E2E_PORT` (20197), `E2E_MOCK_A_PORT` (20196), `E2E_MOCK_B_PORT` (20195), `E2E_ALT_PORT` (free port), `E2E_REQUEST_TIMEOUT_MS` (30000), `E2E_SKIP_MISSING_BINARY` |
| `cargo run -p okr-e2e -- mock-upstream` | Standalone mock upstream | `MOCK_PORT` (20196), `MOCK_NAME` (`mock`), `MOCK_KEY` (`sk-dummy-123`) |
| `cargo xtask backup [--keep 14]` | Verified online SQLite backup; keeps newest 14 files | Normal `DATA_DIR`/config loading |
| `cargo xtask live-check [--bin <path>]` | Smoke test a real provider | `LIVE_PORT` (20194), `LIVE_UPSTREAM`/`E2E_UPSTREAM`, `LIVE_KEY`/`E2E_UPSTREAM_KEY`, `LIVE_MODEL`, `LIVE_VISION_MODEL`, `LIVE_REQUEST_TIMEOUT_MS` (60000), `OKR_BIN` |
| `cargo xtask screenshots [--strict]` | Chrome/CDP UI check + screenshots | `CHROME_PATH`, `OKR_BIN`, `OKR_E2E_BIN`; `--out <dir>` (`./tmp/screenshots`), `--port <n>` (20193), `--mockPort <n>` (20192), `--cdpPort <n>` (9333) |
| `cargo xtask check-docs [--self-test] [--self-test-invert <case>]` | Documentation drift (env, routes, settings, defaults) | none |
| `cargo xtask check-env-example [--self-test] [--self-test-invert <case>]` | `.env.example` parity | none |
| `cargo xtask check-workflows` | Enforce immutable SHA pins for GitHub Actions | none |
| `cargo xtask check-commits [<base> <head> [<pr-title>]]` | Conventional Commits check | `--single <sha>`, `--self-test`, `--self-test-invert <case>`; `PR_TITLE`, `PR_BODY` |
| `cargo xtask strict-semver <version>` / `highest-stable-tag` | Release-tag validation / selection | none |

`cargo run -p okr-e2e` is self-contained once `okr` is built (`cargo xtask build` or
`cargo build -p okr-server`): it starts two deterministic mock upstreams (OpenAI + Anthropic surfaces,
streaming, tools, vision, reasoning, injectable 429/5xx/3xx/delays) plus an in-process recording upstream and
verifies routing, rotation, failover, timeouts, byte fidelity, logging (exactly one row per request), auth,
cookie flags, the brute-force guard, admin APIs and the built dashboard shell. It fails fast when a fixed port
is occupied or a child exits before `/health`. Every spawned server runs from its throw-away `DATA_DIR` with
all documented server env keys sanitized before the harness pins its own values, so a repository `.env` or an
exported variable cannot change the result.

`cargo xtask live-check` talks to a real provider; when the provider answers `429` the affected probe is
reported as **SKIP** instead of failing (decided from the upstream status, never from error text). Every call
carries a `LIVE_REQUEST_TIMEOUT_MS` deadline, so a hung provider fails instead of wedging the run.

`cargo xtask screenshots` seeds demo data, drives headless Chrome over CDP, asserts each dashboard page renders
its expected content and writes screenshots to `tmp/screenshots/`. It needs a Chrome/Chromium binary
(`CHROME_PATH`, defaulting to the macOS Chrome path) that is a real executable and answers `--version` as a
browser; without one the command prints `SKIP` and exits 0, so local CI-style runs use `--strict`, which fails
instead of skipping.

## Contributing

Development setup, coding standards and the enforced Conventional Commits convention are
documented in [CONTRIBUTING.md](CONTRIBUTING.md). `main` is protected: open a pull request and
wait for the required checks (`Commit messages`, `Lint & test`, `Build & e2e`) before merging.

```bash
cargo xtask verify                  # the full CI-mirroring gate
cargo xtask check-commits           # validate your branch's commits locally
cargo xtask check-docs              # env vars / routes / settings / .env.example vs the docs
cargo xtask check-docs --self-test  # prove the documentation checkers still fail on bad input
cargo xtask smoke                   # boot the built server (SKIPs without a binary)
cargo xtask check-commits origin/main HEAD "feat(gateway): example"
cargo xtask check-commits --single "$(git rev-parse HEAD)"
```

Agents and automated contributors should read [AGENTS.md](AGENTS.md) first.

## License

[MIT](LICENSE) © 2026 Phạm Văn Định

## Security notes

Report vulnerabilities privately — see [SECURITY.md](SECURITY.md); do not open a public issue.

- Change the dashboard password and rotate the signing secret after first login (*Settings → Security*).
- Gateway keys are stored as SHA-256 hashes; the plaintext is shown exactly once at creation. Set an optional
  expiry to retire long-lived keys automatically, and remember that a revoked key cannot be re-enabled or
  rotated — create a replacement. Use per-key CIDR and surface restrictions to scope a key further.
- Provider API keys are masked in provider views; configuration snapshots include them encrypted by default
  (`encrypt:false` is an explicit plaintext opt-out).
- Bind to `127.0.0.1` (or place behind a reverse proxy with TLS) when exposing the dashboard.
- Leave `TRUST_PROXY=false` unless you run behind a reverse proxy you control: the login brute-force guard
  and logged `client_ip` key on the socket address until it is enabled.
- Keep `PROVIDER_ALLOW_PRIVATE_HOSTS=false` unless providers legitimately live on loopback/private networks.
