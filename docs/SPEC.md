# OpenCode Router — Build Spec (frozen contract)

Multi-provider LLM gateway. Node.js + Fastify + TypeScript + pnpm. Default port **20125**.
Serves OpenAI-compatible (`/v1/chat/completions`, `/v1/responses`), Anthropic-compatible (`/v1/messages`)
and a premium glassmorphism dashboard with mandatory login (default password `123456`).

## 0. Ownership (do not write outside your scope)

| Scope | Owner | Paths |
| --- | --- | --- |
| Core (frozen, already written) | lead | `src/config.ts`, `src/types.ts`, `src/db/**`, `src/util/**`, `src/core/**`, `src/server.ts`, `src/index.ts`, `package.json`, `tsconfig.json`, `pnpm-workspace.yaml` |
| Gateway | gateway-dev | `src/gateway/**` |
| Admin API | admin-dev | `src/admin/**` |
| Dashboard | web-dev | `web/**` |
| Tests / e2e | lead + verifier | `tests/**`, `scripts/**` |

Everyone may **read** anything. Do not modify files outside your scope. If core needs a change,
message `lead` instead of editing.

## 1. Core contract you build on

```ts
// src/core/context.ts
interface AppContext {
  config: AppConfig;      // host, port, dataDir, dbPath, logLevel, bodyLimit, sessionTtlMs, webDistDir,
                          // publicUrl, trustProxy, providerAllowPrivateHosts, defaultDashboardPassword, secret
  db: { db: DatabaseSync; secret: string };
  repo: Repo;             // src/db/repos.ts
  events: EventBus;       // src/core/events.ts
  logger: FastifyBaseLogger;
  startedAt: number;
}
incActiveRequests(); decActiveRequests(); getActiveRequests();
```

`Repo` methods (all already implemented): `getSetting/setSetting/getBool/getInt/allSettings`,
`listProviders/getProvider/createProvider/updateProvider/deleteProvider/recordProviderSuccess/recordProviderFailure`,
`listModels/getModel/upsertModel/updateModel/deleteModel/deleteAllModels/enabledModelIds`,
`listApiKeys/hasActiveApiKey/createApiKey/getApiKey/findApiKeyByPlaintext/updateApiKey/deleteApiKey/touchApiKey`,
`insertLog/insertAttempt/listAttempts/listLogs/deleteLogsBefore/clearLogs/statsOverview`,
`createSession/getSession/touchSession/deleteSession/deleteAllSessions/purgeExpiredSessions/listSessions`,
`audit/listAudit/tableCounts`.

Settings keys with defaults: `dashboard_password_hash`, `rotation_strategy` (`round-robin`),
`max_retries` (`3`), `provider_cooldown_ms` (`60000`), `request_timeout_ms` (`600000`),
`auto_sync_models` (`true`), `model_sync_interval_ms` (`300000`), `log_retention_days` (`30`),
`model_allow_unknown` (`false`), `upstream_user_agent` (`opencode-router/1.0`).

Helpers: `src/util/crypto.ts` (`hashPassword`, `verifyPassword`, `hmacSign`, `generateApiKey`, `uuid`, `randomHex`, `sha256Hex`, `safeEqual`),
`src/util/errors.ts` (`ApiError`, `errorTypeForStatus`, `isRetryableStatus`, `upstreamErrorFrom`),
`src/util/upstream.ts` (`upstreamFetch`, `joinUrl`, `readJsonBody`),
`src/util/sse.ts` (`SseParser`, `formatSseFrame`, `formatSseJson`),
`src/util/models.ts` (`normalizeProviderModel`, `extractModels`, `resolveEffort`, `EFFORT_LEVELS`).

`src/index.ts` calls `registerGatewayRoutes(app, ctx)`, `registerAdminRoutes(app, ctx)` and
`startScheduler(ctx)` — these MUST be exported exactly as named:

- `src/gateway/index.ts` → `export async function registerGatewayRoutes(app: FastifyInstance, ctx: AppContext): Promise<void>`
- `src/admin/index.ts` → `export async function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): Promise<void>`
- `src/admin/scheduler.ts` → `export function startScheduler(ctx: AppContext): () => void`

## 2. Gateway (`src/gateway/**`)

### Auth (mandatory)
Gateway API key required for every `/v1/*` request except `GET /v1/models`? **No** — every `/v1/*`
request requires a key. Accepted headers: `Authorization: Bearer <key>` or `x-api-key: <key>`.

