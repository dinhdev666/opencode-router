# Gateway API reference

Base URL: `http://127.0.0.1:20125`

All `/v1/*` endpoints require a gateway API key. Both header styles are accepted:

```
Authorization: Bearer okr-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
x-api-key: okr-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Only `Bearer` is accepted in `Authorization`; any other scheme (`Basic …`) is treated as no credential
and rejected with `401 missing_api_key`.

Response headers:

| Header | Set on | Meaning |
| --- | --- | --- |
| `x-opencode-router-request-id` | every `/v1/*` response | gateway request id (same id as in the Logs tab) |
| `x-opencode-router-provider` | proxied/failed-attempt responses | id of the provider that served (or failed) the request |
| `x-opencode-router-name` | proxied/failed-attempt responses | display name of that provider |
| `x-opencode-router-attempts` | proxied/failed-attempt responses | number of upstream attempts (1 = first provider worked) |
| `x-opencode-router-cache` | response-cache hits | `hit` when the response came from the opt-in exact-match response cache (`attempts: 0`) |
| `retry-after` | `429 all_providers_rate_limited` | seconds to wait before retrying (min 1) |
| `x-opencode-router-cooldown-until` | `429 all_providers_rate_limited` | epoch milliseconds when the smallest provider cooldown expires |

Errors raised before an upstream attempt (auth, routing, validation) carry `x-opencode-router-request-id` only.

### CORS (opt-in)

CORS is disabled unless `GATEWAY_CORS_ORIGINS` lists exact browser origins (see `docs/SPEC.md` §2.8). When it
is enabled, only those origins are allowed — never `*` — and only `/v1/*` is affected:

- An `OPTIONS` on any `/v1/*` path from an allowlisted origin is answered `204` with
  `access-control-allow-origin`, `vary: Origin`, `access-control-allow-methods: GET, HEAD, POST, OPTIONS`,
  the sanitized reflection of `access-control-request-headers` and `access-control-max-age: 600`. No API key
  is needed and no Logs row is written for it.
- Every actual `/v1/*` response (success, error, auth rejection, proxied buffered/streamed reply) for an
  allowlisted origin carries `access-control-allow-origin`, `vary: Origin` and
  `access-control-expose-headers: x-opencode-router-request-id, x-opencode-router-provider,
  x-opencode-router-name, x-opencode-router-attempts, x-opencode-router-cooldown-until, retry-after`.
- A disallowed or absent `Origin` behaves exactly like a deployment without CORS. Dashboard sessions and CSRF
  rules are unaffected.

Upstream response headers are relayed to the client: `retry-after`, `request-id`, `x-request-id`,
`openai-processing-ms`, `openai-version`, `anthropic-version`, `x-ratelimit-*`, `anthropic-ratelimit-*`
and `x-stainless-*`. Router headers, `content-type` and `content-length` win, and `content-encoding` is
never forwarded.

Error envelope follows the client surface: OpenAI style `{"error":{"message","type","param","code"}}`
for chat/responses/embeddings, Anthropic style `{"type":"error","error":{"type","message"}}` for messages.

| HTTP | `code` | Meaning |
| --- | --- | --- |
| 401 | `missing_api_key` | no `Authorization: Bearer`/`x-api-key` header (non-Bearer schemes count as missing) |
| 401 | `no_api_key_configured` | no usable gateway key exists (none created, or all are disabled/revoked/expired) → create one in the dashboard |
| 401 | `invalid_api_key` | unknown, disabled or revoked key |
| 401 | `key_expired` | the key is valid but its `expiresAt` deadline has passed (`expiresAt <= now`); the rejection still writes one Logs row. If no usable key exists at all (for example the only key expired), the active-key pre-check answers `no_api_key_configured` instead |
| 403 | `ip_not_allowed` | the key's `allowedCidrs` allowlist does not include the resolved client IP (or the IP is unknown); no provider attempt |
| 403 | `surface_not_allowed` | the key's `allowedSurfaces` allowlist does not include the route surface (`chat`, `responses`, `messages`, `embeddings`, `models`); no provider attempt |
| 429 | `too_many_requests` | authentication-failure throttle: this IP sent too many rejected requests (carries `Retry-After`; no Logs row is written) |
| 429 | `rate_limit_exceeded` | the API key exhausted its configured per-minute request budget (carries `Retry-After`; one Logs row) |
| 429 | `quota_exceeded` | the API key exhausted its configured daily request/token or monthly token quota (carries `Retry-After`; one Logs row) |
| 403 | `model_not_allowed` | the API key's model allowlist does not include the requested model (no provider attempt) |
| 400 | `model_required` | request body has no `model` |
| 400 | `invalid_stream` | `stream` is present but not a boolean (`"true"`, `1`, …) |
| 404 | `model_not_found` | model missing/disabled in the registry, or outside the API key's `allowed_models` allowlist (identical shape; the gateway does not reveal that the model exists) |
| 404 | `unknown_endpoint` | authenticated request to an unknown `/v1/*` path |
| 405 | `method_not_allowed` | known `/v1/*` path called with an unsupported method (carries `Allow`) |
| 413 | `payload_too_large` | request body exceeds `BODY_LIMIT` |
| 503 | `no_provider_configured` | no enabled provider |
| 503 | `no_models_configured` | model registry empty |
| 503 | `provider_busy` | every candidate provider was at its `maxConcurrency` limit; no upstream call was made (`attempts: 0`) |
| 429 | `all_providers_rate_limited` | every attempt hit a rate limit (carries `Retry-After`) |
| 502 | `all_providers_failed` | every attempt failed (network/5xx) |
| 502 | `upstream_body_failed` | a `2xx` upstream body could not be read (truncated/RST) |
| 502 | `upstream_not_streaming` | a streaming request got a `2xx` upstream body that is not `text/event-stream`, a bodyless `2xx` (e.g. `204`), or an event stream that closed before forwarding a single frame |
| 502 | `upstream_unexpected_stream` | a buffered request got a `2xx` upstream body that is `text/event-stream` or carries no readable JSON body (for example an HTML error page or truncated JSON) |
| 502 | `response_write_failed` | the upstream response could not be written to the client before any byte was sent |
| 502 | `upstream_frame_too_large` | an unterminated SSE frame exceeded the 1 MiB cap |
| 502 | `upstream_response_too_large` | a buffered response exceeded `upstream_response_max_bytes` |
| 502 | `invalid_provider_credentials` | the stored provider key cannot be encoded as an HTTP header value |
| 504 | `upstream_timeout` | every candidate timed out (aggregated after exhaustion) |
| 499 | `client_stalled` | logged only: the client stopped reading and the drain wait expired |
| 499 | `client_aborted` | logged only: the client disconnected (streaming or while a buffered body was read); no provider failure, cooldown or failover |
| 200 (upstream) | `stream_error` | logged only: the upstream event stream failed after the first frame was forwarded; the client already holds a partial stream, so there is no retry, no failover and no error envelope (the row keeps the upstream status, normally `200`) |

The router retries the next provider for `408`, `409`, `425`, `429`, every `5xx` (incl. `529`),
network/timeout errors, an unreadable or shape-mismatched `2xx` body (`upstream_body_failed`,
`upstream_not_streaming`, `upstream_unexpected_stream`) and a `404` for a synced model answered by a provider
that does not own it — in that last case the owner is tried next and remembered for a short TTL without
cooling the answering provider down. Retries run up to the configured retry budget
(Dashboard → Settings → Routing). A timed-out
attempt is logged, cools its provider down and fails over like any other retryable failure; the
`504 upstream_timeout` is only returned after all candidates are exhausted. Client errors
(`400/401/403/404/422`, other than the model-ownership `404` above) are returned immediately without burning
other providers. When every attempt carried the same specific code, the aggregate keeps it (for example
`invalid_provider_credentials`) instead of the generic `all_providers_failed`.

Rejected credentials are throttled per client IP (20 failures, refilling 1/s): past that budget the router
answers `429 too_many_requests` with `Retry-After` and deliberately writes **no** `request_logs` row.

Each gateway key can also carry a per-minute request budget and a model allowlist (Dashboard → API Keys).
A key over its budget answers `429 rate_limit_exceeded` with `Retry-After`; a model outside its allowlist
answers `403 model_not_allowed` before any provider is contacted. Both still write exactly one Logs row.
Keys also support `allowedCidrs` (canonical IP/CIDR list; empty = any client) and `allowedSurfaces` (subset of
`chat`, `responses`, `messages`, `embeddings`, `models`; empty = all); audio routes map to `chat` and
`/v1/models*` to `models`. Rejections use `403 ip_not_allowed`/`surface_not_allowed` and still write one Logs row.

**Response cache.** When `response_cache_enabled=true` (Settings), buffered non-streaming JSON responses are
cached (bounded LRU+TTL: `response_cache_max_entries`, `response_cache_ttl_ms`) by method/path/model/normalized
body hash; streaming, count-tokens/multipart routes, `Cache-Control: no-store`, and errors bypass it. A hit
returns the cached status/body/headers with a fresh request id, `x-opencode-router-cache: hit` and
`x-opencode-router-attempts: 0`, does not contact an upstream, and logs one `ok=true` row with `attempts=0`.

**Key expiry.** A key created or edited with `expiresAt` (ISO timestamp or epoch ms; `null`/omitted means
never expires) is rejected once `expiresAt <= Date.now()` with `401 key_expired`, message `This API key has
expired.` Expired keys are not counted as active for readiness or bootstrap counts. Rotating a key keeps its
expiry; a revoked key cannot be re-enabled or rotated (`409 key_revoked` on the admin API).

**Parameter compatibility.** Some OpenAI-compatible providers reject a parameter they do not implement with
`400` code `unsupported_parameter`. `prompt_cache_key` is a cache-routing hint that cannot change the model
output, so when a provider rejects it **and you sent it**, the router drops exactly that field from the
forwarded body and retries the same provider **once** instead of failing the request. The retry is visible as
one extra upstream attempt (`x-opencode-router-attempts`, and a second entry in the Logs attempt timeline),
never cools the provider down, and still writes a single Logs row; if the retry fails too you receive the
provider's second error unchanged. Nothing else is ever dropped: any other `unsupported_parameter` remains a
normal `400`.

Unknown `/v1/*` paths (and bare `/v1`) require a valid gateway key, are logged as one `request_logs` row and
answer `404` with code `unknown_endpoint` in the surface-appropriate error envelope. A known path called with
an unsupported method answers `405` with an `Allow` header listing the supported methods (also one log row).

## Upstream requests

Request bodies are forwarded byte-for-byte from the raw client bytes (invalid UTF-8 included); a JSON body is
only re-serialized when reasoning normalization, model-id trimming or the `stream_options.include_usage`
injection actually changed it. The client's raw query string is forwarded unchanged (`?beta=true` stays on
the upstream request), and a provider `baseUrl` that already carries a query string keeps it. Provider
credentials (`Authorization`, `x-api-key`), `host`, `content-length` and `connection` always come from the
router, while the client's `anthropic-beta`, `anthropic-version`, `anthropic-dangerous-direct-browser-access`,
`openai-beta`, `openai-organization`, `openai-project`, `http-referer`, `x-title`, `x-stainless-*`, `accept`
and trace headers are forwarded through an allowlist. `anthropic-version: 2023-06-01` is only defaulted for
the messages/count_tokens surfaces, and a streaming request without an `accept` header is forwarded as
`text/event-stream`. Upstream redirects are refused (`redirect: 'manual'`): a `3xx` response is a fatal
upstream error instead of being followed with the provider key.

Upstream error `code` values are untrusted input: control characters are stripped, configured provider
credentials and `Bearer`/`sk-`/`x-api-key`-shaped tokens are scrubbed, and the value is clamped to 128
characters (an empty result becomes `null`) before it reaches the error envelope, `request_logs.error_code`
or `request_attempts.error_code`. Upstream error messages are likewise clamped to 500 characters and
scrubbed. Error bodies are read as a bounded prefix even when the provider declares an oversized
`Content-Length`, so leading error detail survives without buffering the whole body.

---

## `POST /v1/chat/completions`

OpenAI Chat Completions, forwarded to `{provider}/chat/completions`.

```bash
curl http://127.0.0.1:20125/v1/chat/completions \
  -H "Authorization: Bearer okr-..." -H 'content-type: application/json' \
  -d '{
    "model": "opencode/flint-40b-free",
    "messages": [
      {"role": "system", "content": "You are terse."},
      {"role": "user", "content": [
        {"type": "text", "text": "What is in this image?"},
        {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
      ]}
    ],
    "tools": [{
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "Current weather for a city",
        "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}
      }
    }],
    "tool_choice": "auto",
    "reasoning_effort": "high",
    "stream": true
  }'
```

- `reasoning_effort`: `none | minimal | low | medium | high | xhigh | max`, normalized to the closest effort the
  selected model supports. Removed automatically for non-reasoning models.
- Streaming: the gateway injects `stream_options.include_usage = true` only when the client did not set
  `stream_options`/`include_usage` at all, so token usage is always
  visible to clients and recorded in the Logs tab. An explicit `include_usage: false` is forwarded unchanged
  and the Logs row records `0` tokens.
- A `2xx` upstream whose body is not the negotiated shape fails over: a streaming request needs
  `text/event-stream` (`502 upstream_not_streaming` otherwise) and a buffered request must not receive an
  event stream (`502 upstream_unexpected_stream`).

## `POST /v1/responses`

OpenAI Responses API, forwarded to `{provider}/responses`.

```bash
curl http://127.0.0.1:20125/v1/responses \
  -H "Authorization: Bearer okr-..." -H 'content-type: application/json' \
  -d '{"model":"opencode/flint-40b-free","input":"Summarize SSE in one line.",
       "reasoning":{"effort":"low"},"stream":false}'
```

## `POST /v1/responses/input_tokens`

OpenAI's token counter for the Responses surface, forwarded to `{provider}/responses/input_tokens` (your
provider `baseUrl` keeps its `/v1`). Pass-through like `/v1/messages/count_tokens`: rotation, failover and the
single log row apply, and the counted tokens are **not** recorded as generation usage (the row keeps `0`
tokens). A client-supplied `stream` field is removed before forwarding.

```bash
curl http://127.0.0.1:20125/v1/responses/input_tokens \
  -H "Authorization: Bearer okr-..." -H 'content-type: application/json' \
  -d '{"model":"opencode/flint-40b-free","input":"Summarize SSE in one line."}'
```

```json
{"object":"response.input_tokens","input_tokens":6}
```

## `POST /v1/embeddings`

OpenAI Embeddings, forwarded to `{provider}/embeddings` as a buffered pass-through (same auth, rotation,
failover, timeout and single-log-row rules as the other surfaces; the row is written with
`surface = "embeddings"`). The request body is forwarded byte-for-byte; the response body is forwarded
unchanged apart from the usual `x_opencode` stripping.

```bash
curl http://127.0.0.1:20125/v1/embeddings \
  -H "Authorization: Bearer okr-..." -H 'content-type: application/json' \
  -d '{"model":"opencode/flint-40b-free","input":["first text","second text"]}'
```

```json
{"object":"list","data":[{"object":"embedding","index":0,"embedding":[0.1,0.2]}],
 "model":"opencode/flint-40b-free","usage":{"prompt_tokens":9,"total_tokens":9}}
```

- Tokens are recorded from `usage.prompt_tokens` → `inputTokens` and `usage.total_tokens` → `totalTokens`;
  `outputTokens` stays `0` (an embedding has no completion).
- The surface is buffered-only: the gateway never negotiates `text/event-stream` for it. A `2xx` upstream
  answer that is an event stream is the documented **retryable** `502 upstream_unexpected_stream`, so the
  request fails over to the next provider.
- A client-supplied `stream` field is forwarded untouched (the body is the client's bytes); it does not make
  the gateway stream, and the Logs row records `stream = false`.
- Errors use the OpenAI envelope (`400 model_required`, `404 model_not_found`, `405 method_not_allowed`, …).

## `POST /v1/messages`

Anthropic Messages API, forwarded to `{provider}/messages`.

```bash
curl http://127.0.0.1:20125/v1/messages \
  -H "x-api-key: okr-..." -H "anthropic-version: 2023-06-01" -H 'content-type: application/json' \
  -d '{
    "model": "opencode/flint-40b-free",
    "max_tokens": 1024,
    "thinking": {"type": "enabled", "budget_tokens": 4096},
    "tools": [{"name": "get_weather", "description": "Weather", "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}}}],
    "stream": true,
    "messages": [{"role": "user", "content": "Weather in Hanoi?"}]
  }'
```

## `POST /v1/messages/count_tokens`

Pass-through to the provider's token counter. Returns `{"input_tokens": <number>}`. A client-supplied
`stream` field is removed before the request is forwarded, and the counted tokens are **not** recorded as
generation usage on the log row (the row itself still exists, with `0` tokens).

## `GET /v1/models`

Lists the enabled models from the registry in OpenAI format, enriched with capability + reasoning metadata:

```json
{
  "object": "list",
  "data": [
    {
      "id": "opencode/flint-40b-free",
      "object": "model",
      "created": 1792540800,
      "owned_by": "opencode-router",
      "name": "Flint 40B Free",
      "context_length": 262144,
      "max_output_tokens": 65536,
      "capabilities": {"tools": true, "input": ["text"], "output": ["text"], "temperature": true},
      "reasoning": {"supported": true, "efforts": ["low", "medium", "high", "xhigh", "max"], "default_effort": "medium"},
      "status": "active",
      "enabled": true
    }
  ]
}
```

`GET /v1/models/:id` returns a single entry or `404 model_not_found`.

The list is also filtered by the authenticated key's `allowed_models` allowlist: models outside it are omitted
(an empty allowlist means every enabled model), and `GET /v1/models/:id` answers the same `404 model_not_found`
for a forbidden id as for a missing/disabled one — never `403 model_not_allowed`. A client that discovers models
here therefore never sees an id its own key cannot call.

When the request carries a non-empty `anthropic-version` header (as the Anthropic SDK does), both routes
answer the Anthropic shape instead: the list becomes
`{"data":[{"type":"model","id","display_name","created_at"}],"first_id","last_id","has_more":false,"has_next_page":false}`
and `GET /v1/models/:id` returns the single model object.

Like every other `/v1/*` request, `GET /v1/models` and `GET /v1/models/:id` write one `request_logs` row per
request (successes and rejections alike).

## `GET /health`

```json
{"status":"ok","name":"OpenCode Router","version":"1.0.0","uptimeMs":86400000,
 "startedAt":1765000000000,"providers":1,"models":12,"apiKeys":true}
```

`uptimeMs` is the real process uptime (`now - startedAt`), not a placeholder. `version` is the crate
version compiled from the workspace `Cargo.toml` (`CARGO_PKG_VERSION`, exported as `APP_VERSION` in
`crates/okr-server/src/health.rs`), shared with admin bootstrap/session/settings and snapshot metadata; the
release workflow requires the published tag to match the workspace manifest version.

## `GET /ready`

Readiness probe (unauthenticated): returns `200 {"ready":true}` only when the database answers, the gateway
has an enabled provider, an enabled model and an active API key, and the process is not draining. Otherwise it
answers `503 {"ready":false,"reasons":[...]}` with `cache-control: no-store`. `/health` remains the liveness
endpoint and stays backward-compatible.

## `POST /v1/completions`

Legacy OpenAI Completions pass-through (streaming and non-streaming). It skips chat-only
`stream_options.include_usage` injection and reasoning-effort rewriting; usage is extracted from the standard
`prompt_tokens`/`completion_tokens` fields. It shares rotation, cooldowns, retries, key limits and logging with
the other `/v1/*` surfaces.

## `POST /v1/moderations`

Buffered JSON pass-through to the provider's moderation endpoint (no streaming negotiation).

## `POST /v1/images/generations`

Buffered JSON pass-through to the provider's image-generation endpoint (no streaming negotiation).

## `POST /v1/audio/speech`

Buffered JSON pass-through to the provider's audio speech endpoint (surface `chat`).

## `POST /v1/audio/transcriptions` and `POST /v1/audio/translations`

Buffered raw-multipart pass-through: the request body bytes (including the multipart boundary) and request
`content-type` are forwarded unchanged; the gateway does not JSON-parse the body, apply model allowlist
validation or cache these routes, and logs the request with `model=null` on the `chat` surface.

## Token usage accounting

Token columns are extracted from whichever surface answered and are logged independently:

| Log column | Chat Completions | Responses | Messages | Embeddings |
| --- | --- | --- | --- | --- |
| `inputTokens` | `usage.prompt_tokens` | `usage.input_tokens` | `usage.input_tokens` | `usage.prompt_tokens` |
| `outputTokens` | `usage.completion_tokens` | `usage.output_tokens` | `usage.output_tokens` | — (stays `0`) |
| `reasoningTokens` | `completion_tokens_details.reasoning_tokens` | `output_tokens_details.reasoning_tokens` | — | — |
| `cachedTokens` | `prompt_tokens_details.cached_tokens` | `input_tokens_details.cached_tokens` | `cache_read_input_tokens + cache_creation_input_tokens` | — |
| `totalTokens` | `usage.total_tokens`, else input + output | `usage.total_tokens` | input + output (Anthropic sends no total) | `usage.total_tokens` |

For OpenAI surfaces, cached tokens are a **subset of the input tokens** and reasoning tokens a subset of the
output tokens: the gateway never adds them on top, so a cache hit can never inflate the dashboard totals. For
Anthropic, `input_tokens` excludes cache reads and writes; the single `cachedTokens` column shows the sum of
both (`cache_read_input_tokens + cache_creation_input_tokens`), and the derived total for `messages` traffic
therefore excludes cache tokens. Responses streaming usage is read from any terminal event that carries it
(`response.completed`, `response.incomplete`, `response.failed`).

## Streaming

Chat Completions, Responses and Messages stream as `text/event-stream` when `stream: true` is set.
Embeddings is buffered-only and never streams: an upstream event stream on that surface is a retryable
`502 upstream_unexpected_stream`. Bytes are forwarded as they
arrive from the upstream provider (`Cache-Control: no-cache`, `X-Accel-Buffering: no`). Frames are decoded
only to extract token usage and to strip provider-internal `x_opencode` metadata, so invalid UTF-8 and a
leading BOM reach the client unchanged. Every blank-line frame boundary is recognized (`\n\n`, `\r\n\r\n`,
`\r\n\n`, `\n\r\n`, `\n\r`, `\r\n\r`, `\r\r`, `\r\r\n`), and a frame with several `data:` lines is decoded as one payload so multi-line
`x_opencode` objects are stripped too. Usage extraction accepts the same line endings, so a bare-CR frame is
parsed exactly like an LF frame.

`request_timeout_ms` (Dashboard → Settings → Routing) is a total deadline that covers the streamed body *of
one attempt*; `max_retries` counts attempts in total, so the worst case for a single client request is
`max_retries × request_timeout_ms` plus the body reads. `request_total_timeout_ms` (default 900000; `0`
disabled) caps the whole request including every attempt and error-body read. `stream_idle_timeout_ms`
(default 120000, min 1000)
cuts off an upstream that goes silent between reads. The
idle timer is suspended while the gateway waits for a slow client to drain, so a healthy upstream is never
aborted as a timeout; if that drain wait expires the request is logged with `client_stalled` (status 499).
An unterminated SSE frame is capped at 1 MiB: the upstream is aborted and the request fails with
`502 upstream_frame_too_large`. Client aborts terminate the upstream request and are logged with
`client_aborted` (status 499) — the same classification applies when the client disconnects while a buffered
JSON body is being read, so a disconnect never cools a healthy provider down or burns another provider.
A read failure after at least one frame reached the client is logged with `stream_error` and the upstream
status (normally `200`, because the response head is already flushed): the partial stream is ended without a
retry or failover, while the provider is still recorded as a failed attempt and cooled down. A failure before
the first frame is the retryable `upstream_body_failed` instead, and a `200 text/event-stream` body that drains
without a single frame is the retryable `502 upstream_not_streaming` (so it can still fail over).
A stream that closes after only an unterminated tail, before any complete frame, is also
`502 upstream_not_streaming`.
A retryable upstream `retry-after` (delta seconds or HTTP-date) is honoured,
capped at one hour, and the provider cooldown becomes `max(provider_cooldown_ms, retryAfter)`; an existing
longer cooldown is never shortened by a later failure.

## Metrics (`GET /metrics`)

Prometheus text-format metrics are served at the root path, not under `/v1`, and are **opt-in**: set
`METRICS_TOKEN` and scrape with `Authorization: Bearer <token>` (or `X-Metrics-Token`). Without the token the
endpoint answers `404`; when set the token must be at least 16 characters or boot aborts; with it configured,
a missing/wrong token answers `401` with `WWW-Authenticate`.
The payload carries process gauges, per-surface request/error/token/latency series, provider health, cooldown
and lifetime success/failure counters, process-lifetime request/token/attempt counters, a request-duration
  histogram, the response-cache hit counter (`opencode_router_response_cache_hits_total`), registry sizes and stored row counts. Scrapes are not gateway requests
and never write a `request_logs` row; see `docs/SPEC.md` → *Metrics* for the full family list.
