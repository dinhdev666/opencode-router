//! In-process integration tests for the mock upstream and recording upstream.
//! These do not need the okr binary or fixed ports.

use std::time::Duration;

use okr_e2e::http::{get, gunzip_stored, post_json, send, sse_events};
use okr_e2e::mock::start_mock;
use okr_e2e::recorder::{start_recorder, RecorderResponse};
use serde_json::json;

const KEY: &str = "sk-test-key";

async fn chat(origin: &str, body: serde_json::Value) -> okr_e2e::http::HttpResponse {
    let auth = format!("Bearer {KEY}");
    post_json(
        &format!("{origin}/v1/chat/completions"),
        &body,
        &[("authorization", auth.as_str())],
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn mock_requires_auth_and_reports_models() {
    let mock = start_mock(0, "mockA", KEY).await.unwrap();
    let origin = mock.origin();
    let denied = send("GET", &format!("{origin}/v1/models"), &[], None, None)
        .await
        .unwrap();
    assert_eq!(denied.status, 401);
    let body = denied.json().unwrap();
    assert_eq!(body["error"]["code"], "invalid_api_key");
    let control = post_json(&format!("{origin}/__control"), &json!({}), &[])
        .await
        .unwrap()
        .json()
        .unwrap();
    assert_eq!(
        control["authFailures"][0],
        "missing/invalid key on /v1/models"
    );

    let auth = format!("Bearer {KEY}");
    let ok = send(
        "GET",
        &format!("{origin}/v1/models"),
        &[("authorization", auth.as_str())],
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(ok.status, 200);
    let body = ok.json().unwrap();
    assert_eq!(body["data"].as_array().unwrap().len(), 3);
    assert_eq!(body["data"][0]["id"], "opencode/flint-40b-free");
    let xkey = send(
        "GET",
        &format!("{origin}/v1/models"),
        &[("x-api-key", KEY)],
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(xkey.status, 200);

    let stats = get(&format!("{origin}/__stats"), &[])
        .await
        .unwrap()
        .json()
        .unwrap();
    assert_eq!(stats["name"], "mockA");
    assert_eq!(stats["served"], 0);
    mock.shutdown().await;
}

#[tokio::test]
async fn mock_chat_stream_and_control_failure_modes() {
    let mock = start_mock(0, "mockA", KEY).await.unwrap();
    let origin = mock.origin();

    let plain = chat(
        &origin,
        json!({"model": "m", "messages": [{"role": "user", "content": "ping"}]}),
    )
    .await;
    assert_eq!(plain.status, 200);
    let body = plain.json().unwrap();
    assert_eq!(body["choices"][0]["message"]["content"], "pong from mockA");
    assert_eq!(
        body["x_opencode"]["session_id"],
        "ses_mock_should_be_stripped"
    );
    assert_eq!(body["usage"]["prompt_tokens"], 8);

    let streamed = chat(
        &origin,
        json!({"model": "m", "stream": true, "stream_options": {"include_usage": true}, "messages": [{"role": "user", "content": "Count from 1 to 3."}]}),
    )
    .await;
    assert_eq!(streamed.status, 200);
    assert!(streamed
        .header("content-type")
        .unwrap()
        .contains("text/event-stream"));
    let text = streamed.text();
    let events = sse_events(&text);
    assert!(events
        .iter()
        .any(|event| event["usage"]["total_tokens"].as_u64().unwrap_or(0) > 0));
    assert!(text.contains("[DONE]"));
    let deltas: String = events
        .iter()
        .filter_map(|event| event["choices"][0]["delta"]["content"].as_str())
        .collect();
    assert_eq!(deltas.trim_end(), "1, 2, 3");

    // usage suppressed unless asked
    let no_usage = chat(
        &origin,
        json!({"model": "m", "stream": true, "messages": [{"role": "user", "content": "hi"}]}),
    )
    .await;
    assert!(!sse_events(&no_usage.text())
        .iter()
        .any(|event| event.get("usage").map(|u| !u.is_null()).unwrap_or(false)));

    // failure modes
    post_json(
        &format!("{origin}/__control"),
        &json!({"failAfter": 0}),
        &[],
    )
    .await
    .unwrap();
    let limited = chat(&origin, json!({"model": "m", "messages": []})).await;
    assert_eq!(limited.status, 429);
    assert_eq!(
        limited.json().unwrap()["error"]["code"],
        "provider.free-limit"
    );

    post_json(
        &format!("{origin}/__control"),
        &json!({"reset": true, "retryAfterSeconds": 2}),
        &[],
    )
    .await
    .unwrap();
    let retry = chat(&origin, json!({"model": "m", "messages": []})).await;
    assert_eq!(retry.status, 429);
    assert_eq!(retry.header("retry-after").as_deref(), Some("2"));

    post_json(
        &format!("{origin}/__control"),
        &json!({"reset": true, "alwaysStatus": 503}),
        &[],
    )
    .await
    .unwrap();
    assert_eq!(
        chat(&origin, json!({"model": "m", "messages": []}))
            .await
            .status,
        503
    );

    post_json(
        &format!("{origin}/__control"),
        &json!({"reset": true, "streamNoBody": true}),
        &[],
    )
    .await
    .unwrap();
    let no_body = chat(
        &origin,
        json!({"model": "m", "stream": true, "messages": []}),
    )
    .await;
    assert_eq!(no_body.status, 204);

    post_json(
        &format!("{origin}/__control"),
        &json!({"reset": true, "streamEmpty200": true}),
        &[],
    )
    .await
    .unwrap();
    let empty = chat(
        &origin,
        json!({"model": "m", "stream": true, "messages": []}),
    )
    .await;
    assert_eq!(empty.status, 200);
    assert!(empty.body.is_empty());

    post_json(
        &format!("{origin}/__control"),
        &json!({"reset": true, "fidelityFrames": true}),
        &[],
    )
    .await
    .unwrap();
    let fidelity = chat(
        &origin,
        json!({"model": "m", "stream": true, "messages": [{"role": "user", "content": "ping"}]}),
    )
    .await;
    assert!(fidelity.body.starts_with(&[0xef, 0xbb, 0xbf]));
    assert!(fidelity
        .body
        .windows(5)
        .any(|w| w == [0x3a, 0x20, 0x80, 0x0a, 0x0a]));

    post_json(
        &format!("{origin}/__control"),
        &json!({"reset": true, "chatStreamXOpencode": true}),
        &[],
    )
    .await
    .unwrap();
    let injected = chat(
        &origin,
        json!({"model": "m", "stream": true, "messages": [{"role": "user", "content": "ping"}]}),
    )
    .await;
    assert!(injected
        .text()
        .contains("ses_mock_stream_should_be_stripped"));

    post_json(
        &format!("{origin}/__control"),
        &json!({"reset": true, "frameTerminator": "\r\n\n"}),
        &[],
    )
    .await
    .unwrap();
    let mixed = chat(
        &origin,
        json!({"model": "m", "stream": true, "messages": [{"role": "user", "content": "ping"}]}),
    )
    .await;
    assert!(mixed.text().contains("\r\n\n"));

    post_json(&format!("{origin}/__control"), &json!({"reset": true}), &[])
        .await
        .unwrap();
    let stats = get(&format!("{origin}/__stats"), &[])
        .await
        .unwrap()
        .json()
        .unwrap();
    assert_eq!(stats["served"], 0);
    assert_eq!(stats["total"], 0);
    assert!(stats["anthropicVersion"].is_null());
    mock.shutdown().await;
}

#[tokio::test]
async fn mock_surfaces_tools_vision_reasoning_and_extra_routes() {
    let mock = start_mock(0, "mockB", KEY).await.unwrap();
    let origin = mock.origin();

    let tool = chat(
        &origin,
        json!({"model": "m", "messages": [{"role": "user", "content": "What is the weather in Hanoi?"}], "tools": [{"type": "function", "function": {"name": "get_weather"}}]}),
    )
    .await;
    let body = tool.json().unwrap();
    assert_eq!(
        body["choices"][0]["message"]["tool_calls"][0]["function"]["name"],
        "get_weather"
    );

    let vision = chat(
        &origin,
        json!({"model": "m", "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": "data:image/png;base64,xx"}}]}]}),
    )
    .await;
    assert_eq!(
        vision.json().unwrap()["choices"][0]["message"]["content"],
        "image"
    );

    let reasoning = chat(&origin, json!({"model": "m", "reasoning_effort": "high", "messages": [{"role": "user", "content": "hi"}]})).await;
    let body = reasoning.json().unwrap();
    assert_eq!(
        body["usage"]["completion_tokens_details"]["reasoning_tokens"],
        12
    );
    assert_eq!(
        body["choices"][0]["message"]["reasoning_content"],
        "thought briefly"
    );

    let messages = post_json(
        &format!("{origin}/v1/messages"),
        &json!({"model": "m", "stream": true, "messages": [{"role": "user", "content": "Count 1 to 2."}]}),
        &[("x-api-key", KEY), ("anthropic-version", "2025-01-01")],
    )
    .await
    .unwrap();
    assert_eq!(messages.status, 200);
    let text = messages.text();
    assert!(text.contains("message_start") && text.contains("message_stop"));
    let stats = get(&format!("{origin}/__stats"), &[])
        .await
        .unwrap()
        .json()
        .unwrap();
    assert_eq!(stats["anthropicVersion"], "2025-01-01");

    let embeddings = post_json(
        &format!("{origin}/v1/embeddings"),
        &json!({"model": "m", "input": ["a", "b"]}),
        &[("x-api-key", KEY)],
    )
    .await
    .unwrap();
    let body = embeddings.json().unwrap();
    assert_eq!(body["usage"]["prompt_tokens"], 9);
    assert_eq!(body["data"][0]["embedding"].as_array().unwrap().len(), 4);

    let count = post_json(
        &format!("{origin}/v1/messages/count_tokens"),
        &json!({"model": "m", "messages": [{"role": "user", "content": "hi"}]}),
        &[("x-api-key", KEY)],
    )
    .await
    .unwrap();
    assert_eq!(count.json().unwrap()["input_tokens"], 6);

    let input_tokens = post_json(
        &format!("{origin}/v1/responses/input_tokens"),
        &json!({"model": "m", "input": "hello"}),
        &[("x-api-key", KEY)],
    )
    .await
    .unwrap();
    let body = input_tokens.json().unwrap();
    assert_eq!(body["object"], "response.input_tokens");
    assert_eq!(body["input_tokens"], 6);

    let completions = post_json(
        &format!("{origin}/v1/completions"),
        &json!({"model": "m", "prompt": "hi"}),
        &[("x-api-key", KEY)],
    )
    .await
    .unwrap();
    assert_eq!(completions.json().unwrap()["object"], "text_completion");

    let moderation = post_json(
        &format!("{origin}/v1/moderations"),
        &json!({"model": "m", "input": "hello"}),
        &[("x-api-key", KEY)],
    )
    .await
    .unwrap();
    assert!(moderation.json().unwrap()["results"].is_array());

    let images = post_json(
        &format!("{origin}/v1/images/generations"),
        &json!({"model": "m", "prompt": "a cat"}),
        &[("x-api-key", KEY)],
    )
    .await
    .unwrap();
    assert!(images.json().unwrap()["data"][0]["url"].is_string());

    let unknown = get(&format!("{origin}/v1/nope"), &[("x-api-key", KEY)])
        .await
        .unwrap();
    assert_eq!(unknown.status, 404);
    mock.shutdown().await;
}