Authentication runs in a gateway `onRequest` hook **before** the body is parsed: unauthenticated requests
are rejected without reading or buffering the body and still produce exactly one `request_logs` row plus a
paired `request:start`/`request:end` event pair.
`request.ip` is the socket address unless `TRUST_PROXY` is configured, so the admin login brute-force guard
and `client_ip` logs cannot be spoofed with `X-Forwarded-For` by default.

- No active API key exists at all → `401` `invalid_api_key`-shaped error, code `no_api_key_configured`,
  message `No gateway API key configured. Create one in the dashboard (API Keys tab).`
- Key present but unknown/disabled/revoked → `401`, code `invalid_api_key`.
- Missing header → `401`, code `missing_api_key`.
On success call `ctx.repo.touchApiKey(key.id)`.

### Provider availability
No enabled provider, or zero enabled models → `503` `api_error` code `no_provider_configured`
(resp. `no_models_configured`), message explaining what to configure in the dashboard.

### Routes
| Route | Notes |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI Chat Completions, stream + non-stream, tools, vision, `reasoning_effort` |
| `POST /v1/responses` | OpenAI Responses API, stream + non-stream |
| `POST /v1/messages` | Anthropic Messages, stream + non-stream |
| `POST /v1/messages/count_tokens` | pass-through |
| `GET /v1/models` | OpenAI list built from enabled DB models (see §2.4) |
| `GET /v1/models/:id` | single model or `404 model_not_found` |

### 2.1 Request pipeline (all three surfaces)
1. `onRequest` hook: authenticate the key (§ Auth) and emit `request:start`; a rejection here writes one
   `request_logs` row and never reads the body.
2. Parse JSON body (invalid JSON → `400 invalid_request_error`).
3. `model` required → else `400` code `model_required`.
4. Model must exist and be enabled in DB unless `model_allow_unknown=true` → else `404` `model_not_found`
   with message listing how to add it.
5. Normalize reasoning effort (§2.3) and, for chat streaming, ensure usage is reported; keep the raw client
   body so it can be forwarded unchanged.
6. Select provider order (§2.2) and attempt the upstream call as a **pass-through to the same surface**:
   `POST {provider.baseUrl}/chat/completions` / `/responses` / `/messages` / `/messages/count_tokens`
   with the provider's API key in both `Authorization: Bearer` and `x-api-key`, plus `anthropic-version: 2023-06-01`.
   The body is forwarded byte-for-byte whenever step 5 changed nothing, else as the normalized JSON. Client
   headers pass through an allowlist (`anthropic-beta`, `openai-beta`, `x-stainless-*`, `accept`, trace
   headers); auth/host/content-length/connection always come from the router.
7. Never follow upstream redirects (`redirect: 'manual'`): any `3xx` is a fatal upstream error
   (`502 upstream_redirect`, single attempt, provider cooled down, the provider key is never replayed).
8. Retry with the next provider when the attempt fails with a retryable status (`isRetryableStatus`: `408`,
   `409`, `425`, `429`, `5xx`, `529`) or a network/timeout `ApiError`, up to `max_retries` attempts total.
9. Log the request (§2.6) exactly once per client request — `GET /v1/models*` included — and log every
   attempt via `insertAttempt`.

Strip provider-internal top-level `x_opencode` keys from JSON responses (non-stream body, and each
SSE `data:` JSON payload when it parses). Everything else must be forwarded byte-for-byte, including
tool calls, images/files/audio/video content parts and Anthropic `thinking` blocks.

Response headers: `x-opencode-router-request-id` on every `/v1/*` response; on proxied responses also
`x-opencode-router-provider: <id>` and `x-opencode-router-attempts: <n>`. Errors raised before an attempt
(auth, routing, validation) carry the request id only.

### 2.2 Rotation (round-robin + failover)
- `rotation_strategy` selects the order: `round-robin` (default, in-memory cursor advanced per request),
  `priority` (stable `priority` asc then `created_at` asc, cursor unused) or `random` (shuffled candidates).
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
- On success: `recordProviderSuccess(id, latencyMs)`.
- On retryable failure (incl. `409`): `recordProviderFailure(id, status, message, cooldownMs)` + `events.emitProvider`.
- On non-retryable failure (400/401/403/404/422): stop immediately and return the upstream error
  (mapped through `upstreamErrorFrom`) — do not burn other providers on a client error.
