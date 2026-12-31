//! Gateway surfaces, streaming fidelity, recorder-driven forwarding checks and caps.

use serde_json::{json, Value};

use crate::harness::{Harness, MOCK_KEY, MODEL, PLAIN_MODEL, VISION_MODEL};
use crate::http::{self, BoxError, Res};
use crate::recorder::RecorderResponse;
use crate::report::Reporter;

fn code(body: &Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

fn content_of(body: &Value) -> &str {
    body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
}

pub async fn run(h: &Harness, r: &mut Reporter) {
    r.check(
        "GET /v1/models returns OpenAI list with metadata",
        || async {
            let before = h.log_total().await?;
            let auth = format!("Bearer {}", h.api_key());
            let response = h
                .http_get("/v1/models", &[("authorization", &auth)])
                .await?;
            let body = response.json()?;
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            crate::http::require(body["object"] == "list", "object must be list")?;
            let data = body["data"].as_array().cloned().unwrap_or_default();
            crate::http::require(
                data.len() == 3,
                format!("expected 3 models, got {}", data.len()),
            )?;
            crate::http::require(
                data[0]["reasoning"].is_object(),
                "expected reasoning metadata",
            )?;
            crate::http::require(
                response.header("x-opencode-router-request-id").is_some(),
                "missing router request id header",
            )?;
            crate::http::require(
                response.header("x-opencode-router-provider").is_none(),
                "models list must not carry a provider header",
            )?;
            let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
            crate::http::require(after == before + 1, "expected one log row for /v1/models")?;
            Ok::<_, BoxError>(format!("{} models, request-id + 1 log row", data.len()))
        },
    )
    .await;

    r.check(
        "GET /v1/models/:id returns the model with a router request id",
        || async {
            let auth = format!("Bearer {}", h.api_key());
            let response = h
                .http_get(&format!("/v1/models/{MODEL}"), &[("authorization", &auth)])
                .await?;
            let body = response.json()?;
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            crate::http::require(body["id"] == MODEL, format!("unexpected id {}", body["id"]))?;
            crate::http::require(
                response.header("x-opencode-router-request-id").is_some(),
                "missing router request id header",
            )?;
            Ok::<_, BoxError>(format!("200 {MODEL}"))
        },
    )
    .await;

    r.check(
        "GET /v1/models/:id unknown → 404 model_not_found + log row",
        || async {
            let before = h.log_total().await?;
            let auth = format!("Bearer {}", h.api_key());
            let response = h
                .http_get(
                    "/v1/models/opencode/does-not-exist",
                    &[("authorization", &auth)],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 404,
                format!("expected 404, got {}", response.status),
            )?;
            crate::http::require(
                code(&body) == "model_not_found",
                format!("unexpected code {}", code(&body)),
            )?;
            let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
            crate::http::require(after == before + 1, "expected one log row")?;
            Ok::<_, BoxError>("404 model_not_found + 1 log row".to_string())
        },
    )
    .await;

    r.check("chat completions (non-stream) + router headers", || async {
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({"model": MODEL, "messages": [{"role": "user", "content": "Say the word: router"}], "max_tokens": 40}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(
            content_of(&body) == "router",
            format!("unexpected content {}", body["choices"][0]["message"]["content"]),
        )?;
        crate::http::require(
            response.header("x-opencode-router-provider").as_deref() == Some("primary"),
            "missing provider header",
        )?;
        crate::http::require(
            response.header("x-opencode-router-attempts").as_deref() == Some("1"),
            "expected 1 attempt",
        )?;
        crate::http::require(
            !body.to_string().contains("x_opencode"),
            "x_opencode leaked to client",
        )?;
        Ok::<_, BoxError>(format!("tokens={}", body["usage"]["total_tokens"]))
    })
    .await;

    r.check("chat completions (stream) SSE chunks + usage", || async {
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({"model": MODEL, "messages": [{"role": "user", "content": "Count from 1 to 3."}], "stream": true, "max_tokens": 40}),
            )
            .await?;
        let content_type = response.header("content-type").unwrap_or_default();
        let text = response.text();
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(content_type.contains("text/event-stream"), format!("content-type {content_type}"))?;
        crate::http::require(text.contains("chat.completion.chunk"), "expected chat.completion.chunk frames")?;
        crate::http::require(!text.contains("x_opencode"), "x_opencode leaked into the chat SSE stream")?;
        let events = http::sse_events(&text);
        let usage = events
            .iter()
            .find(|event| event.get("usage").map(|u| !u.is_null()).unwrap_or(false))
            .ok_or("expected a usage frame in the stream")?;
        let total = usage["usage"]["total_tokens"].as_u64().unwrap_or(0);
        crate::http::require(total > 0, "expected usage total_tokens")?;
        Ok::<_, BoxError>(format!("{} frames, usage={total}", events.len()))
    })
    .await;

    r.check(
        "chat stream injects include_usage when absent (mock emits usage only when asked)",
        || async {
            let response = h
                .gateway(
                    "/v1/chat/completions",
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}], "stream": true, "max_tokens": 8}),
                )
                .await?;
            let text = response.text();
            let has_usage = http::sse_events(&text)
                .iter()
                .any(|event| event.get("usage").map(|u| !u.is_null()).unwrap_or(false));
            crate::http::require(has_usage, "gateway did not request/forward usage")?;
            Ok::<_, BoxError>("usage forwarded without client stream_options".to_string())
        },
    )
    .await;

    r.check("chat stream keeps an explicit include_usage and never fabricates usage", || async {
        let explicit = h
            .gateway(
                "/v1/chat/completions",
                json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}], "stream": true, "stream_options": {"include_usage": true}, "max_tokens": 8}),
            )
            .await?;
        let explicit_text = explicit.text();
        crate::http::require(explicit.ok(), format!("status {}", explicit.status))?;
        crate::http::require(
            http::sse_events(&explicit_text)
                .iter()
                .any(|event| event.get("usage").map(|u| !u.is_null()).unwrap_or(false)),
            "explicit include_usage=true did not reach the upstream",
        )?;
        h.mock_control('a', json!({"omitUsage": true})).await?;
        let result = async {
            let suppressed = h
                .gateway(
                    "/v1/chat/completions",
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}], "stream": true, "max_tokens": 8}),
                )
                .await?;
            let suppressed_text = suppressed.text();
            crate::http::require(suppressed.ok(), format!("status {}", suppressed.status))?;
            crate::http::require(
                !http::sse_events(&suppressed_text)
                    .iter()
                    .any(|event| event.get("usage").map(|u| !u.is_null()).unwrap_or(false)),
                "gateway fabricated a usage frame the upstream never sent",
            )?;
            Ok::<_, BoxError>("explicit include_usage honoured, absent usage not invented".to_string())
        }
        .await;
        h.mock_reset('a').await?;
        result
    })
    .await;

    r.check("chat stream strips an x_opencode key injected into an SSE frame", || async {
        h.mock_control('a', json!({"chatStreamXOpencode": true})).await?;
        let result = async {
            let response = h
                .gateway(
                    "/v1/chat/completions",
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "stream": true, "max_tokens": 8}),
                )
                .await?;
            let text = response.text();
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            crate::http::require(!text.contains("x_opencode"), "x_opencode leaked from a chat SSE frame")?;
            crate::http::require(
                !text.contains("ses_mock_stream_should_be_stripped"),
                "provider session id leaked from an SSE frame",
            )?;
            let count = http::sse_events(&text).len();
            crate::http::require(count >= 3, "frames were dropped while stripping x_opencode")?;
            crate::http::require(text.contains("chat.completion.chunk"), "stream lost its chat chunks")?;
            Ok::<_, BoxError>(format!("{count} frames, injected x_opencode stripped"))
        }
        .await;
        h.mock_reset('a').await?;
        result
    })
    .await;

    r.check("responses API (non-stream)", || async {
        let response = h
            .gateway(
                "/v1/responses",
                json!({"model": MODEL, "input": "Say the word: responses"}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(
            body["object"] == "response",
            format!("unexpected object {}", body["object"]),
        )?;
        crate::http::require(
            body["output_text"] == "responses",
            format!("unexpected text {}", body["output_text"]),
        )?;
        crate::http::require(
            !body.to_string().contains("x_opencode"),
            "x_opencode leaked from the responses body",
        )?;
        Ok::<_, BoxError>(format!(
            "status={} text={}",
            body["status"], body["output_text"]
        ))
    })
    .await;

    r.check("responses API (stream)", || async {
        let response = h
            .gateway(
                "/v1/responses",
                json!({"model": MODEL, "input": "Count from 1 to 2.", "stream": true}),
            )
            .await?;
        let text = response.text();
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(
            text.contains("response.created"),
            "expected response.created",
        )?;
        crate::http::require(
            text.contains("response.completed"),
            "expected response.completed",
        )?;
        crate::http::require(
            !text.contains("x_opencode"),
            "x_opencode leaked into the responses SSE stream",
        )?;
        let events = http::sse_events(&text);
        let completed = events
            .iter()
            .find(|event| event["type"] == "response.completed")
            .ok_or("expected response.completed event")?;
        let total = completed["response"]["usage"]["total_tokens"]
            .as_u64()
            .unwrap_or(0);
        crate::http::require(total > 0, "expected usage on response.completed")?;
        Ok::<_, BoxError>(format!("{} frames, usage={total}", events.len()))
    })
    .await;

    r.check("messages API (non-stream)", || async {
        let response = h
            .gateway(
                "/v1/messages",
                json!({"model": MODEL, "max_tokens": 40, "messages": [{"role": "user", "content": "Say the word: messages"}]}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(body["type"] == "message", format!("unexpected type {}", body["type"]))?;
        crate::http::require(
            body["content"][0]["text"] == "messages",
            format!("unexpected text {}", body["content"]),
        )?;
        crate::http::require(!body.to_string().contains("x_opencode"), "x_opencode leaked from the messages body")?;
        Ok::<_, BoxError>("type=message".to_string())
    })
    .await;

    r.check("messages API (stream)", || async {
        let response = h
            .gateway(
                "/v1/messages",
                json!({"model": MODEL, "max_tokens": 40, "stream": true, "messages": [{"role": "user", "content": "Count 1 to 2."}]}),
            )
            .await?;
        let text = response.text();
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(text.contains("message_start"), "expected message_start")?;
        crate::http::require(text.contains("message_stop"), "expected message_stop")?;
        crate::http::require(!text.contains("x_opencode"), "x_opencode leaked into the messages SSE stream")?;
        let events = http::sse_events(&text);
        let delta = events
            .iter()
            .find(|event| event["type"] == "message_delta")
            .ok_or("expected message_delta")?;
        crate::http::require(
            delta["usage"]["output_tokens"].as_u64().unwrap_or(0) > 0,
            "expected usage on message_delta",
        )?;
        Ok::<_, BoxError>(format!("{} frames", events.len()))
    })
    .await;

    r.check("messages count_tokens passthrough", || async {
        let response = h
            .gateway(
                "/v1/messages/count_tokens",
                json!({"model": MODEL, "messages": [{"role": "user", "content": "hello there"}]}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(body["input_tokens"].is_number(), "expected input_tokens")?;
        Ok::<_, BoxError>(format!("input_tokens={}", body["input_tokens"]))
    })
    .await;

    r.check(
        "responses input_tokens passthrough writes no generation usage",
        || async {
            let before = h.log_total().await?;
            let response = h
                .gateway(
                    "/v1/responses/input_tokens",
                    json!({"model": MODEL, "input": "Count the tokens in this sentence."}),
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            crate::http::require(
                body["object"] == "response.input_tokens",
                format!("unexpected object {}", body["object"]),
            )?;
            crate::http::require(body["input_tokens"].is_number(), "expected input_tokens")?;
            let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
            crate::http::require(after == before + 1, "expected exactly one log row")?;
            let logs = h.get("/logs?limit=3&surface=responses").await?;
            let row = &logs["logs"][0];
            crate::http::require(
                row["surface"] == "responses",
                format!("unexpected surface {}", row["surface"]),
            )?;
            crate::http::require(
                row["stream"] == false,
                "count_tokens must be logged as non-streaming",
            )?;
            crate::http::require(
                row["inputTokens"] == 0 && row["outputTokens"] == 0 && row["totalTokens"] == 0,
                format!("counted tokens leaked into generation usage: {row}"),
            )?;
            Ok::<_, BoxError>(format!(
                "object=response.input_tokens input_tokens={}",
                body["input_tokens"]
            ))
        },
    )
    .await;

    r.check(
        "responses stream logs cached input tokens as a subset of input",
        || async {
            let before = h.log_total().await?;
            let response = h
                .gateway(
                    "/v1/responses",
                    json!({"model": MODEL, "input": "Count from 1 to 3.", "stream": true}),
                )
                .await?;
            let text = response.text();
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            crate::http::require(
                text.contains("response.completed"),
                "expected response.completed",
            )?;
            let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
            crate::http::require(after == before + 1, "expected exactly one log row")?;
            let logs = h.get("/logs?limit=3&surface=responses").await?;
            let row = &logs["logs"][0];
            crate::http::require(row["stream"] == true, "expected a streaming row")?;
            crate::http::require(
                row["cachedTokens"] == 2,
                format!("expected cached_tokens=2, got {}", row["cachedTokens"]),
            )?;
            let input = row["inputTokens"].as_u64().unwrap_or(0);
            let output = row["outputTokens"].as_u64().unwrap_or(0);
            let total = row["totalTokens"].as_u64().unwrap_or(0);
            crate::http::require(
                total == input + output,
                "total_tokens must be input + output (not cached+input+output)",
            )?;
            crate::http::require(input > 0 && output > 0, format!("unexpected usage {row}"))?;
            Ok::<_, BoxError>(format!("input={input} cached=2 total={total}"))
        },
    )
    .await;

    r.check("Anthropic-shaped errors for /v1/messages failures", || async {
        let response = h
            .gateway(
                "/v1/messages",
                json!({"model": "does/not-exist", "max_tokens": 10, "messages": [{"role": "user", "content": "hi"}]}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.status == 404, format!("expected 404, got {}", response.status))?;
        crate::http::require(
            body["type"] == "error" && body["error"]["type"] == "not_found_error",
            format!("unexpected shape {body}"),
        )?;
        Ok::<_, BoxError>("Anthropic error envelope".to_string())
    })
    .await;

    r.check("tool calling (OpenAI chat, non-stream)", || async {
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({
                    "model": MODEL,
                    "messages": [{"role": "user", "content": "What is the weather in Hanoi? You must call the tool."}],
                    "tools": [{"type": "function", "function": {"name": "get_weather", "description": "Get current weather for a city", "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}],
                    "tool_choice": "auto",
                    "max_tokens": 120
                }),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        let call = &body["choices"][0]["message"]["tool_calls"][0];
        crate::http::require(
            call["function"]["name"] == "get_weather",
            format!("unexpected tool {}", call["function"]["name"]),
        )?;
        Ok::<_, BoxError>(format!("tool={} args={}", call["function"]["name"], call["function"]["arguments"]))
    })
    .await;

    r.check("tool calling (OpenAI chat, stream)", || async {
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({
                    "model": MODEL,
                    "stream": true,
                    "messages": [{"role": "user", "content": "Use the tool for weather in Hanoi."}],
                    "tools": [{"type": "function", "function": {"name": "get_weather", "parameters": {"type": "object"}}}]
                }),
            )
            .await?;
        let text = response.text();
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(
            http::sse_events(&text).iter().any(|event| event.to_string().contains("tool_calls")),
            "expected tool_calls delta in stream",
        )?;
        Ok::<_, BoxError>("tool_calls delta present".to_string())
    })
    .await;

    r.check("tool calling (Anthropic messages)", || async {
        let response = h
            .gateway(
                "/v1/messages",
                json!({
                    "model": MODEL,
                    "max_tokens": 120,
                    "tools": [{"name": "get_weather", "description": "Get current weather for a city", "input_schema": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}],
                    "messages": [{"role": "user", "content": "What is the weather in Hanoi? You must call the tool."}]
                }),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        let blocks = body["content"].as_array().cloned().unwrap_or_default();
        let tool_use = blocks
            .iter()
            .find(|block| block["type"] == "tool_use")
            .ok_or("expected tool_use block")?;
        crate::http::require(tool_use["name"] == "get_weather", "unexpected tool name")?;
        Ok::<_, BoxError>("tool=get_weather".to_string())
    })
    .await;

    r.check("tool calling (Responses API)", || async {
        let response = h
            .gateway(
                "/v1/responses",
                json!({
                    "model": MODEL,
                    "input": "What is the weather in Hanoi? You must call the tool.",
                    "tools": [{"type": "function", "name": "get_weather", "parameters": {"type": "object"}}]
                }),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        let output = body["output"].as_array().cloned().unwrap_or_default();
        let call = output
            .iter()
            .find(|item| item["type"] == "function_call")
            .ok_or("expected function_call")?;
        crate::http::require(call["name"] == "get_weather", "unexpected function name")?;
        Ok::<_, BoxError>("function_call=get_weather".to_string())
    })
    .await;

    r.check("vision request (image data URI)", || async {
        let image = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({
                    "model": VISION_MODEL,
                    "max_tokens": 40,
                    "messages": [{"role": "user", "content": [{"type": "text", "text": "Describe this image in one word."}, {"type": "image_url", "image_url": {"url": image}}]}]
                }),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}: {body}", response.status))?;
        crate::http::require(content_of(&body) == "image", "image content part was not forwarded")?;
        Ok::<_, BoxError>("image content part forwarded".to_string())
    })
    .await;

    r.check("reasoning effort forwarded (responses)", || async {
        let response = h
            .gateway(
                "/v1/responses",
                json!({"model": MODEL, "input": "Think briefly then say ok.", "reasoning": {"effort": "low"}}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(body["reasoning"]["effort"] == "low", "effort not forwarded")?;
        crate::http::require(
            body["usage"]["output_tokens_details"]["reasoning_tokens"].as_u64().unwrap_or(0) > 0,
            "expected reasoning tokens",
        )?;
        Ok::<_, BoxError>("effort=low reasoning_tokens>0".to_string())
    })
    .await;

    r.check("reasoning effort accepted for reasoning model (xhigh)", || async {
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}], "reasoning_effort": "xhigh", "max_tokens": 8}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(
            body["usage"]["completion_tokens_details"]["reasoning_tokens"].as_u64().unwrap_or(0) > 0,
            "reasoning was not enabled upstream",
        )?;
        Ok::<_, BoxError>("xhigh accepted and forwarded".to_string())
    })
    .await;

    r.check("reasoning hint removed for non-reasoning model", || async {
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({"model": PLAIN_MODEL, "messages": [{"role": "user", "content": "hi"}], "reasoning_effort": "high", "max_tokens": 8}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(
            body["usage"]["completion_tokens_details"]["reasoning_tokens"].as_u64().unwrap_or(0) == 0,
            "reasoning hint leaked to non-reasoning model",
        )?;
        Ok::<_, BoxError>("hint stripped".to_string())
    })
    .await;

    r.check("streaming forwards invalid UTF-8 and a leading BOM byte-for-byte", || async {
        h.mock_reset('a').await?;
        h.mock_control('a', json!({"fidelityFrames": true})).await?;
        let snapshot = h.only_providers(&["primary"]).await?;
        let result = async {
            let response = h
                .gateway(
                    "/v1/chat/completions",
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "stream": true, "max_tokens": 8}),
                )
                .await?;
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            let bytes = &response.body;
            crate::http::require(
                bytes.starts_with(&[0xef, 0xbb, 0xbf]),
                format!("expected a leading UTF-8 BOM, got {:02x?}", &bytes[..bytes.len().min(3)]),
            )?;
            let comment = [0x3a, 0x20, 0x80, 0x0a, 0x0a];
            crate::http::require(
                bytes.windows(comment.len()).any(|window| window == comment),
                "the lone 0x80 byte was re-encoded (invalid UTF-8 not preserved)",
            )?;
            crate::http::require(response.text().contains("chat.completion.chunk"), "SSE frames missing from the forwarded body")?;
            Ok::<_, BoxError>(format!("{} bytes: BOM + 0x80 preserved", bytes.len()))
        }
        .await;
        h.restore_providers(&snapshot).await?;
        h.mock_reset('a').await?;
        result
    })
    .await;

    r.check("A-07: a mixed-line-ending (\\r\\n\\n) SSE frame is forwarded without stalling", || async {
        h.mock_control('a', json!({"frameTerminator": "\r\n\n"})).await?;
        let result = async {
            let started = std::time::Instant::now();
            let response = h
                .gateway_headers(
                    "/v1/chat/completions",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "messages": [{"role": "user", "content": "Count from 1 to 2."}], "stream": true, "max_tokens": 8}),
                    &[("user-agent", "e2e-a07-mixed-eol")],
                )
                .await?;
            let text = response.text();
            let elapsed = started.elapsed().as_millis();
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            let frames = text.split("\r\n\n").filter(|frame| frame.contains("data:")).count();
            crate::http::require(frames >= 3, format!("expected >=3 frames terminated by \\r\\n\\n, got {frames}"))?;
            crate::http::require(text.contains("chat.completion.chunk"), "mixed-EOL stream lost its chat chunks")?;
            crate::http::require(elapsed < 5_000, format!("mixed-EOL stream took {elapsed}ms; frames likely stalled on \\n\\n"))?;
            let row = h
                .find_log_by_user_agent("e2e-a07-mixed-eol", 8_000)
                .await?
                .ok_or("the mixed-EOL stream was not logged")?;
            crate::http::require(
                row["ok"] == true && row["status"] == 200,
                format!("log status={} ok={}", row["status"], row["ok"]),
            )?;
            Ok::<_, BoxError>(format!("{frames} frames in {elapsed}ms, one log row"))
        }
        .await;
        h.mock_reset('a').await?;
        result
    })
    .await;

    r.check("A-08: the client query string reaches the upstream", || async {
        h.recorder.reset();
        h.add_recorder_provider("rec-query", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-query"]).await?;
            let inner = async {
                let response = h
                    .gateway_headers(
                        "/v1/messages?beta=true",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "max_tokens": 8, "messages": [{"role": "user", "content": "ping"}]}),
                        &[("user-agent", "e2e-a08")],
                    )
                    .await?;
                crate::http::require(response.ok(), format!("status {}", response.status))?;
                let calls = h.recorder.calls_by_path("/v1/messages");
                crate::http::require(calls.len() == 1, format!("expected 1 upstream call, got {}", calls.len()))?;
                crate::http::require(
                    calls[0].url == "/v1/messages?beta=true",
                    format!("upstream received {}", calls[0].url),
                )?;
                Ok::<_, BoxError>(format!("upstream url={}", calls[0].url))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.delete_provider_ignore("rec-query").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A-08: a query already on the provider base URL is preserved", || async {
        h.recorder.reset();
        let base = format!("http://127.0.0.1:{}/v1?key=abc", h.recorder.port);
        h.add_recorder_provider("rec-query-base", Some(&base)).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-query-base"]).await?;
            let inner = async {
                let response = h
                    .gateway_headers(
                        "/v1/messages",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "max_tokens": 8, "messages": [{"role": "user", "content": "ping"}]}),
                        &[("user-agent", "e2e-a08-base")],
                    )
                    .await?;
                crate::http::require(response.ok(), format!("status {}", response.status))?;
                let calls = h.recorder.calls_by_path("/v1/messages");
                crate::http::require(calls.len() == 1, format!("expected 1 upstream call, got {}", calls.len()))?;
                let url = &calls[0].url;
                crate::http::require(url.contains("key=abc"), format!("base query lost: {url}"))?;
                crate::http::require(!url.contains("?key=abc?"), format!("second ? instead of &: {url}"))?;
                crate::http::require(url.starts_with("/v1/messages?"), format!("path/query join broken: {url}"))?;
                Ok::<_, BoxError>(format!("upstream url={url}"))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.delete_provider_ignore("rec-query-base").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A-09: attribution headers reach the upstream and credentials never do", || async {
        h.recorder.reset();
        h.add_recorder_provider("rec-headers", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-headers"]).await?;
            let inner = async {
                let key = h.api_key();
                let auth = format!("Bearer {key}");
                let payload = serde_json::to_vec(&json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}))?;
                let response = h
                    .gateway_request(
                        "POST",
                        "/v1/chat/completions",
                        Some(payload),
                        &[
                            ("content-type", "application/json"),
                            ("authorization", &auth),
                            ("user-agent", "e2e-a09"),
                            ("openai-organization", "org-e2e"),
                            ("openai-project", "proj-e2e"),
                            ("http-referer", "https://ref.example/app"),
                            ("x-title", "e2e-title"),
                        ],
                    )
                    .await?;
                crate::http::require(response.ok(), format!("status {}", response.status))?;
                let calls = h.recorder.calls_by_path("/v1/chat/completions");
                crate::http::require(calls.len() == 1, format!("expected 1 upstream call, got {}", calls.len()))?;
                let headers = &calls[0].headers;
                for (name, expected) in [
                    ("openai-organization", "org-e2e"),
                    ("openai-project", "proj-e2e"),
                    ("http-referer", "https://ref.example/app"),
                    ("x-title", "e2e-title"),
                ] {
                    let actual = headers.get(name).map(String::as_str).unwrap_or("none");
                    crate::http::require(actual == expected, format!("{name} not forwarded (got {actual})"))?;
                }
                crate::http::require(
                    headers.get("authorization").map(String::as_str) == Some(format!("Bearer {MOCK_KEY}").as_str()),
                    format!("authorization={:?}", headers.get("authorization")),
                )?;
                crate::http::require(
                    headers.get("x-api-key").map(String::as_str) == Some(MOCK_KEY),
                    format!("x-api-key={:?}", headers.get("x-api-key")),
                )?;
                crate::http::require(
                    !serde_json::to_string(headers)?.contains(&key),
                    "the gateway API key was forwarded to the provider",
                )?;
                Ok::<_, BoxError>("4 attribution headers forwarded; gateway key never forwarded".to_string())
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.delete_provider_ignore("rec-headers").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A-05: an echoed provider key is redacted and an unknown type normalized", || async {
        h.recorder.reset();
        h.recorder.configure(RecorderResponse {
            status: Some(401),
            body: Some(
                json!({"type": "error", "error": {"message": format!("bad credentials: {MOCK_KEY}"), "type": "totally_unknown_type"}}).to_string(),
            ),
            ..Default::default()
        });
        h.add_recorder_provider("rec-scrub", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-scrub"]).await?;
            let inner = async {
                let response = h
                    .gateway_headers(
                        "/v1/chat/completions",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                        &[("user-agent", "e2e-a05-scrub")],
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 401, format!("expected 401, got {}", response.status))?;
                crate::http::require(!body.to_string().contains(MOCK_KEY), format!("the provider key leaked to the client: {body}"))?;
                crate::http::require(
                    body["error"]["message"].as_str().unwrap_or("").contains("[redacted]"),
                    format!("message was not scrubbed: {}", body["error"]["message"]),
                )?;
                crate::http::require(body["error"]["type"] == "api_error", format!("unknown upstream type was not normalized: {}", body["error"]["type"]))?;
                let row = h
                    .find_log_by_user_agent("e2e-a05-scrub", 8_000)
                    .await?
                    .ok_or("the failed request was never logged")?;
                let id = row["id"].as_str().unwrap_or("");
                let detail = h.get(&format!("/logs/{id}")).await?;
                let persisted = detail["log"]["errorMessage"].as_str().unwrap_or("");
                crate::http::require(!persisted.contains(MOCK_KEY), format!("the persisted error message kept the key: {persisted}"))?;
                crate::http::require(persisted.contains("[redacted]"), format!("the persisted error message was not scrubbed: {persisted}"))?;
                Ok::<_, BoxError>("client + request_logs scrubbed, type api_error".to_string())
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.delete_provider_ignore("rec-scrub").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A-05: an oversized upstream message is clamped to 500 chars", || async {
        h.recorder.reset();
        let huge = format!("CLAMP-MARKER-{}", "x".repeat(200_000));
        h.recorder.configure(RecorderResponse {
            status: Some(500),
            body: Some(json!({"error": {"message": huge, "type": "api_error"}}).to_string()),
            ..Default::default()
        });
        h.add_recorder_provider("rec-clamp", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-clamp"]).await?;
            let inner = async {
                let response = h
                    .gateway_headers(
                        "/v1/chat/completions",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                        &[("user-agent", "e2e-a05-clamp")],
                    )
                    .await?;
                let body = response.json()?;
                let message = body["error"]["message"].as_str().unwrap_or("");
                crate::http::require(!message.is_empty(), "expected an error message")?;
                crate::http::require(message.chars().count() <= 500, format!("client message is {} chars", message.chars().count()))?;
                crate::http::require(message.chars().count() > 100, format!("message was over-truncated: {} chars", message.chars().count()))?;
                let row = h
                    .find_log_by_user_agent("e2e-a05-clamp", 8_000)
                    .await?
                    .ok_or("the clamped failure was never logged")?;
                let id = row["id"].as_str().unwrap_or("");
                let detail = h.get(&format!("/logs/{id}")).await?;
                let persisted = detail["log"]["errorMessage"].as_str().unwrap_or("");
                crate::http::require(persisted.chars().count() <= 500, format!("persisted message is {} chars (max 500)", persisted.chars().count()))?;
                crate::http::require(!persisted.contains(&"xxxxx".repeat(200)), "the 200 kB message was persisted unclamped")?;
                Ok::<_, BoxError>(format!("client={} chars, persisted={} chars", message.chars().count(), persisted.chars().count()))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.delete_provider_ignore("rec-clamp").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A-06: upstream_response_max_bytes aborts a larger buffered body with 502", || async {
        h.recorder.reset();
        let large = json!({"object": "chat.completion", "padding": "y".repeat(4_000)}).to_string();
        h.recorder.configure(RecorderResponse {
            status: Some(200),
            body: Some(large.clone()),
            ..Default::default()
        });
        h.patch("/settings", json!({"upstream_response_max_bytes": "1024"})).await?;
        h.add_recorder_provider("rec-cap", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-cap"]).await?;
            let inner = async {
                let response = h
                    .gateway_headers(
                        "/v1/chat/completions",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                        &[("user-agent", "e2e-a06-cap")],
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 502, format!("expected 502, got {}: {}", response.status, body))?;
                crate::http::require(code(&body) == "upstream_response_too_large", format!("unexpected code {}", code(&body)))?;
                crate::http::require(
                    body["error"]["message"].as_str().unwrap_or("").contains("upstream_response_max_bytes"),
                    format!("message does not name the setting: {}", body["error"]["message"]),
                )?;
                let row = h
                    .find_log_by_user_agent("e2e-a06-cap", 8_000)
                    .await?
                    .ok_or("the capped response was never logged")?;
                crate::http::require(row["status"] == 502, format!("log status={}", row["status"]))?;
                let error_code = row["errorCode"].as_str().unwrap_or("");
                crate::http::require(
                    error_code == "upstream_response_too_large" || error_code == "api_error",
                    format!("log code={error_code}"),
                )?;
                Ok::<_, BoxError>(format!("502 {error_code} for a {}-byte body (cap 1024)", large.len()))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.patch("/settings", json!({"upstream_response_max_bytes": "0"})).await;
        h.delete_provider_ignore("rec-cap").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A-11: an oversized body returns 413 payload_too_large with no FST_ERR_ code", || async {
        let alt = h.start_alt(&[("BODY_LIMIT", "512")]).await?;
        let result = async {
            let cookie = alt.login("123456").await?;
            let created = alt
                .admin("POST", "/admin/api/keys", &cookie, Some(&json!({"name": "a11"})))
                .await?;
            crate::http::require(created.ok(), format!("creating the alt gateway key failed: {}", created.status))?;
            let key = created.json()?["plaintext"].as_str().unwrap_or("").to_string();
            let before = alt.log_total(&cookie).await?;
            let payload = serde_json::to_vec(&json!({"model": MODEL, "messages": [{"role": "user", "content": "z".repeat(2_000)}]}))?;
            let auth = format!("Bearer {key}");
            let response = alt
                .request(
                    "POST",
                    "/v1/chat/completions",
                    &[
                        ("content-type", "application/json"),
                        ("authorization", &auth),
                        ("user-agent", "e2e-a11-413"),
                    ],
                    Some(payload),
                )
                .await?;
            let text = response.text();
            crate::http::require(response.status == 413, format!("expected 413, got {}: {}", response.status, text.chars().take(200).collect::<String>()))?;
            let body: Value = serde_json::from_str(&text)?;
            crate::http::require(code(&body) == "payload_too_large", format!("unexpected code {}", code(&body)))?;
            crate::http::require(
                body["error"]["message"].as_str().unwrap_or("").contains("512"),
                format!("message does not state the configured limit: {}", body["error"]["message"]),
            )?;
            crate::http::require(!text.contains("FST_ERR_"), "the Fastify internal error code leaked")?;
            let mut total = before;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::time::Instant::now() < deadline {
                total = alt.log_total(&cookie).await?;
                if total > before {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            crate::http::require(
                total == before + 1,
                format!("expected exactly one new log row, delta={}", total as i64 - before as i64),
            )?;
            let logs = alt.admin_json("GET", "/admin/api/logs?limit=10", &cookie, None).await?;
            let row = logs["logs"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .find(|entry| entry["userAgent"] == "e2e-a11-413")
                .ok_or("the 413 request was never logged")?;
            crate::http::require(row["status"] == 413, format!("log status={}, expected 413", row["status"]))?;
            crate::http::require(row["errorCode"] == "payload_too_large", format!("log errorCode={}", row["errorCode"]))?;
            Ok::<_, BoxError>("413 payload_too_large, no FST_ERR_ string, one log row".to_string())
        }
        .await;
        alt.stop().await;
        result
    })
    .await;

    r.check(
        "A-13: wrong method → 405 + Allow, unknown path → 404, one log row each",
        || async {
            let before = h.log_total().await?;
            let key = h.api_key();
            let auth = format!("Bearer {key}");
            let payload = serde_json::to_vec(
                &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}]}),
            )?;
            let put = h
                .gateway_request(
                    "PUT",
                    "/v1/chat/completions",
                    Some(payload),
                    &[
                        ("content-type", "application/json"),
                        ("authorization", &auth),
                        ("user-agent", "e2e-a13-put"),
                    ],
                )
                .await?;
            let put_body = put.json()?;
            crate::http::require(
                put.status == 405,
                format!("PUT expected 405, got {}: {put_body}", put.status),
            )?;
            crate::http::require(
                put.header("allow").as_deref() == Some("POST"),
                format!("PUT Allow={:?}", put.header("allow")),
            )?;
            crate::http::require(
                code(&put_body) == "method_not_allowed",
                format!("PUT code={}", code(&put_body)),
            )?;
            let options = h
                .gateway_request(
                    "OPTIONS",
                    "/v1/chat/completions",
                    None,
                    &[("authorization", &auth), ("user-agent", "e2e-a13-options")],
                )
                .await?;
            let _ = options.text();
            crate::http::require(
                options.status == 405,
                format!("OPTIONS expected 405, got {}", options.status),
            )?;
            crate::http::require(
                options.header("allow").as_deref() == Some("POST"),
                format!("OPTIONS Allow={:?}", options.header("allow")),
            )?;
            let unknown = h
                .gateway_request(
                    "GET",
                    "/v1/nope",
                    None,
                    &[("authorization", &auth), ("user-agent", "e2e-a13-unknown")],
                )
                .await?;
            let unknown_body = unknown.json()?;
            crate::http::require(
                unknown.status == 404,
                format!("GET /v1/nope expected 404, got {}", unknown.status),
            )?;
            crate::http::require(
                code(&unknown_body) == "unknown_endpoint",
                format!("nope code={}", code(&unknown_body)),
            )?;
            crate::http::require(
                unknown.header("allow").is_none(),
                "unknown paths must not advertise Allow",
            )?;
            let after = h.wait_for_log_total_stable(before + 3, 1_000).await?;
            crate::http::require(
                after == before + 3,
                format!(
                    "expected exactly 3 new log rows, delta={}",
                    after as i64 - before as i64
                ),
            )?;
            let put_row = h
                .find_log_by_user_agent("e2e-a13-put", 8_000)
                .await?
                .ok_or("the 405 response was never logged")?;
            crate::http::require(
                put_row["status"] == 405 && put_row["errorCode"] == "method_not_allowed",
                format!(
                    "405 row status={} code={}",
                    put_row["status"], put_row["errorCode"]
                ),
            )?;
            Ok::<_, BoxError>(
                "PUT/OPTIONS 405 + Allow: POST, GET /v1/nope 404, 3 log rows".to_string(),
            )
        },
    )
    .await;

    r.check(
        "A5: an unknown endpoint with a 14 KB query is logged clamped, not echoed",
        || async {
            let marker = format!(
                "e2e-a5-unknown-{}",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0)
            );
            let huge = format!("A5SECRET{}", "q".repeat(14_000));
            let key = h.api_key();
            let auth = format!("Bearer {key}");
            let response = h
                .gateway_request(
                    "POST",
                    &format!("/v1/nope?token={huge}"),
                    Some(b"{}".to_vec()),
                    &[
                        ("authorization", &auth),
                        ("content-type", "application/json"),
                        ("user-agent", &marker),
                    ],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 404,
                format!("expected 404, got {}", response.status),
            )?;
            crate::http::require(
                code(&body) == "unknown_endpoint",
                format!("unexpected code {}", code(&body)),
            )?;
            let message = body["error"]["message"].as_str().unwrap_or("");
            crate::http::require(
                message.chars().count() <= 500,
                format!("client message is {} chars", message.chars().count()),
            )?;
            crate::http::require(
                !message.contains("A5SECRET"),
                "the raw URL was echoed to the client",
            )?;
            let row = h
                .find_log_by_user_agent(&marker, 8_000)
                .await?
                .ok_or("the unknown endpoint was never logged")?;
            let id = row["id"].as_str().unwrap_or("");
            let detail = h.get(&format!("/logs/{id}")).await?;
            let persisted = detail["log"]["errorMessage"].as_str().unwrap_or("");
            crate::http::require(
                persisted.chars().count() <= 500,
                format!("persisted message is {} chars", persisted.chars().count()),
            )?;
            crate::http::require(!persisted.contains("A5SECRET"), "the raw URL was persisted")?;
            Ok::<_, BoxError>(format!(
                "client={} chars, persisted={} chars",
                message.chars().count(),
                persisted.chars().count()
            ))
        },
    )
    .await;

    r.check("A6: a 204 + text/event-stream on a streaming request is a retryable 502", || async {
        h.mock_reset('a').await?;
        h.mock_control('a', json!({"streamNoBody": true})).await?;
        let snapshot = h.only_providers(&["primary"]).await?;
        let result = async {
            let response = h
                .gateway_headers(
                    "/v1/chat/completions",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "stream": true, "max_tokens": 8}),
                    &[("user-agent", "e2e-a6-204")],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.status == 502, format!("expected 502, got {}: {body}", response.status))?;
            crate::http::require(code(&body) == "upstream_not_streaming", format!("unexpected code {}", code(&body)))?;
            let row = h
                .find_log_by_user_agent("e2e-a6-204", 8_000)
                .await?
                .ok_or("the bodyless stream was never logged")?;
            crate::http::require(
                row["ok"] == false && row["status"] == 502,
                format!("log row ok={} status={}", row["ok"], row["status"]),
            )?;
            Ok::<_, BoxError>(format!("502 {}", code(&body)))
        }
        .await;
        h.restore_providers(&snapshot).await?;
        h.mock_reset('a').await?;
        result
    })
    .await;

    r.check("P01: a 200 + text/event-stream that sends no frame is a retryable 502", || async {
        h.mock_reset('a').await?;
        h.mock_control('a', json!({"streamEmpty200": true})).await?;
        let snapshot = h.only_providers(&["primary"]).await?;
        let result = async {
            let before = h.log_total().await?;
            let response = h
                .gateway_headers(
                    "/v1/chat/completions",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "stream": true, "max_tokens": 8}),
                    &[("user-agent", "e2e-p01-empty-stream")],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.status == 502, format!("expected 502, got {}: {body}", response.status))?;
            crate::http::require(code(&body) == "upstream_not_streaming", format!("unexpected code {}", code(&body)))?;
            let row = h
                .find_log_by_user_agent("e2e-p01-empty-stream", 8_000)
                .await?
                .ok_or("the empty stream was never logged")?;
            crate::http::require(
                row["ok"] == false && row["status"] == 502,
                format!("log row ok={} status={}", row["ok"], row["status"]),
            )?;
            let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
            crate::http::require(after == before + 1, "expected exactly one log row")?;
            Ok::<_, BoxError>("502 upstream_not_streaming, one log row".to_string())
        }
        .await;
        h.restore_providers(&snapshot).await?;
        h.mock_reset('a').await?;
        result
    })
    .await;

    r.check("A7: proxied replies carry the static security headers (buffered + streamed)", || async {
        let snapshot = h.only_providers(&["primary"]).await?;
        let result = async {
            for stream in [false, true] {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "stream": stream, "max_tokens": 8}),
                    )
                    .await?;
                let label = if stream { "streamed" } else { "buffered" };
                crate::http::require(response.ok(), format!("{label} status {}", response.status))?;
                let _ = response.text();
                for (name, value) in [
                    ("x-content-type-options", "nosniff"),
                    ("x-frame-options", "DENY"),
                    ("referrer-policy", "same-origin"),
                ] {
                    crate::http::require(
                        response.header(name).as_deref() == Some(value),
                        format!("{label} {name}={:?}", response.header(name)),
                    )?;
                }
                crate::http::require(
                    response.header("content-security-policy").unwrap_or_default().contains("default-src 'self'"),
                    format!("{label} CSP missing"),
                )?;
            }
            Ok::<_, BoxError>("nosniff + x-frame-options + referrer-policy + CSP on both".to_string())
        }
        .await;
        h.restore_providers(&snapshot).await?;
        result
    })
    .await;

    r.check("C2: POST /v1/embeddings passthrough logs one row on the embeddings surface", || async {
        h.mock_reset('a').await?;
        let snapshot = h.only_providers(&["primary"]).await?;
        let result = async {
            let before = h.log_total().await?;
            let key = h.api_key();
            let auth = format!("Bearer {key}");
            let payload = serde_json::to_vec(&json!({"model": MODEL, "input": ["alpha", "beta"], "x_opencode": {"session_id": "ses_should_be_stripped"}}))?;
            let response = h
                .gateway_request(
                    "POST",
                    "/v1/embeddings",
                    Some(payload),
                    &[
                        ("content-type", "application/json"),
                        ("authorization", &auth),
                        ("user-agent", "e2e-c2-embeddings"),
                    ],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.ok(), format!("status {}: {body}", response.status))?;
            crate::http::require(body["object"] == "list", format!("object={}", body["object"]))?;
            crate::http::require(body["data"][0]["embedding"].is_array(), "embeddings vector missing")?;
            crate::http::require(body["data"][0]["object"] == "embedding", "data[0].object must be embedding")?;
            crate::http::require(!body.to_string().contains("x_opencode"), "x_opencode leaked from the embeddings response")?;
            crate::http::require(
                response.header("x-opencode-router-provider").as_deref() == Some("primary"),
                format!("provider header={:?}", response.header("x-opencode-router-provider")),
            )?;
            crate::http::require(response.header("x-opencode-router-attempts").as_deref() == Some("1"), "expected a single attempt")?;
            let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
            crate::http::require(after == before + 1, "expected exactly one log row")?;
            let row = h
                .find_log_by_user_agent("e2e-c2-embeddings", 8_000)
                .await?
                .ok_or("the embeddings request was never logged")?;
            crate::http::require(row["surface"] == "embeddings", format!("log surface={}", row["surface"]))?;
            crate::http::require(row["stream"] == false, "the embeddings row must be logged as buffered")?;
            crate::http::require(
                row["inputTokens"] == 9 && row["totalTokens"] == 9 && row["outputTokens"] == 0,
                format!("tokens in={} out={} total={}", row["inputTokens"], row["outputTokens"], row["totalTokens"]),
            )?;
            let filtered = h.get("/logs?surface=embeddings&limit=5").await?;
            let rows = filtered["logs"].as_array().cloned().unwrap_or_default();
            crate::http::require(!rows.is_empty(), "surface=embeddings returned no rows")?;
            crate::http::require(rows.iter().all(|log| log["surface"] == "embeddings"), "surface=embeddings returned another surface")?;
            Ok::<_, BoxError>("200 list, row surface=embeddings in/total=9, filter ok".to_string())
        }
        .await;
        h.restore_providers(&snapshot).await?;
        result
    })
    .await;

    r.check(
        "C2: an embeddings client error keeps the OpenAI envelope and burns no other provider",
        || async {
            h.mock_reset('a').await?;
            h.mock_control('a', json!({"alwaysStatus": 400})).await?;
            let snapshot = h.only_providers(&["primary"]).await?;
            let result = async {
                let before = h.log_total().await?;
                let key = h.api_key();
                let auth = format!("Bearer {key}");
                let payload = serde_json::to_vec(&json!({"model": MODEL, "input": "alpha"}))?;
                let response = h
                    .gateway_request(
                        "POST",
                        "/v1/embeddings",
                        Some(payload),
                        &[
                            ("content-type", "application/json"),
                            ("authorization", &auth),
                            ("user-agent", "e2e-c2-embed-error"),
                        ],
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(
                    response.status == 400,
                    format!("expected 400, got {}", response.status),
                )?;
                crate::http::require(
                    body["error"]["message"]
                        .as_str()
                        .map(|m| !m.is_empty())
                        .unwrap_or(false),
                    "missing error message",
                )?;
                crate::http::require(
                    body.get("type").is_none(),
                    "embeddings errors must use the OpenAI envelope, not the Anthropic one",
                )?;
                crate::http::require(
                    response.header("x-opencode-router-attempts").as_deref() == Some("1"),
                    "a 400 must not fail over",
                )?;
                let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
                crate::http::require(after == before + 1, "expected exactly one log row")?;
                let row = h
                    .find_log_by_user_agent("e2e-c2-embed-error", 8_000)
                    .await?
                    .ok_or("the failed embeddings request was never logged")?;
                crate::http::require(
                    row["surface"] == "embeddings" && row["status"] == 400 && row["ok"] == false,
                    format!(
                        "row surface={} status={} ok={}",
                        row["surface"], row["status"], row["ok"]
                    ),
                )?;
                Ok::<_, BoxError>(
                    "400 OpenAI envelope, single attempt, surface=embeddings".to_string(),
                )
            }
            .await;
            h.restore_providers(&snapshot).await?;
            h.mock_reset('a').await?;
            result
        },
    )
    .await;

    r.check(
        "C2: an embeddings event stream is the retryable 502 upstream_unexpected_stream",
        || async {
            h.recorder.reset();
            h.recorder.configure(RecorderResponse {
                status: Some(200),
                content_type: Some("text/event-stream".to_string()),
                body: Some("data: {\"object\":\"list\"}\n\n".to_string()),
                ..Default::default()
            });
            h.add_recorder_provider("rec-embed-sse", None).await?;
            let result = async {
                let snapshot = h.only_providers(&["rec-embed-sse"]).await?;
                let inner = async {
                    let before = h.log_total().await?;
                    let key = h.api_key();
                    let auth = format!("Bearer {key}");
                    let payload = serde_json::to_vec(&json!({"model": MODEL, "input": "alpha"}))?;
                    let response = h
                        .gateway_request(
                            "POST",
                            "/v1/embeddings",
                            Some(payload),
                            &[
                                ("content-type", "application/json"),
                                ("authorization", &auth),
                                ("user-agent", "e2e-c2-embed-sse"),
                            ],
                        )
                        .await?;
                    let body = response.json()?;
                    crate::http::require(
                        response.status == 502,
                        format!("expected 502, got {}: {body}", response.status),
                    )?;
                    crate::http::require(
                        code(&body) == "upstream_unexpected_stream",
                        format!("unexpected code {}", code(&body)),
                    )?;
                    crate::http::require(
                        h.recorder.calls_by_path("/v1/embeddings").len() == 1,
                        format!(
                            "upstream calls={}",
                            h.recorder.calls_by_path("/v1/embeddings").len()
                        ),
                    )?;
                    let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
                    crate::http::require(after == before + 1, "expected exactly one log row")?;
                    let row = h
                        .find_log_by_user_agent("e2e-c2-embed-sse", 8_000)
                        .await?
                        .ok_or("the failed embeddings stream was never logged")?;
                    crate::http::require(
                        row["surface"] == "embeddings" && row["status"] == 502,
                        format!("row surface={} status={}", row["surface"], row["status"]),
                    )?;
                    Ok::<_, BoxError>(
                        "502 upstream_unexpected_stream, surface=embeddings".to_string(),
                    )
                }
                .await;
                h.restore_providers(&snapshot).await?;
                inner
            }
            .await;
            h.delete_provider_ignore("rec-embed-sse").await;
            h.recorder.reset();
            result
        },
    )
    .await;

    r.check(
        "C2: GET /v1/embeddings answers 405 + Allow: POST on the embeddings surface",
        || async {
            let before = h.log_total().await?;
            let key = h.api_key();
            let auth = format!("Bearer {key}");
            let response = h
                .gateway_request(
                    "GET",
                    "/v1/embeddings",
                    None,
                    &[
                        ("authorization", &auth),
                        ("user-agent", "e2e-c2-embed-method"),
                    ],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 405,
                format!("expected 405, got {}", response.status),
            )?;
            crate::http::require(
                response.header("allow").as_deref() == Some("POST"),
                format!("Allow={:?}", response.header("allow")),
            )?;
            crate::http::require(
                code(&body) == "method_not_allowed",
                format!("code={}", code(&body)),
            )?;
            let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
            crate::http::require(after == before + 1, "expected exactly one log row")?;
            let row = h
                .find_log_by_user_agent("e2e-c2-embed-method", 8_000)
                .await?
                .ok_or("the 405 was never logged")?;
            crate::http::require(
                row["surface"] == "embeddings" && row["status"] == 405,
                format!("row surface={} status={}", row["surface"], row["status"]),
            )?;
            Ok::<_, BoxError>("405 Allow: POST, surface=embeddings".to_string())
        },
    )
    .await;

    r.check(
        "POST /v1/completions pass-through logs one row on the chat surface",
        || async {
            let marker = "e2e-completions-plain";
            let plain = h
                .gateway_headers(
                    "/v1/completions",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "prompt": "hi", "max_tokens": 8}),
                    &[("user-agent", marker)],
                )
                .await?;
            let body = plain.json()?;
            crate::http::require(plain.ok(), format!("status {}: {body}", plain.status))?;
            crate::http::require(
                body["object"] == "text_completion",
                format!("object={}", body["object"]),
            )?;
            crate::http::require(
                body["choices"][0]["text"]
                    .as_str()
                    .map(|t| !t.is_empty())
                    .unwrap_or(false),
                "completion text missing",
            )?;
            crate::http::require(
                !body.to_string().contains("x_opencode"),
                "x_opencode leaked from the completions body",
            )?;
            let stream = h
                .gateway_headers(
                    "/v1/completions",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "prompt": "hi", "stream": true}),
                    &[("user-agent", "e2e-completions-stream")],
                )
                .await?;
            let text = stream.text();
            crate::http::require(stream.ok(), format!("stream status {}", stream.status))?;
            crate::http::require(
                text.contains("text_completion"),
                "stream lost text_completion chunks",
            )?;
            crate::http::require(text.contains("[DONE]"), "stream missing [DONE]")?;
            let row = h
                .find_log_by_user_agent(marker, 8_000)
                .await?
                .ok_or("completions request was never logged")?;
            crate::http::require(
                row["surface"] == "chat",
                format!("row surface={}", row["surface"]),
            )?;
            crate::http::require(row["ok"] == true, "completions row not ok")?;
            Ok::<_, BoxError>("plain + stream completions pass-through, surface=chat".to_string())
        },
    )
    .await;

    r.check(
        "POST /v1/moderations and /v1/images/generations pass-through on the chat surface",
        || async {
            let moderation = h
                .gateway_headers(
                    "/v1/moderations",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "input": "hello"}),
                    &[("user-agent", "e2e-moderations")],
                )
                .await?;
            let body = moderation.json()?;
            crate::http::require(
                moderation.ok(),
                format!("moderations status {}", moderation.status),
            )?;
            crate::http::require(body["results"].is_array(), "moderation results missing")?;
            crate::http::require(
                !body.to_string().contains("x_opencode"),
                "x_opencode leaked from moderation",
            )?;
            let image = h
                .gateway_headers(
                    "/v1/images/generations",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "prompt": "a cat"}),
                    &[("user-agent", "e2e-images")],
                )
                .await?;
            let body = image.json()?;
            crate::http::require(image.ok(), format!("images status {}", image.status))?;
            crate::http::require(body["data"][0]["url"].is_string(), "image url missing")?;
            crate::http::require(
                !body.to_string().contains("x_opencode"),
                "x_opencode leaked from image response",
            )?;
            let image_row = h
                .find_log_by_user_agent("e2e-images", 8_000)
                .await?
                .ok_or("images request was never logged")?;
            crate::http::require(
                image_row["surface"] == "chat",
                format!("images row surface={}", image_row["surface"]),
            )?;
            Ok::<_, BoxError>("moderations + images pass-through, surface=chat".to_string())
        },
    )
    .await;

    r.check(
        "B4: GET /v1/models with anthropic-version returns the Anthropic envelope",
        || async {
            let key = h.api_key();
            let auth = format!("Bearer {key}");
            let response = h
                .http_get(
                    "/v1/models",
                    &[
                        ("authorization", &auth),
                        ("anthropic-version", "2023-06-01"),
                    ],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            let data = body["data"].as_array().cloned().unwrap_or_default();
            crate::http::require(
                data.len() == 3,
                format!("expected 3 models, got {}", data.len()),
            )?;
            let iso = regex::Regex::new(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}").unwrap();
            for model in &data {
                crate::http::require(model["type"] == "model", format!("type={}", model["type"]))?;
                crate::http::require(model["display_name"].is_string(), "display_name missing")?;
                crate::http::require(
                    model["created_at"]
                        .as_str()
                        .map(|s| iso.is_match(s))
                        .unwrap_or(false),
                    format!("created_at is not ISO: {}", model["created_at"]),
                )?;
            }
            crate::http::require(
                body["first_id"] == data[0]["id"],
                format!("first_id={}", body["first_id"]),
            )?;
            crate::http::require(
                body["last_id"] == data[data.len() - 1]["id"],
                format!("last_id={}", body["last_id"]),
            )?;
            crate::http::require(
                body["has_more"] == false && body["has_next_page"] == false,
                "pagination flags must be false",
            )?;
            Ok::<_, BoxError>(format!("anthropic envelope, {} models", data.len()))
        },
    )
    .await;

    r.check(
        "B4: an empty anthropic-version keeps the OpenAI model envelope",
        || async {
            let key = h.api_key();
            let auth = format!("Bearer {key}");
            let response = h
                .http_get(
                    "/v1/models",
                    &[("authorization", &auth), ("anthropic-version", "")],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            crate::http::require(
                body["object"] == "list",
                format!("object={}", body["object"]),
            )?;
            crate::http::require(
                body["data"][0]["object"] == "model",
                "expected the OpenAI model object shape",
            )?;
            Ok::<_, BoxError>("empty header → OpenAI envelope".to_string())
        },
    )
    .await;

    r.check(
        "B4: GET /v1/models/:id with anthropic-version returns the Anthropic model object",
        || async {
            let key = h.api_key();
            let auth = format!("Bearer {key}");
            let response = h
                .http_get(
                    &format!("/v1/models/{MODEL}"),
                    &[
                        ("authorization", &auth),
                        ("anthropic-version", "2023-06-01"),
                    ],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.ok(), format!("status {}", response.status))?;
            crate::http::require(body["id"] == MODEL, format!("id={}", body["id"]))?;
            crate::http::require(body["type"] == "model", format!("type={}", body["type"]))?;
            crate::http::require(body["display_name"].is_string(), "display_name missing")?;
            crate::http::require(
                body["created_at"]
                    .as_str()
                    .map(|s| s.contains('T'))
                    .unwrap_or(false),
                "created_at is not ISO",
            )?;
            crate::http::require(
                body.get("object").is_none(),
                "the Anthropic object must not carry the OpenAI object key",
            )?;
            Ok::<_, BoxError>(format!("anthropic model object for {MODEL}"))
        },
    )
    .await;

    r.check(
        "B4: a client anthropic-version is forwarded to the upstream",
        || async {
            h.mock_reset('a').await?;
            let snapshot = h.only_providers(&["primary"]).await?;
            let result = async {
                let response = h
                    .gateway_headers(
                        "/v1/messages/count_tokens",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}]}),
                        &[("anthropic-version", "2025-01-01")],
                    )
                    .await?;
                crate::http::require(response.ok(), format!("status {}", response.status))?;
                let _ = response.text();
                let seen = h.mock_anthropic_version('a').await?;
                crate::http::require(
                    seen.as_deref() == Some("2025-01-01"),
                    format!("upstream saw anthropic-version={seen:?}"),
                )?;
                Ok::<_, BoxError>(format!("upstream saw {}", seen.unwrap_or_default()))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            h.mock_reset('a').await?;
            result
        },
    )
    .await;

    r.check("B4: a gzip upstream body is served decoded without content-encoding", || async {
        h.recorder.reset();
        let original = json!({"id": "gz", "object": "chat.completion", "choices": []}).to_string();
        h.recorder.configure(RecorderResponse {
            status: Some(200),
            body: Some(original.clone()),
            gzip: true,
            ..Default::default()
        });
        h.add_recorder_provider("rec-gzip", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-gzip"]).await?;
            let inner = async {
                let response = h
                    .gateway_headers(
                        "/v1/chat/completions",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                        &[("user-agent", "e2e-b4-gzip")],
                    )
                    .await?;
                crate::http::require(response.ok(), format!("status {}", response.status))?;
                crate::http::require(
                    response.header("content-encoding").is_none(),
                    format!("content-encoding leaked: {:?}", response.header("content-encoding")),
                )?;
                let text = response.text();
                crate::http::require(text == original, format!("body was not the decoded upstream JSON: {}", text.chars().take(120).collect::<String>()))?;
                crate::http::require(
                    response.header("content-length").as_deref() == Some(original.len().to_string().as_str()),
                    format!("content-length={:?} for a {}-byte body", response.header("content-length"), original.len()),
                )?;
                Ok::<_, BoxError>(format!("{}-byte body served identity", original.len()))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.delete_provider_ignore("rec-gzip").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A1: a buffered client abort keeps the provider healthy and logs 499", || async {
        h.recorder.reset();
        h.recorder.configure(RecorderResponse {
            status: Some(200),
            body: Some(json!({"id": "partial", "pad": "x".repeat(400)}).to_string()),
            partial: true,
            ..Default::default()
        });
        h.add_recorder_provider("rec-abort", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-abort"]).await?;
            let marker = format!("e2e-a1-abort-{}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0));
            let inner = async {
                let key = h.api_key();
                h.abort_buffered_request(
                    "/v1/chat/completions",
                    &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                    &marker,
                    &key,
                    200,
                )
                .await?;
                let row = h
                    .find_log_by_user_agent(&marker, 8_000)
                    .await?
                    .ok_or("the aborted request was never logged")?;
                crate::http::require(row["status"] == 499, format!("expected 499, got {} (code={})", row["status"], row["errorCode"]))?;
                crate::http::require(row["errorCode"] == "client_aborted", format!("expected client_aborted, got {}", row["errorCode"]))?;
                let id = row["id"].as_str().unwrap_or("");
                let stored = h.get(&format!("/logs/{id}")).await?;
                let attempts = stored["attempts"].as_array().cloned().unwrap_or_default();
                crate::http::require(
                    !attempts.iter().any(|attempt| attempt["errorCode"] == "upstream_body_failed"),
                    "the client abort was booked as an upstream_body_failed attempt",
                )?;
                let provider = h.provider_state("rec-abort").await?;
                crate::http::require(provider["failureCount"] == 0, format!("provider failureCount={}", provider["failureCount"]))?;
                crate::http::require(provider["cooldownUntil"].is_null(), format!("provider was cooled down until {}", provider["cooldownUntil"]))?;
                Ok::<_, BoxError>(format!("499 client_aborted, failureCount={}", provider["failureCount"]))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.delete_provider_ignore("rec-abort").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A2: a chunked body over the cap is aborted before it is fully buffered", || async {
        h.recorder.reset();
        let big = json!({"object": "chat.completion", "padding": "z".repeat(4 * 1024 * 1024)}).to_string();
        h.recorder.configure(RecorderResponse {
            status: Some(200),
            body: Some(big.clone()),
            chunked: true,
            write_delay_ms: Some(1),
            ..Default::default()
        });
        h.patch("/settings", json!({"upstream_response_max_bytes": "1024"})).await?;
        h.add_recorder_provider("rec-chunked", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-chunked"]).await?;
            let inner = async {
                let response = h
                    .gateway_headers(
                        "/v1/chat/completions",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                        &[("user-agent", "e2e-a2-chunked")],
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 502, format!("expected 502, got {}", response.status))?;
                crate::http::require(code(&body) == "upstream_response_too_large", format!("unexpected code {}", code(&body)))?;
                h.wait_until(
                    || {
                        let last = h.recorder.last_write();
                        last.finished || last.aborted
                    },
                    "the upstream write to stop",
                    3_000,
                )
                .await?;
                let written = h.recorder.last_write().bytes_written;
                // TCP send buffers can absorb a few MiB before backpressure; assert the body
                // was aborted before the full 4 MiB response was written, not a fixed fraction.
                crate::http::require(
                    written < big.len(),
                    format!("the upstream wrote {written} of {} bytes before the cap tripped", big.len()),
                )?;
                Ok::<_, BoxError>(format!("502 after {written} of {} bytes", big.len()))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.patch("/settings", json!({"upstream_response_max_bytes": "0"})).await;
        h.delete_provider_ignore("rec-chunked").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A3: a huge upstream error body is truncated, not buffered", || async {
        h.recorder.reset();
        let big = json!({"error": {"message": format!("E3{}", "e".repeat(4 * 1024 * 1024))}}).to_string();
        h.recorder.configure(RecorderResponse {
            status: Some(500),
            body: Some(big.clone()),
            chunked: true,
            write_delay_ms: Some(1),
            ..Default::default()
        });
        h.patch("/settings", json!({"upstream_response_max_bytes": "1024"})).await?;
        h.add_recorder_provider("rec-error-cap", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-error-cap"]).await?;
            let inner = async {
                let response = h
                    .gateway_headers(
                        "/v1/chat/completions",
                        Some(&h.api_key()),
                        &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                        &[("user-agent", "e2e-a3-error-cap")],
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 500, format!("expected 500, got {}", response.status))?;
                let message = body["error"]["message"].as_str().unwrap_or("");
                crate::http::require(message.chars().count() <= 500, format!("message is {} chars", message.chars().count()))?;
                let row = h
                    .find_log_by_user_agent("e2e-a3-error-cap", 8_000)
                    .await?
                    .ok_or("the failure was never logged")?;
                let _ = row;
                h.wait_until(
                    || {
                        let last = h.recorder.last_write();
                        last.finished || last.aborted
                    },
                    "the upstream write to stop",
                    3_000,
                )
                .await?;
                let written = h.recorder.last_write().bytes_written;
                crate::http::require(written < big.len() / 4, format!("the upstream wrote {written} of {} bytes", big.len()))?;
                Ok::<_, BoxError>(format!("status 500, message={} chars, read {written} bytes", message.chars().count()))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.patch("/settings", json!({"upstream_response_max_bytes": "0"})).await;
        h.delete_provider_ignore("rec-error-cap").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("A-03/B-17: activeRequests counts the whole gateway lifecycle and matches health", || async {
        h.recorder.reset();
        h.recorder.configure(RecorderResponse {
            delay_ms: Some(1_500),
            ..Default::default()
        });
        h.add_recorder_provider("rec-active", None).await?;
        let result = async {
            let snapshot = h.only_providers(&["rec-active"]).await?;
            let inner = async {
                let slow = h.gateway(
                    "/v1/chat/completions",
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "ping slow"}], "max_tokens": 8}),
                );
                let probe = async {
                    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                    h.get("/stats?window=1h").await
                };
                let (slow_result, probe_result) = tokio::join!(slow, probe);
                let during = probe_result?;
                crate::http::require(
                    during["activeRequests"] == 1,
                    format!("activeRequests during a proxied call={}, expected 1", during["activeRequests"]),
                )?;
                crate::http::require(
                    during["health"]["activeRequests"] == during["activeRequests"],
                    format!("health.activeRequests={} != activeRequests={}", during["health"]["activeRequests"], during["activeRequests"]),
                )?;
                let response = slow_result?;
                crate::http::require(response.ok(), format!("slow request failed: {}", response.status))?;
                h.recorder.configure(RecorderResponse::default());
                let auth = format!("Bearer {}", h.api_key());
                let model_headers = [("authorization", auth.as_str()), ("connection", "keep-alive")];
                let mut models = Vec::new();
                for _ in 0..12 {
                    models.push(h.http_get("/v1/models", &model_headers));
                }
                let responses = futures_util::future::join_all(models).await;
                for response in responses {
                    let response = response?;
                    crate::http::require(response.status == 200, "a models request failed")?;
                }
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
                let mut idle = 99u64;
                while std::time::Instant::now() < deadline {
                    let stats = h.get("/stats?window=1h").await?;
                    idle = stats["activeRequests"].as_u64().unwrap_or(99);
                    if idle == 0 {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
                crate::http::require(idle == 0, format!("activeRequests after completion={idle}, expected 0 (never negative)"))?;
                Ok::<_, BoxError>("1 during a slow proxied call (health agrees), 0 after; 12 models requests left it at 0".to_string())
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.delete_provider_ignore("rec-active").await;
        h.recorder.reset();
        result
    })
    .await;

    r.check("B-05/B-06: sync handles an unrecognized catalog, prunes an explicit empty one, and covers every provider", || async {
        h.recorder.reset();
        h.recorder.configure(RecorderResponse {
            status: Some(200),
            ..Default::default()
        });
        h.add_recorder_provider("rec-sync", None).await?;
        let result = async {
            let baseline = h.get("/models").await?;
            let baseline_count = baseline["providers"].as_array().map(|p| p.len()).unwrap_or(0);
            h.recorder.configure(RecorderResponse {
                status: Some(200),
                body: Some("{}".to_string()),
                ..Default::default()
            });
            let unrecognized = h
                .post("/models/sync", json!({"providerId": "rec-sync"}))
                .await?;
            crate::http::require(
                unrecognized["warning"].as_str().map(|w| !w.is_empty()).unwrap_or(false),
                "an unrecognized catalog must carry a warning",
            )?;
            let after_unrecognized = h.get("/models").await?;
            let after_count = after_unrecognized["providers"].as_array().map(|p| p.len()).unwrap_or(0);
            crate::http::require(
                after_count == baseline_count,
                format!("an unrecognized catalog pruned rows: {baseline_count} → {after_count}"),
            )?;
            h.recorder.configure(RecorderResponse {
                status: Some(200),
                ..Default::default()
            });
            let populated = h
                .post("/models/sync", json!({"providerId": "rec-sync"}))
                .await?;
            crate::http::require(
                populated["total"].as_u64().unwrap_or(0) > 0,
                format!("the recorder catalog was not synced: {populated}"),
            )?;
            h.recorder.configure(RecorderResponse {
                status: Some(200),
                body: Some(json!({"data": []}).to_string()),
                ..Default::default()
            });
            let pruned = h
                .post("/models/sync", json!({"providerId": "rec-sync"}))
                .await?;
            crate::http::require(
                pruned.get("warning").map(|w| w.is_null()).unwrap_or(true),
                format!("an explicit empty catalog must not warn: {}", pruned["warning"]),
            )?;
            let removed = pruned["removed"].as_u64().unwrap_or(0);
            crate::http::require(removed > 0, format!("expected the explicit empty catalog to prune, removed={removed}"))?;
            let after_prune = h.get("/models").await?;
            let synced_after: Vec<Value> = after_prune["models"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|model| model["id"].as_str().map(|id| id.starts_with("recorded/")).unwrap_or(false))
                .collect();
            crate::http::require(synced_after.is_empty(), "synced catalog not emptied")?;
            h.recorder.configure(RecorderResponse::default());
            let all = h.post("/models/sync", json!({})).await?;
            let providers = all["providers"].as_array().cloned().unwrap_or_default();
            crate::http::require(
                providers.len() >= 2,
                format!("expected >=2 provider outcomes, got {}", providers.len()),
            )?;
            crate::http::require(
                providers.iter().any(|outcome| outcome["providerId"] == "rec-sync"),
                "the recorder provider was not synced",
            )?;
            crate::http::require(
                providers.iter().any(|outcome| outcome["providerId"] == "primary"),
                "the primary provider was not synced by a bare sync",
            )?;
            crate::http::require(
                providers.iter().all(|outcome| outcome["ok"].is_boolean()),
                "each outcome needs an ok flag",
            )?;
            Ok::<_, BoxError>(format!(
                "{{}} kept {after_count} rows + warning, explicit empty pruned {removed}, bare sync covered {} providers",
                providers.len()
            ))
        }
        .await;
        h.delete_provider_ignore("rec-sync").await;
        let _ = h
            .post("/models/sync", json!({"providerId": "primary"}))
            .await;
        h.recorder.reset();
        result
    })
    .await;

    let _: Res<()> = Ok(());
}