#[tokio::test]
async fn recorder_captures_requests_and_serves_configurable_responses() {
    let rec = start_recorder().await.unwrap();
    rec.configure(RecorderResponse {
        status: Some(401),
        body: Some("{\"error\":{\"message\":\"nope\"}}".to_string()),
        headers: vec![("x-extra".to_string(), "1".to_string())],
        ..Default::default()
    });
    let response = send(
        "POST",
        &format!("{}/chat/completions?beta=1", rec.base),
        &[("authorization", "Bearer k"), ("user-agent", "rec-ua")],
        Some(b"{\"x\":1}".to_vec()),
        None,
    )
    .await
    .unwrap();
    assert_eq!(response.status, 401);
    assert_eq!(response.header("x-extra").as_deref(), Some("1"));
    let calls = rec.calls_for("rec-ua");
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].method, "POST");
    assert_eq!(calls[0].url, "/v1/chat/completions?beta=1");
    assert_eq!(calls[0].path, "/v1/chat/completions");
    assert_eq!(calls[0].body, "{\"x\":1}");
    assert_eq!(
        calls[0].headers.get("authorization").map(String::as_str),
        Some("Bearer k")
    );
    assert_eq!(rec.calls_by_path("/v1/chat/completions").len(), 1);

    // Default response echoes the request and answers /models with the sync catalog.
    rec.reset();
    let echo = send("POST", &format!("{}/models", rec.base), &[], None, None)
        .await
        .unwrap();
    let body = echo.json().unwrap();
    assert!(body["receivedUrl"].as_str().unwrap().ends_with("/models"));
    assert_eq!(body["receivedMethod"], "POST");
    assert_eq!(body["data"][0]["id"], "recorded/model-one");

    // gzip response is a valid stored-block gzip member.
    rec.reset();
    rec.configure(RecorderResponse {
        body: Some("{\"hello\":\"world\"}".to_string()),
        gzip: true,
        ..Default::default()
    });
    let gz = send("GET", &format!("{}/gz", rec.base), &[], None, None)
        .await
        .unwrap();
    match gz.header("content-encoding") {
        Some(encoding) => {
            assert_eq!(encoding, "gzip");
            assert_eq!(gunzip_stored(&gz.body).unwrap(), b"{\"hello\":\"world\"}");
        }
        None => {
            // Workspace feature unification can enable reqwest's auto-gzip decoder,
            // which transparently strips content-encoding and yields the plaintext.
            assert_eq!(gz.body, b"{\"hello\":\"world\"}");
        }
    }

    // Chunked body with pacing completes and tracks bytes written.
    let big = "z".repeat(150_000);
    rec.reset();
    rec.configure(RecorderResponse {
        body: Some(big.clone()),
        chunked: true,
        write_delay_ms: Some(1),
        ..Default::default()
    });
    let chunked = send(
        "POST",
        &format!("{}/v1/chat/completions", rec.base),
        &[],
        None,
        None,
    )
    .await
    .unwrap();
    assert_eq!(chunked.text(), big);
    let last = rec.last_write();
    assert!(last.finished && !last.aborted);
    assert_eq!(last.bytes_written, big.len());

    // Partial response: client disconnect marks the write aborted.
    let partial = "p".repeat(4_000);
    rec.reset();
    rec.configure(RecorderResponse {
        body: Some(partial.clone()),
        partial: true,
        ..Default::default()
    });
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", rec.port))
        .await
        .unwrap();
    let request = format!(
        "GET /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        rec.port
    );
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut buf = [0u8; 512];
    let _ = stream.read(&mut buf).await.unwrap();
    drop(stream);
    let deadline = std::time::Instant::now() + Duration::from_secs(3);
    while !rec.last_write().aborted && std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let last = rec.last_write();
    assert!(
        last.aborted,
        "partial write should be marked aborted: {last:?}"
    );
    assert!(!last.finished);
    assert_eq!(last.bytes_written, partial.len() / 2);
    rec.shutdown().await;
}