- All attempts exhausted → response status of the last attempt (or `502` for network errors),
  code `all_providers_failed`; if every failure was 429 use `429` + code `all_providers_rate_limited`.
- Increment/decrement `incActiveRequests()/decActiveRequests()` around the whole request.

### 2.3 Reasoning effort normalization
- chat: `body.reasoning_effort`
- responses: `body.reasoning.effort`
- messages: `body.thinking` (`{type:'enabled',budget_tokens}`) — pass through untouched; for logging map
  budget → nearest effort (`budget <= 1024` low, `<= 4096` medium, `<= 16384` high, else max).
- If the resolved model has `reasoning.supported === false`: remove the reasoning hint from the
  upstream body (`reasoning_effort`, `reasoning`, `thinking`) — providers reject unknown reasoning on
  non-reasoning models.
- If supported: replace the requested value with `resolveEffort(requested, model.reasoning.efforts)`;
  when the client sent none and the model has a `defaultEffort`, keep it unset (provider default) —
  do not invent an effort unless the client asked for one.
- Expose reasoning metadata in `GET /v1/models`.

### 2.4 `GET /v1/models`
```json
{"object":"list","data":[{"id":"opencode/flint-40b-free","object":"model","created":1760659200,
  "owned_by":"opencode-router","name":"Flint 40B Free","context_length":262144,"max_output_tokens":65536,
  "capabilities":{"tools":true,"input":["text","image"],"output":["text"],"temperature":true},
  "reasoning":{"supported":true,"efforts":["low","medium","high","xhigh","max"],"default_effort":"medium"},
  "status":"active","enabled":true}]}
```
Disabled models are omitted; empty DB → `{"object":"list","data":[]}`.

### 2.5 Streaming
Forward SSE frames as they arrive (flush per frame, `Content-Type: text/event-stream`,
`Cache-Control: no-cache`, `Connection: keep-alive`, `X-Accel-Buffering: no`). Forward the original bytes:
a frame is decoded only to detect `x_opencode` / parse usage and re-encoded only when it is actually
rewritten, so invalid UTF-8 and a leading BOM reach the client unchanged. `request_timeout_ms` is a real
total deadline that covers the streamed body, plus an idle timeout between reads so a stalled upstream
cannot hang the request.
While forwarding, feed bytes through `SseParser` to extract usage:
- chat: last chunk `usage` (also add `stream_options.include_usage = true` when the client did not set it)
- responses: `response.completed` → `response.usage`
- messages: `message_delta` → `usage` (`input_tokens`/`output_tokens`, `cache_read_input_tokens`)
Record `ttfb_ms` (time to first byte) on the log row. Handle client aborts without crashing
(destroy the upstream body, log with `ok=false`, code `client_aborted`, status `499`). An idle gap or the
total deadline aborts the upstream: `504` + code `upstream_timeout` while the response is still unsent, or
a `504` status on the already-flushed stream. Retryable failures honour an upstream `retry-after` header
(delta seconds or HTTP-date): the cooldown becomes `max(provider_cooldown_ms, retryAfter)`.

### 2.6 Logging
One `request_logs` row per client request — `GET /v1/models` and `GET /v1/models/:id` included, logged with
the OpenAI (`chat`) surface — with:
`id` (uuid), `ts`, `key_id`, `key_name`,
`provider_id`/`provider_name` (winning provider), `model`, `surface`, `stream`, `status`, `ok`,
`error_code`, `error_message`, `latency_ms`, `ttfb_ms`, token fields, `attempts`, `client_ip`, `user_agent`.
Emit `ctx.events.emitRequestStart(...)` right after auth and `ctx.events.emitRequestEnd({log})` at the end.

## 3. Admin API (`src/admin/**`, prefix `/admin/api`)

### Auth
- Session cookie `okr_session` = `"<sid>.<expiresAt>.<hmac>"` where
  `hmac = hmacSign(ctx.db.secret, "<sid>.<expiresAt>")`; store the session row (`ctx.repo.createSession`),
  verify the signature, the in-cookie `expiresAt` (an already-expired cookie is rejected before any DB
  lookup) and the DB row + expiry.
  Cookie flags: `httpOnly`, `sameSite: 'lax'`, `path: '/'`, `maxAge` = `sessionTtlMs/1000`,
  `secure` when the request is https (`request.protocol`, a trusted `x-forwarded-proto`, or
  `PUBLIC_URL` starting with `https://`).
