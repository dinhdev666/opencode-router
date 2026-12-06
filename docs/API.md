# Gateway API reference

Base URL: `http://127.0.0.1:20125`

All `/v1/*` endpoints require a gateway API key. Both header styles are accepted:

```
Authorization: Bearer okr-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
x-api-key: okr-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Response headers:

| Header | Set on | Meaning |
| --- | --- | --- |
| `x-opencode-router-request-id` | every `/v1/*` response | gateway request id (same id as in the Logs tab) |
| `x-opencode-router-provider` | proxied responses | id of the provider that served the request |
| `x-opencode-router-attempts` | proxied responses | number of upstream attempts (1 = first provider worked) |

Errors raised before an upstream attempt (auth, routing, validation) carry `x-opencode-router-request-id` only.

Error envelope follows the client surface: OpenAI style `{"error":{"message","type","param","code"}}`
for chat/responses, Anthropic style `{"type":"error","error":{"type","message"}}` for messages.

| HTTP | `code` | Meaning |
| --- | --- | --- |
| 401 | `missing_api_key` | no `Authorization`/`x-api-key` header |
| 401 | `no_api_key_configured` | no gateway key exists yet → create one in the dashboard |
| 401 | `invalid_api_key` | unknown, disabled or revoked key |
| 400 | `model_required` | request body has no `model` |
| 404 | `model_not_found` | model missing/disabled in the registry |
| 503 | `no_provider_configured` | no enabled provider |
| 503 | `no_models_configured` | model registry empty |
| 429 | `all_providers_rate_limited` | every attempt hit a rate limit |
| 502 | `all_providers_failed` | every attempt failed (network/5xx) |

The router retries the next provider for `408`, `409`, `425`, `429`, `5xx` and network/timeout errors, up to
the configured retry budget (Dashboard → Settings → Routing). Client errors (`400/401/403/404/422`) are
returned immediately without burning other providers.

## Upstream requests

Request bodies are forwarded byte-for-byte; a JSON body is only re-serialized when reasoning normalization or
the `stream_options.include_usage` injection actually changed it. Provider credentials (`Authorization`,
`x-api-key`), `host`, `content-length` and `connection` always come from the router, while the client's
`anthropic-beta`, `openai-beta`, `x-stainless-*`, `accept` and trace headers are forwarded through an
allowlist. Upstream redirects are refused (`redirect: 'manual'`): a `3xx` response is a fatal upstream error
instead of being followed with the provider key.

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
- Streaming: the gateway injects `stream_options.include_usage = true` when absent, so token usage is always
  visible to clients and recorded in the Logs tab.

## `POST /v1/responses`

OpenAI Responses API, forwarded to `{provider}/responses`.

```bash
curl http://127.0.0.1:20125/v1/responses \
  -H "Authorization: Bearer okr-..." -H 'content-type: application/json' \
  -d '{"model":"opencode/flint-40b-free","input":"Summarize SSE in one line.",
       "reasoning":{"effort":"low"},"stream":false}'
```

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

Pass-through to the provider's token counter. Returns `{"input_tokens": <number>}`.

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

Like every other `/v1/*` request, `GET /v1/models` and `GET /v1/models/:id` write one `request_logs` row per
request (successes and rejections alike).

## `GET /health`

```json
{"status":"ok","name":"OpenCode Router","version":"1.0.0","uptimeMs":86400000,
 "startedAt":1765000000000,"providers":1,"models":12,"apiKeys":true}
```

`uptimeMs` is the real process uptime (`now - startedAt`), not a placeholder.

## Streaming

All three surfaces stream as `text/event-stream` when `stream: true` is set. Bytes are forwarded as they
arrive from the upstream provider (`Cache-Control: no-cache`, `X-Accel-Buffering: no`). Frames are decoded
only to extract token usage and to strip provider-internal `x_opencode` metadata, so invalid UTF-8 and a
leading BOM reach the client unchanged.

`request_timeout_ms` (Dashboard → Settings → Routing) is a total deadline that covers the streamed body, and
a stalled upstream is additionally cut off by an idle timeout between frames. Client aborts terminate the
upstream request and are logged with `client_aborted`.
