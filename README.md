# OpenCode Router

[![CI](https://github.com/dinhdev666/opencode-router/actions/workflows/ci.yml/badge.svg)](https://github.com/dinhdev666/opencode-router/actions/workflows/ci.yml)
[![Publish image](https://github.com/dinhdev666/opencode-router/actions/workflows/publish.yml/badge.svg)](https://github.com/dinhdev666/opencode-router/actions/workflows/publish.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-black.svg)](LICENSE)

Multi-provider **LLM gateway** with a premium glassmorphism dashboard.
One endpoint for every client: OpenAI **Chat Completions**, OpenAI **Responses**, OpenAI **Embeddings**, and
Anthropic **Messages** — all four forwarded to a pool of interchangeable upstream providers with automatic
round-robin failover so a single rate-limited provider never stops your traffic.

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
  `/v1/images/generations` pass-throughs (+ `POST /v1/messages/count_tokens`, `POST /v1/responses/input_tokens`,
  `GET /v1/models`). Embeddings/moderation/image routes are buffered-only.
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
  weights; the whole-request deadline (`request_total_timeout_ms`) bounds failover time.
- **Gateway API keys are mandatory** (`okr-…`, accepted as `Authorization: Bearer` or `x-api-key`; other
  `Authorization` schemes are rejected). Rotate a key without changing its id or counters, or give it an
  optional **expiry** (`401 key_expired` afterwards); revoked keys cannot be re-enabled or rotated
  (`409 key_revoked`). Each key can carry a **per-minute request budget** (`429 rate_limit_exceeded` +
  `Retry-After`), **daily/monthly request and token quotas** (`429 quota_exceeded`) and a **model allowlist**
  (`403 model_not_allowed` before any provider is called). Rejected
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
  absolute/relative time toggle plus drill-down links from Overview.
- **Minimal logging by default**: request logs are metadata only (no request/response bodies), a
  `User-Agent` is truncated to 120 characters, a first-attempt success stores no extra attempt row, and
  history older than **3 days** is archived into compact rollups for long-window stats, then purged at boot
  and every local midnight. Log search uses SQLite FTS5 when the runtime provides it (otherwise a LIKE
  fallback); exports can stream NDJSON without truncation.
  Both windows stay configurable in Settings (`log_retention_days`, `audit_retention_days`,
  `rollup_retention_days`, optional `log_max_rows` cap).
- **Settings backup & restore**: export every setting, provider, model and gateway key (plus the dashboard
  password hash) to a JSON file — optionally encrypted with AES-256-GCM from the dashboard password — and
  import it back. Logs are never included, and both directions re-ask for the dashboard password.
  `pnpm backup` creates a verified online SQLite copy under `<DATA_DIR>/backups`.
- **Optional CORS** for browser clients (`GATEWAY_CORS_ORIGINS`, exact origins only) and **Prometheus
  metrics** (`GET /metrics`, token-gated by `METRICS_TOKEN`, never a logged request; native counters and a
  request-duration histogram alongside trailing-window gauges).
- **Operations**: `GET /ready` readiness/draining, provider generation smoke tests, HMAC-signed incident
  webhooks, upstream request correlation IDs, and provider concurrency/weight controls.
- **SQLite** storage via Node's built-in `node:sqlite` — no native build step.

## Requirements

- Node.js **≥ 22.13** (flag-free `node:sqlite`; the required `Lint & test` job runs the fast gate on the
  22.13 floor, the informational `Node 24 checks` job runs the same fast gate on Node 24, and the full
  `Build & e2e` gate runs on Node 22)
- pnpm 10+ (the repo pins `pnpm@10.18.0` through `packageManager`)

## Quick start

```bash
pnpm install
pnpm build            # compiles the server + builds the dashboard into web/dist
pnpm start            # http://127.0.0.1:20125

# development
pnpm dev              # API with watch mode (port 20125)
pnpm dev:web          # dashboard dev server (proxies /admin, /v1 and /health)
                      # the proxy target defaults to http://127.0.0.1:20125; override it with
                      # OKR_API_TARGET (e.g. OKR_API_TARGET=http://127.0.0.1:20126 pnpm dev:web)

# before opening a pull request
pnpm verify           # typecheck → unit tests → docs drift → env-template parity → checker self-tests → commit lint → build → dist smoke → e2e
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
| `LOG_LEVEL` | `info` | Pino log level |
| `BODY_LIMIT` | `134217728` | Max request body in bytes (base64 media) |
| `DASHBOARD_PASSWORD` | `123456` | Only used when the password hash is first created; trimmed, and empty/whitespace falls back to the shipped `123456` |
| `ROUTER_SECRET` | generated in `<DATA_DIR>/.secret` | HMAC secret for dashboard sessions; trimmed, and whitespace-only counts as unset. When set, rotation is refused with `409 secret_from_env` |
| `SESSION_TTL_MS` | `604800000` | Dashboard session lifetime (7 days) |
| `TRUST_PROXY` | `false` | Trust `X-Forwarded-*` for `request.ip` (login brute-force guard + `client_ip` logs). Accepts `true`/`false` (also `yes`/`no`/`on`/`off`) or a comma-separated list of proxy IPs/CIDRs; numeric hop counts and malformed entries abort the boot. Enable only behind a trusted proxy |
| `PROVIDER_ALLOW_PRIVATE_HOSTS` | `false` | Allow provider test/sync to reach loopback/link-local/private hosts (SSRF guard off) |
| `GATEWAY_CORS_ORIGINS` | unset | Comma-separated exact browser origins allowed to call `/v1/*` (CORS); unset = disabled. Never `*`; a malformed entry aborts the boot |
| `METRICS_TOKEN` | unset | Bearer token for the Prometheus `GET /metrics` endpoint; unset = the endpoint answers `404` |
| `WEB_DIST_DIR` | `<repo>/web/dist` | Directory served as the dashboard build |
| `PUBLIC_URL` | unset | Optional absolute public base URL of this deployment; trimmed, empty counts as unset, and a malformed or non-http(s) value aborts the boot. An `https://` value also forces `Secure` session cookies |
| `NODE_ENV` | `development` | Read by `src/server.ts`: `production` disables the pretty logger and keeps JSON logs (set by the runner, not by `config.ts`) |
| `OKR_API_TARGET` | `http://127.0.0.1:20125` | Development only: read by `web/vite.config.ts` as the dev/preview proxy target |

`OKR_API_TARGET` is a **development** knob, not a server variable: only `pnpm dev:web` (Vite's dev and preview
proxy) reads it, `src/**` never does, so it is deliberately absent from `.env.example` and from
`docs/SPEC.md`'s runtime env table. Set it when the API runs somewhere other than `http://127.0.0.1:20125`,
for example `OKR_API_TARGET=http://127.0.0.1:20126 pnpm dev:web`.

[.env.example](.env.example) is the same list as a copy-paste template. Copy it to `.env` in the
repository root — `pnpm dev` and `pnpm start` load that file automatically at boot (Node's built-in
`.env` loader, no dependency); variables already set in the environment always win over the file.
The template binds to `127.0.0.1` by default — set `HOST=0.0.0.0` only behind a reverse proxy with TLS
and after changing the dashboard password. Providers that live on the same machine or LAN
(`http://127.0.0.1:…`) additionally need `PROVIDER_ALLOW_PRIVATE_HOSTS=true` **before start**: the value
is read once at boot. `pnpm check:docs` fails when the template and the env vars read anywhere under
`src/**` disagree, or when a documented default contradicts the code.

Runtime settings (rotation strategy, retry budget, provider cooldown, request timeout, SSE idle timeout,
automatic model sync — **off by default**, every three hours once enabled — log retention, audit retention, …)
live in **Dashboard → Settings**.

## Docker

The image is a multi-stage build: the builder installs the full workspace and produces `dist/` + `web/dist/`,
the runtime layer keeps only production dependencies and runs as the unprivileged `node` user (**uid/gid
1000**). Server compilation uses the same `tsconfig.build.json` as local builds, so `dist/` contains only the
`src/**` server output (no tests or scripts). The base image `node:22-bookworm-slim` follows the Node 22 line
and is pinned by digest; the `engines.node >=22.13.0` floor remains the documented requirement.
No build tools, dev dependencies or `.env` file end up in the final image.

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
`docker compose down` keeps the volume, `docker compose down -v` deletes it.

### Release images (Docker Hub)

A version tag publishes the image built from that commit — no manual `docker build`/`docker push`:

```bash
git tag v1.0.0 && git push origin v1.0.0
# → <namespace>/opencode-router:1.0.0  (+ :latest when this is the newest stable release on main)
```

`.github/workflows/publish.yml` first runs the full `pnpm verify` gate on the tagged commit itself (the
`Verify tagged commit` job), then pushes `<namespace>/opencode-router:1.0.0`, builds `linux/amd64` and
`linux/arm64`, and **pulls the published tag back** to smoke-test it (`/health` → `"status":"ok"`,
`/dashboard` → `302 /login`). Only after that smoke test passes does it move
`<namespace>/opencode-router:latest` onto the same digest (`docker buildx imagetools`, no second build), so
the default pull tag never points at an unverified image. So a release is only green when the artifact on
Docker Hub actually boots.

- **One-time setup.** Add the repository secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` (a Docker Hub
  access token with **Read & Write** scope; never your account password) under *Settings → Secrets and
  variables → Actions*. The optional repository **variable** `DOCKERHUB_NAMESPACE` publishes into an
  organisation; without it the namespace is `DOCKERHUB_USERNAME` itself.
- **`latest` follows the newest stable release.** It only moves for a stable tag (`v1.0.0`, not
  `v1.0.0-rc.1`) that is the highest stable tag merged into `main`, compared numerically by
  `scripts/checks/highest-stable-tag.mjs` (`v1.10.0` > `v1.9.0`);
  tags kept on unmerged branches and `allow_unmerged` publishes never touch it. Re-running an older tag
  republishes that version alone, the build always comes from the tagged commit (checked out as
  `refs/tags/<tag>`) and the smoke job compares the image's `org.opencontainers.image.revision` label with
  the tag's commit. The `latest` job is serialized in its own `publish-latest-*` concurrency group and
  re-fetches tags and `origin/main`, then recomputes the highest stable tag immediately before retagging: a
  slow older release that is no longer the highest skips the move, so `latest` cannot move backwards. Deleting
  a published tag upstream does not by itself retag `latest`; it only changes what a later run computes.
- **Guards.** A tag that is not `v<major>.<minor>.<patch>[-prerelease]`, or that does not point to a commit
  already on `main`, fails the run instead of publishing; the `Verify tagged commit` job additionally proves
  that exact tag commit passes the full `pnpm verify` gate before `Build & push` can start. The tag version
  must also equal `package.json` `version`, because the app reads its runtime version from that manifest.
  Both architectures (`linux/amd64`, `linux/arm64`) are always built — there is no per-run override, so
  re-publishing an existing tag can never quietly drop an architecture.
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
- **Build context.** `.dockerignore` keeps dependencies, build output, `data/`, `tmp/`, `.git` and every
  `.env*` file (except the `.env.example` template) out of the context, so the build is fast and no host
  secret is ever copied into a layer.
- **Health check.** `GET /health` must answer `200` with `"status":"ok"`; the image `HEALTHCHECK` probes it
  every 30 s with Node's built-in `fetch` (no `curl` in the slim image), and compose reuses the same rule.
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
src/
  index.ts          bootstrap (config → db → server → scheduler)
  server.ts         Fastify app, static dashboard, SPA fallback, error mapping
  config.ts         env configuration
  types.ts          shared domain types
  core/             context, event bus, first-run seeding
  db/               sqlite schema, migrations, repositories
  util/             crypto, errors, upstream fetch, SSE, model normalization
  gateway/          API-key auth, rotation, pass-through proxy (payload rewrite, model affinity), /v1/models
  admin/            dashboard API (auth, providers, models, keys, logs, settings), scheduler
web/                React 19 + Tailwind 4 dashboard (Vite)
tests/              vitest unit tests, grouped by area (admin, gateway, web, db, util, core, repo)
  support/          shared mock-upstream and app-boot harnesses
  helpers.ts        shared test config/db fixtures
scripts/            e2e, live check, mock upstream, screenshots, dist smoke, verify gate
scripts/lib/        shared harness/checker helpers (HTTP deadline, process lifecycle, self-test guardrails)
scripts/checks/     doc-drift, .env.example parity and commit-message enforcement
```

## Verification

```bash
pnpm verify                 # one local gate mirroring CI (typecheck → test → check:docs → check:env-example → self-tests → lint:commits → build → smoke → test:e2e)
pnpm verify --fast          # same gate without build + test:e2e (pre-commit loop; `smoke` prints SKIP without dist/ and verify skips it when dist/ is older than src/ or the build configs)
pnpm typecheck              # server + dashboard + tests/scripts type checks
pnpm test                   # vitest unit suite (crypto, repos, stats, SSE, normalization, tooling)
pnpm check:docs             # doc drift: env vars, routes, settings, .env.example and documented defaults
pnpm check:env-example      # .env.example ↔ every env var read under src/** parity + documented-default comparison
pnpm check:workflows        # GitHub Actions must stay pinned to full commit SHAs
pnpm backup                 # consistent online SQLite backup into <DATA_DIR>/backups
pnpm test:e2e               # pretest builds web/dist, then boots a real server + mock providers for the full acceptance suite
pnpm test:live              # smoke-tests a real provider (skips when it answers 429)
pnpm build                  # cleans dist/, emits server-only src/** via tsconfig.build.json, then builds web/dist/
pnpm smoke                  # boots dist/src/index.js: /health 200, /dashboard 302 → /login, clean SIGTERM
pnpm self-test:docs         # negative self-tests for the docs/env checkers
pnpm self-test:commits      # negative self-tests for the commit-message linter
pnpm exec tsx scripts/screenshots.ts --strict   # headless Chrome UI check + PNG screenshots
```

`pnpm verify` stops at the first failing stage, prints a per-stage timing line and exits non-zero. Each stage is
spawned as its own process-group leader and `SIGINT`/`SIGTERM` is forwarded to the whole group (escalating to
`SIGKILL` after a five-second grace period). The escalation stays armed after the group leader exits until the
whole process group is gone, so Ctrl-C cannot leave an e2e server or a mock upstream on the fixed ports. The
`lint:commits` stage prints an explicit SKIP when the checkout has no `origin/main` ref. In `--fast`, the
`smoke` stage still runs for a fresh `dist/`, but is skipped with a logged reason when `dist/src/index.js` is
older than any server source or build config.

CI calls the same gate instead of repeating the command list in YAML: the required `Lint & test` job runs
`pnpm verify --fast` on the documented Node 22.13 floor, an extra `Node 24 checks` job runs the same gate on
Node 24, the `Build & e2e` job runs the full `pnpm verify`, and a `windows-latest` leg
(`Windows checks`) runs the same fast gate plus `pnpm build` and `pnpm smoke` to catch the pnpm-shim and
line-ending failures a Linux-only CI cannot see. The pinned `vitest@3.2.7` build carries a small pnpm patch
(`patches/vitest@3.2.7.patch`) that raises birpc's 60 s worker→host RPC timeout to 300 s: on a loaded
Windows runner the 60 s ACK timeout made an all-green run exit 1 (`[vitest-worker]: Timeout calling
"onTaskUpdate"`, vitest-dev/vitest#11082). That Windows leg additionally allows one bounded unit-test
retry (`vitest.config.ts`, Windows CI only) as belt-and-braces; the suite size and every assertion are
unchanged, so a real failure still fails. The `dist/` smoke test is
`scripts/smoke-dist.ts` (`pnpm smoke`), shared by the local gate and CI.

The enforcement scripts ship negative self-tests: `--self-test` builds throw-away fixture trees/commits and
requires every known bad input (undocumented env var/route/setting, missing route, bad `.env.example` entry,
contradicting documented default, bad commit type, uppercase description, trailing period, missing
`BREAKING CHANGE:` footer, breaking PR title without a body footer, empty range, unknown `--single` sha,
tooling-prefixed PR title) to be rejected. CI
runs them, so a silently disabled check cannot pass. `--self-test-invert <case>` flips one case on purpose and
must exit non-zero — that proves the self-test can fail; a misspelled case name fails and lists the valid names.
Every self-test additionally enforces a fixture floor (docs 20, env 7, commits 13 cases) and that each expected
case registered and ran, so an emptied or truncated fixture list fails instead of passing vacuously.

### Scripts reference

| Command | Purpose | Env knobs / flags |
| --- | --- | --- |
| `pnpm dev` / `pnpm start` | Run the server from source / from `dist/` | `HOST`, `PORT`, `DATA_DIR`, `LOG_LEVEL`, `WEB_DIST_DIR` |
| `pnpm smoke` | Boot `dist/src/index.js` and assert health, the `/dashboard` gate and a clean `SIGTERM` | SKIPs (exit 0) when `dist/` is absent; `pnpm verify --fast` skips it when `dist/` is stale |
| `pnpm mock` | Standalone mock upstream | `MOCK_PORT` (20196), `MOCK_NAME` (`mock`), `MOCK_KEY` (`sk-dummy-123`) |
| `pnpm backup` | Verified online SQLite backup; keeps newest 14 files | Normal `DATA_DIR`/config loading |
| `pnpm test:e2e` | Full acceptance run | `E2E_PORT` (20197), `E2E_MOCK_A_PORT` (20196), `E2E_MOCK_B_PORT` (20195), `E2E_ALT_PORT` (free port), `E2E_REQUEST_TIMEOUT_MS` (30000) |
| `pnpm test:live` | Smoke test a real provider | `LIVE_PORT` (20194), `LIVE_UPSTREAM`/`E2E_UPSTREAM`, `LIVE_KEY`/`E2E_UPSTREAM_KEY`, `LIVE_MODEL`, `LIVE_VISION_MODEL`, `LIVE_REQUEST_TIMEOUT_MS` (60000) |
| `pnpm exec tsx scripts/screenshots.ts` | Chrome/CDP UI check + screenshots | `CHROME_PATH`; `--out <dir>` (`./tmp/screenshots`), `--port <n>` (20193), `--mockPort <n>` (20192), `--cdpPort <n>` (9333), `--strict` |
| `pnpm check:docs` / `pnpm check:env-example` | Documentation and env-template drift | `--self-test`, `--self-test-invert <case>` |
| `pnpm check:workflows` | Enforce immutable SHA pins for GitHub Actions | none |
| `pnpm lint:commits` | Conventional Commits check | `<base-sha> <head-sha> "<pr title>"`, `--single <sha>`, `--self-test`, `--self-test-invert <case>` |

`pnpm test:e2e` is self-contained: `pretest:e2e` builds `web/dist` first, then the harness starts two
deterministic mock upstreams (OpenAI + Anthropic surfaces,
streaming, tools, vision, reasoning, injectable 429/5xx/3xx/delays) and verifies routing, rotation, failover,
timeouts, byte fidelity, logging (exactly one row per request), auth, cookie flags, the brute-force guard,
admin APIs and the built dashboard shell. It fails fast when a fixed port is occupied or a child exits before
`/health`. Every spawned server runs from its throw-away `DATA_DIR` with all documented server env keys
sanitized before the harness pins its own values, so a repository `.env` or an exported variable cannot change
the result. Its SSE lifecycle checks wait for the endpoint's deterministic initial frame instead of sleeping.

`pnpm test:live` talks to a real provider; when the provider answers `429` the affected probe is reported as
**SKIP** instead of failing (decided from the upstream status, never from error text). Every call carries a
`LIVE_REQUEST_TIMEOUT_MS` deadline, so a hung provider fails instead of wedging the run.

`scripts/screenshots.ts` seeds demo data, drives headless Chrome over CDP, asserts each dashboard page
renders its expected content and writes screenshots to `tmp/screenshots/`. It needs a Chrome/Chromium binary
(`CHROME_PATH`, defaulting to the macOS Chrome path) that is a real executable and answers `--version` as a
browser; without one the script prints `SKIP` and exits 0, so local CI-style runs use `--strict`, which fails
instead of skipping. The optional `Browser UI smoke` CI job runs it only on manual `workflow_dispatch`; it is
not part of the required PR gate.

## Contributing

Development setup, coding standards and the enforced Conventional Commits convention are
documented in [CONTRIBUTING.md](CONTRIBUTING.md). `main` is protected: open a pull request and
wait for the required checks (`Commit messages`, `Lint & test`, `Build & e2e`) before merging; the
`Node 24 checks` job is informational.

```bash
pnpm verify                           # the full CI-mirroring gate
pnpm lint:commits                     # validate your branch's commits locally
pnpm check:docs                       # env vars / routes / settings / .env.example vs the docs
pnpm self-test:docs                   # prove the documentation checkers still fail on bad input
pnpm smoke                            # boot the built server (SKIPs without dist/)
node scripts/checks/check-commit-messages.mjs origin/main HEAD "feat(gateway): example"
node scripts/checks/check-commit-messages.mjs --single "$(git rev-parse HEAD)"
```

Agents and automated contributors should read [AGENTS.md](AGENTS.md) first.

## License

[MIT](LICENSE) © 2026 Phạm Văn Định

## Security notes

Report vulnerabilities privately — see [SECURITY.md](SECURITY.md); do not open a public issue.

- Change the dashboard password and rotate the signing secret after first login (*Settings → Security*).
- Gateway keys are stored as SHA-256 hashes; the plaintext is shown exactly once at creation. Set an optional
  expiry to retire long-lived keys automatically, and remember that a revoked key cannot be re-enabled or
  rotated — create a replacement.
- Provider API keys are never returned through the dashboard API (masked only).
- Bind to `127.0.0.1` (or place behind a reverse proxy with TLS) when exposing the dashboard.
- Leave `TRUST_PROXY=false` unless you run behind a reverse proxy you control: the login brute-force guard
  and logged `client_ip` key on the socket address until it is enabled.
- Keep `PROVIDER_ALLOW_PRIVATE_HOSTS=false` unless providers legitimately live on loopback/private networks.