- Public endpoints: `POST /admin/api/login`, `POST /admin/api/logout`, `GET /admin/api/session`.
  `/login` and `/settings/password` accept at most 4096 bytes (`413` above it) and reject passwords longer
  than 200 characters with `400`.
- Every other `/admin/api/*` route requires a valid session → else `401 {error:{message,code:'unauthorized'}}`.
- `POST /admin/api/login {password}`: verify with `verifyDashboardPassword` (src/core/seed.ts);
  brute-force guard: max 10 failed attempts per IP per 5 minutes → `429`; on success create session,
  `repo.audit('dashboard','auth.login',...)`, return `{ok:true, expiresAt}`.
- `POST /admin/api/logout` clears the cookie + deletes the session row.
- `GET /admin/api/session` → `{authenticated, expiresAt?, version:'1.0.0', uptimeMs, startedAt}` (never 401).

### Endpoints (all JSON; errors use `{error:{message,code}}`)
**Bootstrap / stats**
- `GET /admin/api/bootstrap` → `{version, uptimeMs, startedAt, gatewayReady, hasProviders, hasApiKeys, hasModels, providerCount, modelCount, keyCount, syncedAt, syncProviderId, activeRequests, settings}`.
- `GET /admin/api/stats?window=1h|6h|24h|7d|30d` → `Repo.statsOverview(...)` output (including exact
  `requestsLast60s`/`errorsLast60s` counts and `activeRequests`) plus
  `{health:{status,activeRequests,providers:[{id,name,status,enabled,cooldownUntil,lastLatencyMs,successCount,failureCount,lastError,lastCheckedAt}], modelsEnabled, keysActive}, window}`.
- `GET /admin/api/events` (SSE) → emits `request:start`, `request:end`, `provider:update`, plus a
  `stats` heartbeat every 5s with `{activeRequests, requestsLast60s, errorsLast60s}`. Writes apply
  per-client backpressure (bounded queue + `drain` resume; the stream is ended after repeated stalls).
  `GET /admin/api/stats` is served from a short (~2s) TTL cache.
- `GET /admin/api/activity?limit=20` → merged recent log rows + provider state changes.

**Providers**
- `GET /admin/api/providers` → `{providers:[{id,name,baseUrl,apiKeyMasked,hasApiKey,enabled,priority,status,cooldownUntil,lastError,lastCheckedAt,lastLatencyMs,successCount,failureCount,createdAt,updatedAt}]}` (never return the raw key).
- `POST /admin/api/providers {id?, name, baseUrl, apiKey, enabled?, priority?}` → `{provider}` (validate: name and baseUrl required, baseUrl must start with http:// or https://, apiKey required).
- `PATCH /admin/api/providers/:id {name?, baseUrl?, apiKey?, enabled?, priority?}` → `{provider}`.
- `DELETE /admin/api/providers/:id` → `{ok:true}`.
- `POST /admin/api/providers/:id/test` → `{ok, status, latencyMs, models:number, error:null|string}` (GET `{baseUrl}/models`).
  A failed test updates the provider's status/failure counters/`lastError` and emits `provider:update`,
  exactly like a gateway failure.
- `POST /admin/api/providers/test {baseUrl, apiKey?, id?}` → same shape, before saving. When `apiKey` is
  omitted and `id` names a stored provider, the draft `baseUrl` is tested with that provider's stored key
  (`404` for an unknown `id`, `400` when neither is given).
- `POST /admin/api/providers/:id/sync-models` → `{added, updated, removed, total, providerId, syncedAt}`.
  Test and sync resolve the URL and refuse loopback/link-local/private hosts unless
  `PROVIDER_ALLOW_PRIVATE_HOSTS=true` (SSRF guard).

**Models**
- `GET /admin/api/models` → `{models:[ModelRow...], syncedAt, syncProviderId, providers:[{id,name}]}`.
- `POST /admin/api/models {id, name?, contextLength?, maxOutputTokens?, capabilities?, reasoning?, enabled?}` → `{model}` (source `manual`; `409` when the id exists).
- `PATCH /admin/api/models/:id {...}` → `{model}`.
- `DELETE /admin/api/models/:id` → `{ok:true}`.
- `POST /admin/api/models/bulk {action:'enable'|'disable'|'delete', ids:[...]}` → `{updated}`.
- `POST /admin/api/models/sync {providerId?}` → same shape as provider sync; uses the given provider or
  the first enabled one; `400` when no provider exists.
  Sync semantics: upsert every model reported upstream with `source='sync'`, `providerId`, and delete
  rows with `source='sync'` from that provider that no longer exist upstream. Manual rows are never deleted.
  A `source='sync'` row already owned by a *different* provider is neither re-attributed nor deleted by this
  provider's sync (only its owner's sync garbage-collects it). Record `models_synced_at` +
  `models_sync_provider_id` in settings.

**API keys**
- `GET /admin/api/keys` → `{keys:[{id,name,prefix,suffix,enabled,requestCount,lastUsedAt,createdAt,revokedAt}]}`.
- `POST /admin/api/keys {name}` → `{key, plaintext}` — plaintext returned **once**.
- `PATCH /admin/api/keys/:id {name?, enabled?}` → `{key}`.
- `POST /admin/api/keys/:id/revoke` → `{key}` (sets `revokedAt`, disables).
- `POST /admin/api/keys/:id/rotate` → `{key, plaintext}` — replaces the stored hash with a new plaintext
  (returned exactly once) while keeping the id, name and request counters; `404 key_not_found` for unknown ids.
- `DELETE /admin/api/keys/:id` → `{ok:true}`; `404 key_not_found` for unknown ids.

**Logs**
- `GET /admin/api/logs?limit&offset&surface&model&providerId&keyId&ok&stream&search&since&until` →
  `{logs:[...], total, limit, offset}`.
- `GET /admin/api/logs/:id` → `{log, attempts:[...]}` (`404` when missing).
- `DELETE /admin/api/logs` → `{ok:true, removed}`; `POST /admin/api/logs/prune {days}` → `{removed}`.
- `GET /admin/api/logs/export?format=json|csv` → file download of the current filter. Exports are capped at
  500 rows; when the cap truncates the result the response carries `X-Export-Truncated`. CSV cells starting
  with a formula trigger (`=`, `+`, `-`, `@`, tab, CR) are prefixed with `'` before quoting.

**Settings**
- `GET /admin/api/settings` → `{settings, sessions:[{id,createdAt,expiresAt,lastSeenAt,clientIp,userAgent,current}], dbPath, dataDir, version, uptimeMs, counts}`.
- `PATCH /admin/api/settings {..known keys..}` → `{settings}` (validate ints/ranges; ignore unknown keys —
  inherited object properties such as `constructor` are ignored too; `log_store_bodies` no longer exists and
  is reported as `ignored`).
- `POST /admin/api/settings/password {currentPassword, newPassword}` → `{ok:true}` (`400` wrong current,
  `400` when shorter than 4 chars); invalidates all other sessions.
- `DELETE /admin/api/settings/sessions` → `{ok:true, revoked}` (revokes **every** other session, not just the
  50 newest; keeps the current session).
- `DELETE /admin/api/settings/sessions/:id` → `{ok:true, revoked:1}` for one session by id;
  `400 cannot_revoke_current` for the caller's own session and `404 session_not_found` otherwise.
- `POST /admin/api/settings/rotate-secret` → `{ok:true, secret}` — refuse with `409 secret_from_env` when
  `ROUTER_SECRET` is set, because the environment value would win on the next restart. Otherwise generate a
  new secret, persist it to `<dataDir>/.secret` **before** swapping the in-memory `ctx.db.secret`, then
  invalidate all dashboard sessions and return the new secret so the operator can store it (response carries
  `cache-control: no-store`). Gateway key hashes are sha256 of the plaintext, so existing keys keep working.
- `GET /admin/api/audit?limit=100` → `{items:[...]}`.
Audit every mutating admin action with `repo.audit('dashboard', action, target, detail)`.

### Scheduler (`src/admin/scheduler.ts`)
`startScheduler(ctx)` returns a stop function. It:
- every `model_sync_interval_ms` (min 30s) syncs models when `auto_sync_models=true` and an enabled provider exists;
- probes providers whose cooldown is active and clears the cooldown when the probe succeeds;
- purges expired sessions every 10 minutes;
- never throws out of the interval callback (log warnings instead);
- does not start timers that keep the process alive (`unref()`).

## 4. Dashboard (`web/**`)

Vite + React 19 + TypeScript + Tailwind CSS v4 (`@tailwindcss/vite`), `lucide-react` icons,
`@fontsource-variable/inter` font, `react-router-dom` for routes. Build output MUST be `web/dist`
(so use `build.outDir = 'dist'`, `root = web`, `base = '/'`). Dev server proxies `/admin` and `/v1`
to `http://127.0.0.1:20125`.

Files to create: `web/index.html`, `web/vite.config.ts`, `web/tsconfig.json`, `web/src/main.tsx`,
`web/src/App.tsx`, `web/src/styles.css`, `web/src/lib/api.ts`, `web/src/lib/format.ts`,
`web/src/lib/theme.ts`, `web/src/components/**`, `web/src/pages/**`.

Routes: `/` → always `302` to `/dashboard`, which redirects to `/login` when there is no valid session;
`/login`; `/dashboard/overview`, `/dashboard/keys`, `/dashboard/providers`, `/dashboard/models`,
`/dashboard/logs`, `/dashboard/settings`.

### Visual language (must look premium, not generic)
- Palette: pure black/white/neutral only. Accent = white (dark mode) / black (light mode) with subtle
  neutral glow; status colors limited to emerald (ok), amber (warn), rose (error).
- Glassmorphism: frosted panels `backdrop-blur-xl`, translucent surfaces, 1px hairline borders
  (`border-white/10` dark, `border-black/5` light), layered depth shadows, inner top highlight.
- Ambient background: fixed radial gradient mesh + fine noise/grid overlay, slow drift animation.
- Typography: Inter Variable; tabular-nums for all numbers; tight tracking on headings; clear hierarchy.
- Motion: 150–250ms ease transitions, hover lift on cards, animated number counters, skeleton shimmer,
  staggered list entrance. Respect `prefers-reduced-motion`.
- Light/dark toggle persisted in `localStorage` (`okr-theme`), default dark, applied via `.dark` class on
  `<html>`; Tailwind v4 dark variant wired with `@custom-variant dark (&:where(.dark, .dark *))`.
- Custom SVG charts (area/line/donut/bars) — no chart dependency. Gradient fills, hover tooltips.
- Tables: sticky header, hover row highlight, monospace ids with copy-to-clipboard, status badges,
  empty states with icon + hint, pagination.
- Forms in centered glass modals; inline validation; toasts for success/error.
- Login page: centered glass card, animated background, password field with show/hide, error shake.

### Behavior
- `lib/api.ts`: `fetch` wrapper with `credentials:'include'`, JSON helpers, typed responses, automatic
  redirect to `/login` on `401`, error extraction `{error:{message,code}}`.
- Overview: KPI cards (requests, success rate, tokens, avg latency), live area chart of requests/min from
  `/admin/api/events` + `/admin/api/stats`, active-requests pulse, provider health list, top models,
  recent errors, surface split. Auto-refresh every 5s; SSE when available.
- API Keys: table + create modal showing the plaintext key once with a copy button and warning,
  enable/disable, revoke, delete, per-key request counts.
- Providers: card/table list with status pill, cooldown countdown, latency, success/failure counters,
  add/edit modal (id, name, baseUrl, apiKey, priority, enabled), test connection, test-before-save,
  sync models, delete confirm.
- Models: search + filter, bulk enable/disable/delete, manual add modal (id, name, context, max output,
  capabilities toggles, reasoning efforts multi-select), sync button with provider picker, shows sync time.
- Logs: filter bar (surface/model/provider/status/stream/search/time range), live tail toggle,
  paginated table, row detail drawer with attempts timeline, export JSON/CSV, clear logs.
- Settings: gateway readiness checklist, rotation strategy + retry + cooldown + timeout, auto sync + interval,
  log retention, model_allow_unknown, change password, session list with per-session and revoke-all actions,
  rotate secret (with confirmation), audit log, system info (version, uptime, db path, counts).
- Global: sidebar nav with active indicator, topbar with readiness pill (`Gateway ready` / `Setup needed`),
  live active-request counter, theme toggle, logout. All UI copy is English.
- Everything must degrade gracefully when the gateway has no provider/key/model yet: prominent
  "Setup needed" banners linking to the right tab.

## 5. Verification requirements
- `pnpm typecheck` clean, `pnpm build` produces `dist/` and `web/dist/`.
- `pnpm dev` (or `node dist/src/index.js`) starts on 20125; `GET /health` → `{status:'ok'}` with a real
  `uptimeMs`; `GET /` always `302`-redirects to `/dashboard`.
- Gateway e2e against the reference provider `http://127.0.0.1:20123/v1` with key `sk-dummy-123`:
  models sync, key creation, then streaming + non-streaming chat/responses/messages including a tool call
  and a vision request; verify rotation across two providers and 429 failover.
