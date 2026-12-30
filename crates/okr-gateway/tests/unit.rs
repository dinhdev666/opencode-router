use okr_core::types::{
    ModelCapabilities, ModelReasoning, ModelRow, ModelSource, ProviderRow, ProviderStatus, Surface,
};
use okr_gateway::*;

fn provider(
    id: &str,
    priority: i64,
    cooldown: Option<i64>,
    last_latency: Option<i64>,
) -> ProviderRow {
    ProviderRow {
        id: id.to_string(),
        name: id.to_string(),
        base_url: "http://example.test/v1".into(),
        api_key: "sk-x".into(),
        enabled: true,
        priority,
        status: ProviderStatus::Unknown,
        cooldown_until: cooldown,
        last_error: None,
        last_checked_at: None,
        last_latency_ms: last_latency,
        success_count: 0,
        failure_count: 0,
        created_at: 0,
        updated_at: 0,
        headers: Default::default(),
        model_aliases: Default::default(),
        max_concurrency: 0,
        weight: 1,
    }
}

fn model(supported: bool, efforts: Vec<&str>, default: Option<&str>) -> ModelRow {
    ModelRow {
        id: "test/model".into(),
        name: "Test".into(),
        provider_id: None,
        context_length: None,
        max_output_tokens: None,
        capabilities: ModelCapabilities::default(),
        reasoning: ModelReasoning {
            supported,
            efforts: efforts.into_iter().map(|s| s.to_string()).collect(),
            default_effort: default.map(|s| s.to_string()),
        },
        enabled: true,
        source: ModelSource::Manual,
        created_at: 0,
        updated_at: 0,
    }
}

#[test]
fn strip_x_opencode_top_and_wrappers() {
    use serde_json::json;
    let value = json!({"id":"x","x_opencode":{"secret":1},"response":{"x_opencode":1,"a":2},"message":{"x_opencode":2,"b":3},"other":{"x_opencode":9}});
    let stripped = payload::strip_x_opencode(&value).unwrap();
    assert!(stripped.get("x_opencode").is_none());
    assert!(stripped["response"].get("x_opencode").is_none());
    assert_eq!(stripped["response"]["a"], json!(2));
    assert!(stripped["message"].get("x_opencode").is_none());
    assert_eq!(stripped["other"]["x_opencode"], json!(9));
    assert!(payload::strip_x_opencode(&json!({"a":1})).is_none());
    let simple = json!({"id":"x","x_opencode":{"secret":1}});
    let (text, changed) = payload::strip_x_opencode_text(&simple.to_string());
    assert!(changed);
    assert!(!text.contains("x_opencode"));
    let (nested_text, nested_changed) = payload::strip_x_opencode_text(&value.to_string());
    assert!(nested_changed);
    assert!(nested_text.contains("x_opencode"));
    let invalid = "{\"x_opencode\": ";
    assert_eq!(
        payload::strip_x_opencode_text(invalid),
        (invalid.to_string(), false)
    );
}

#[test]
fn rewrite_sse_frame_is_byte_faithful() {
    assert_eq!(
        payload::rewrite_sse_frame("data: {\"a\":1}\n\n"),
        "data: {\"a\":1}\n\n"
    );
    let frame = "\u{FEFF}data: {\"x_opencode\":1,\"a\":2}";
    let out = payload::rewrite_sse_frame(frame);
    assert!(out.starts_with('\u{FEFF}'));
    assert!(!out.contains("x_opencode"));
    let multi = "event: x\ndata: {\"x_opencode\":\ndata: 1,\"a\":2}";
    let out = payload::rewrite_sse_frame(multi);
    assert!(out.contains("data: {\"a\":2}"));
    assert!(!out.contains("x_opencode"));
    // invalid bytes in non-rewritten frame: callers keep original bytes; helper returns string unchanged
    let untouched = "data: {\"x_opencode\":1, bad\u{FFFD}}";
    assert_eq!(payload::rewrite_sse_frame(untouched), untouched);
    let bare_cr = "data: {\"x_opencode\":1,\"a\":2}\r\r";
    let out = payload::rewrite_sse_frame(bare_cr);
    assert!(!out.contains("x_opencode"));
    assert!(out.starts_with("data: {"));
}

#[test]
fn sse_boundaries_and_parser() {
    assert_eq!(payload::next_boundary(b"data: x\r\n\r\n"), Some((7, 4)));
    assert_eq!(payload::next_boundary(b"data: x\n\n"), Some((7, 2)));
    assert_eq!(payload::next_boundary(b"data: x\r\r"), Some((7, 2)));
    assert_eq!(payload::next_boundary(b"data: x\r\n\ndata"), Some((7, 3)));
    assert_eq!(payload::next_boundary(b"no boundary"), None);
    let mut parser = sse::SseParser::new();
    let msgs =
        parser.push("event: response.completed\r\ndata: {\"usage\":{\"input_tokens\":2}}\n\n");
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0].event.as_deref(), Some("response.completed"));
    assert_eq!(msgs[0].data, "{\"usage\":{\"input_tokens\":2}}");
    let mut split = sse::SseParser::new();
    assert!(split.push("data: a\r").is_empty());
    let msgs = split.push("\n\r\n");
    assert_eq!(msgs.len(), 1);
    assert_eq!(msgs[0].data, "a");
    assert_eq!(split.flush().len(), 0);
    let mut pending = sse::SseParser::new();
    assert!(pending.push("data: tail").is_empty());
    let tail = pending.flush();
    assert_eq!(tail.len(), 1);
    assert_eq!(tail[0].data, "tail");
}

#[test]
fn normalize_reasoning_and_usage_injection() {
    use normalize::{normalize_body, NormalizeOptions};
    use serde_json::json;
    let reasoning = model(true, vec!["none", "low", "high"], Some("low"));
    let body = json!({"model":" test/model ","stream":true,"reasoning_effort":"bogus"});
    let out = normalize_body(
        Surface::Chat,
        &body,
        Some(&reasoning),
        NormalizeOptions::default(),
    );
    assert!(out.changed);
    assert_eq!(out.body["model"], json!("test/model"));
    assert_eq!(out.body["reasoning_effort"], json!("low"));
    assert_eq!(out.body["stream_options"]["include_usage"], json!(true));
    assert!(out.usage_injected);
    assert_eq!(out.applied_effort.as_deref(), Some("low"));

    let explicit_false =
        json!({"model":"test/model","stream":true,"stream_options":{"include_usage":false}});
    let out = normalize_body(
        Surface::Chat,
        &explicit_false,
        Some(&reasoning),
        NormalizeOptions::default(),
    );
    assert!(!out.usage_injected);
    assert_eq!(out.body["stream_options"]["include_usage"], json!(false));

    let non_reasoning = model(false, vec![], None);
    let body = json!({"model":"test/model","reasoning_effort":"high","reasoning":{"summary":"auto"},"thinking":{"type":"enabled"}});
    let out = normalize_body(
        Surface::Chat,
        &body,
        Some(&non_reasoning),
        NormalizeOptions::default(),
    );
    assert!(out.body.get("reasoning_effort").is_none());
    assert!(out.body.get("reasoning").is_none());
    assert!(out.body.get("thinking").is_none());

    let empty_efforts = model(true, vec![], None);
    let body = json!({"model":"test/model","reasoning":{"effort":"high","summary":"auto"}});
    let out = normalize_body(
        Surface::Responses,
        &body,
        Some(&empty_efforts),
        NormalizeOptions::default(),
    );
    assert!(out.body["reasoning"].get("effort").is_none());
    assert_eq!(out.body["reasoning"]["summary"], json!("auto"));

    let messages_body =
        json!({"model":"test/model","thinking":{"type":"enabled","budget_tokens":2048}});
    let out = normalize_body(
        Surface::Messages,
        &messages_body,
        Some(&reasoning),
        NormalizeOptions::default(),
    );
    assert_eq!(out.body["thinking"], messages_body["thinking"]);
    assert!(!out.changed);
    assert_eq!(
        normalize::effort_from_thinking(Some(&json!({"type":"enabled","budget_tokens":1024})))
            .as_deref(),
        Some("low")
    );
    assert_eq!(
        normalize::effort_from_thinking(Some(&json!({"type":"enabled","budget_tokens":4097})))
            .as_deref(),
        Some("high")
    );
    assert_eq!(
        normalize::effort_from_thinking(Some(&json!({"type":"enabled","budget_tokens":99999})))
            .as_deref(),
        Some("max")
    );
    assert_eq!(
        normalize::effort_from_thinking(Some(&json!({"type":"enabled"}))).as_deref(),
        Some("medium")
    );

    let count_body = json!({"model":"test/model","stream":true,"thinking":{"type":"enabled"}});
    let out = normalize_body(
        Surface::Messages,
        &count_body,
        Some(&reasoning),
        NormalizeOptions {
            count_tokens: true,
            plain: false,
        },
    );
    assert!(out.body.get("stream").is_none());

    let embeddings = json!({"model":"test/model","reasoning_effort":"high","input":"x"});
    let out = normalize_body(
        Surface::Embeddings,
        &embeddings,
        Some(&non_reasoning),
        NormalizeOptions::default(),
    );
    assert_eq!(out.body["reasoning_effort"], json!("high"));
    assert!(!out.changed);
}

#[test]
fn rotation_strategies_and_cooldown() {
    use rotation::{
        order_providers, parse_rotation_strategy, RotationCursor, RotationOptions, RotationStrategy,
    };
    let mut a = provider("a", 0, None, None);
    let mut b = provider("b", 1, None, None);
    let c = provider("c", 2, None, None);
    a.success_count = 1;
    a.failure_count = 1;
    a.last_latency_ms = Some(100);
    b.success_count = 9;
    b.failure_count = 1;
    b.last_latency_ms = Some(50);
    let providers = vec![a, b, c.clone()];
    let mut cursor = RotationCursor::default();
    let first = order_providers(
        &providers,
        100,
        RotationStrategy::RoundRobin,
        &RotationOptions::default(),
        &mut cursor,
        || 0.0,
    );
    assert_eq!(first.candidates[0].id, "a");
    assert!(!first.cooldown_fallback);
    let second = order_providers(
        &providers,
        100,
        RotationStrategy::RoundRobin,
        &RotationOptions::default(),
        &mut cursor,
        || 0.0,
    );
    assert_eq!(second.candidates[0].id, "b");
    let third = order_providers(
        &providers,
        100,
        RotationStrategy::RoundRobin,
        &RotationOptions::default(),
        &mut cursor,
        || 0.0,
    );
    assert_eq!(third.candidates[0].id, "c");
    let priority = order_providers(
        &providers,
        100,
        RotationStrategy::Priority,
        &RotationOptions::default(),
        &mut cursor,
        || 0.0,
    );
    assert_eq!(priority.candidates[0].id, "a");
    let health = order_providers(
        &providers,
        100,
        RotationStrategy::Health,
        &RotationOptions::default(),
        &mut cursor,
        || 0.0,
    );
    assert_eq!(health.candidates[0].id, "c");
    assert_eq!(health.candidates[1].id, "b");
    let random = order_providers(
        &providers,
        100,
        RotationStrategy::Random,
        &RotationOptions::default(),
        &mut RotationCursor::default(),
        || 0.0,
    );
    assert_eq!(random.candidates[0].id, "b");
    assert_eq!(random.candidates.len(), 3);
    let options = RotationOptions {
        owner_provider_id: Some("c".into()),
        sticky_provider_id: None,
    };
    let owner = order_providers(
        &providers,
        100,
        RotationStrategy::Priority,
        &options,
        &mut cursor,
        || 0.0,
    );
    assert_eq!(owner.candidates[0].id, "c");
    assert_eq!(owner.candidates[1].id, "a");
    let mut cooling = vec![
        provider("a", 0, Some(500), None),
        provider("b", 1, Some(200), None),
    ];
    cooling[0].enabled = true;
    let rot = order_providers(
        &cooling,
        100,
        RotationStrategy::Priority,
        &RotationOptions::default(),
        &mut cursor,
        || 0.0,
    );
    assert!(rot.cooldown_fallback);
    assert_eq!(rot.candidates[0].id, "b");
    let rot = order_providers(
        &cooling,
        600,
        RotationStrategy::Priority,
        &RotationOptions::default(),
        &mut cursor,
        || 0.0,
    );
    assert!(!rot.cooldown_fallback);
    assert_eq!(rot.candidates.len(), 2);
    assert_eq!(
        parse_rotation_strategy(Some("health")),
        RotationStrategy::Health
    );
    assert_eq!(
        parse_rotation_strategy(Some("bogus")),
        RotationStrategy::RoundRobin
    );
    assert_eq!(parse_rotation_strategy(None), RotationStrategy::RoundRobin);
}

#[test]
fn throttles_refill_and_bound() {
    use std::sync::atomic::{AtomicI64, Ordering};
    use throttle::{IpFailureThrottle, KeyRateLimiter, ThrottleVerdict, MAX_TRACKED_IPS};
    static NOW: AtomicI64 = AtomicI64::new(0);
    fn clock() -> i64 {
        NOW.load(Ordering::SeqCst)
    }
    NOW.store(0, Ordering::SeqCst);
    let mut throttle = IpFailureThrottle::new(2, 1_000, clock);
    assert_eq!(throttle.consume("1.2.3.4"), ThrottleVerdict::Allowed);
    assert_eq!(throttle.consume("1.2.3.4"), ThrottleVerdict::Allowed);
    match throttle.consume("1.2.3.4") {
        ThrottleVerdict::Denied {
            retry_after_seconds,
        } => assert!(retry_after_seconds >= 1),
        _ => panic!("expected throttled"),
    }
    NOW.store(1_000, Ordering::SeqCst);
    assert_eq!(throttle.consume("1.2.3.4"), ThrottleVerdict::Allowed);
    throttle.reset();
    assert_eq!(throttle.size(), 0);
    for index in 0..(MAX_TRACKED_IPS + 50) {
        NOW.store(1_000, Ordering::SeqCst);
        let _ = throttle.consume(&format!("ip-{index}"));
    }
    assert!(throttle.size() <= MAX_TRACKED_IPS);

    static KEY_NOW: AtomicI64 = AtomicI64::new(0);
    fn key_clock() -> i64 {
        KEY_NOW.load(Ordering::SeqCst)
    }
    KEY_NOW.store(0, Ordering::SeqCst);
    let mut limiter = KeyRateLimiter::new(key_clock, 10);
    assert!(limiter.consume("k", 0).allowed);
    assert!(limiter.consume("k", 2).allowed);
    assert!(limiter.consume("k", 2).allowed);
    let denied = limiter.consume("k", 2);
    assert!(!denied.allowed);
    assert!(denied.retry_after_seconds >= 1);
    KEY_NOW.store(30_000, Ordering::SeqCst);
    assert!(limiter.consume("k", 2).allowed);
    // changing rpm resets the bucket
    KEY_NOW.store(0, Ordering::SeqCst);
    assert!(limiter.consume("k", 1).allowed);
    assert!(!limiter.consume("k", 1).allowed);
    assert!(limiter.consume("k", 5).allowed);
    limiter.forget("k");
    assert_eq!(limiter.size(), 0);
}

#[test]
fn cors_helpers() {
    use cors::*;
    let origins = vec!["https://app.example.com".to_string()];
    assert!(is_allowed_origin(&origins, Some("https://app.example.com")));
    assert!(!is_allowed_origin(
        &origins,
        Some("https://app.example.com/")
    ));
    assert!(!is_allowed_origin(&origins, Some("*")));
    assert!(!is_allowed_origin(&[], Some("https://app.example.com")));
    assert_eq!(merge_vary(None, "Origin"), "Origin");
    assert_eq!(
        merge_vary(Some("Accept-Encoding"), "Origin"),
        "Accept-Encoding, Origin"
    );
    assert_eq!(merge_vary(Some("Origin"), "Origin"), "Origin");
    assert_eq!(
        merge_vary(Some("origin, accept"), "Origin"),
        "origin, accept"
    );
    assert_eq!(
        allowed_request_headers("Authorization, content-type, authorization"),
        "authorization, content-type"
    );
    assert_eq!(allowed_request_headers("bad name, ok"), "ok");
    assert_eq!(
        allowed_request_headers("bad\r\nname, x-stainless-lang"),
        "x-stainless-lang"
    );
    assert_eq!(allowed_request_headers(""), CORS_DEFAULT_ALLOWED_HEADERS);
    let mut headers = http::HeaderMap::new();
    headers.insert("origin", "https://app.example.com".parse().unwrap());
    headers.insert(
        "access-control-request-headers",
        "authorization, x-stainless-lang".parse().unwrap(),
    );
    let preflight = preflight_headers(&origins, &headers).unwrap();
    let map: std::collections::HashMap<_, _> = preflight.into_iter().collect();
    assert_eq!(
        map.get("access-control-allow-methods").map(String::as_str),
        Some(CORS_ALLOWED_METHODS)
    );
    assert_eq!(
        map.get("access-control-allow-headers").map(String::as_str),
        Some("authorization, x-stainless-lang")
    );
    assert_eq!(
        map.get("access-control-max-age").map(String::as_str),
        Some("600")
    );
    let mut response_headers = http::HeaderMap::new();
    response_headers.insert("vary", "Accept-Encoding".parse().unwrap());
    apply_cors_response_headers(&origins, &headers, &mut response_headers);
    assert_eq!(
        response_headers.get("access-control-allow-origin").unwrap(),
        "https://app.example.com"
    );
    assert_eq!(
        response_headers.get("vary").unwrap(),
        "Accept-Encoding, Origin"
    );
    assert!(response_headers
        .get("access-control-expose-headers")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("x-opencode-router-request-id"));
}

#[test]
fn ssrf_guard_literal_and_resolved() {
    use ssrf::*;
    assert!(assert_public_provider_url("http://localhost:1234/v1", false).is_err());
    assert!(assert_public_provider_url("http://localhost.:1234/v1", false).is_err());
    assert!(assert_public_provider_url("http://foo.localhost/v1", false).is_err());
    assert!(assert_public_provider_url("http://127.0.0.1/v1", false).is_err());
    assert!(assert_public_provider_url("http://10.0.0.1/v1", false).is_err());
    assert!(assert_public_provider_url("http://172.16.5.1/v1", false).is_err());
    assert!(assert_public_provider_url("http://192.168.1.1/v1", false).is_err());
    assert!(assert_public_provider_url("http://169.254.169.254/latest", false).is_err());
    assert!(assert_public_provider_url("http://100.64.0.1/v1", false).is_err());
    assert!(assert_public_provider_url("http://[::1]/v1", false).is_err());
    assert!(assert_public_provider_url("http://[::ffff:127.0.0.1]/v1", false).is_err());
    assert!(assert_public_provider_url("http://[fe80::1]/v1", false).is_err());
    assert!(assert_public_provider_url("http://[fc00::1]/v1", false).is_err());
    assert!(assert_public_provider_url("https://api.openai.com/v1", false).is_ok());
    assert!(assert_public_provider_url("https://8.8.8.8/v1", false).is_ok());
    assert!(assert_public_provider_url("not a url", false).is_err());
    assert!(assert_public_provider_url("not a url", true).is_err());
    assert!(assert_public_provider_url("http://127.0.0.1/v1", true).is_ok());
    assert!(check_resolved_addresses(
        [1, 2, 3, 4]
            .iter()
            .map(|n| std::net::IpAddr::V4(std::net::Ipv4Addr::new(8, 8, 8, *n as u8)))
            .collect(),
        false
    )
    .is_ok());
    assert!(check_resolved_addresses(vec!["10.0.0.1".parse().unwrap()], false).is_err());
    assert!(check_resolved_addresses(vec!["10.0.0.1".parse().unwrap()], true).is_ok());
    assert!(check_resolved_addresses(vec![], false).is_ok());
}

#[test]
fn auth_extract_headers() {
    use auth::extract_api_key;
    let mut headers = http::HeaderMap::new();
    headers.insert("authorization", "Bearer okr-abc".parse().unwrap());
    assert_eq!(extract_api_key(&headers).as_deref(), Some("okr-abc"));
    let mut headers = http::HeaderMap::new();
    headers.insert("authorization", "Bearer   okr-abc  ".parse().unwrap());
    assert_eq!(extract_api_key(&headers).as_deref(), Some("okr-abc"));
    let mut headers = http::HeaderMap::new();
    headers.insert("authorization", "Basic abc".parse().unwrap());
    assert_eq!(extract_api_key(&headers), None);
    let mut headers = http::HeaderMap::new();
    headers.insert("authorization", "Basic abc".parse().unwrap());
    headers.insert("x-api-key", "  okr-xyz ".parse().unwrap());
    assert_eq!(extract_api_key(&headers).as_deref(), Some("okr-xyz"));
    let mut headers = http::HeaderMap::new();
    headers.insert("x-api-key", "okr-xyz".parse().unwrap());
    assert_eq!(extract_api_key(&headers).as_deref(), Some("okr-xyz"));
    assert_eq!(extract_api_key(&http::HeaderMap::new()), None);
}

#[test]
fn usage_accounting_shapes() {
    use serde_json::json;
    use usage::*;
    let chat = usage_from_payload(Some(
        &json!({"prompt_tokens":10,"completion_tokens":5,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":3},"completion_tokens_details":{"reasoning_tokens":2}}),
    ));
    assert_eq!(chat.input_tokens, Some(10));
    assert_eq!(chat.output_tokens, Some(5));
    assert_eq!(chat.total_tokens, Some(15));
    assert_eq!(chat.cached_tokens, Some(3));
    assert_eq!(chat.reasoning_tokens, Some(2));
    let anthropic = usage_from_payload(Some(
        &json!({"input_tokens":4,"output_tokens":6,"cache_read_input_tokens":2,"cache_creation_input_tokens":3}),
    ));
    assert_eq!(anthropic.cached_tokens, Some(5));
    let merged = merge_usage(okr_core::types::Usage::default(), &anthropic);
    assert_eq!(merged.total_tokens, 10);
    let responses = extract_usage_from_json(Some(
        &json!({"response":{"usage":{"input_tokens":7,"output_tokens":8}}}),
    ));
    assert_eq!(responses.input_tokens, Some(7));
    let nested = extract_usage_from_frame(Some(
        "{\"message\":{\"usage\":{\"input_tokens\":2,\"output_tokens\":3}}}",
    ));
    assert_eq!(nested.input_tokens, Some(2));
    assert_eq!(
        extract_usage_from_frame(Some("[DONE]")),
        UsagePatch::default()
    );
    let mut base = okr_core::types::Usage {
        input_tokens: 2,
        output_tokens: 3,
        total_tokens: 5,
        ..Default::default()
    };
    base = merge_usage(
        base,
        &UsagePatch {
            input_tokens: Some(9),
            ..Default::default()
        },
    );
    assert_eq!(base.total_tokens, 12);
}

#[test]
fn upstream_helpers() {
    use upstream::*;
    assert_eq!(
        join_url("http://host/v1", "/chat/completions"),
        "http://host/v1/chat/completions"
    );
    assert_eq!(
        join_url("http://host/v1/", "chat/completions"),
        "http://host/v1/chat/completions"
    );
    assert_eq!(
        join_url("http://host/v1?foo=1", "/chat/completions"),
        "http://host/v1/chat/completions?foo=1"
    );
    assert_eq!(
        join_url("http://host/v1?foo=1", "/messages?beta=true"),
        "http://host/v1/messages?beta=true&foo=1"
    );
    assert_eq!(join_url("http://host/v1#frag", "/x"), "http://host/v1/x");
    assert_eq!(sanitize_credential("sk-a\r\nb\0"), "sk-ab");
    assert!(!is_valid_header_value("sk-\u{1}"));
    assert_eq!(sanitize_header_value("a\r\nb\u{7f}é"), "abé");
    assert_eq!(
        redact_url("https://user:pass@host/v1?key=secret#frag"),
        "https://host/v1"
    );
    let parsed = parse_retry_after(Some("120"), 0).unwrap();
    assert_eq!(parsed.ms, 120_000);
    assert!(!parsed.capped);
    let capped = parse_retry_after(Some("999999"), 0).unwrap();
    assert_eq!(capped.ms, MAX_RETRY_AFTER_MS);
    assert!(capped.capped);
    let date = parse_retry_after(
        Some("Wed, 21 Oct 2015 07:28:00 GMT"),
        1_445_412_480_000 - 120_000,
    )
    .unwrap();
    assert_eq!(date.ms, 120_000);
    assert!(!date.capped);
    assert_eq!(parse_retry_after(Some(""), 0), None);
    assert_eq!(parse_retry_after(None, 0), None);
    assert_eq!(parse_upstream_response_max_bytes(Some("0")), 0);
    assert_eq!(parse_upstream_response_max_bytes(Some("1024")), 1024);
    assert_eq!(parse_upstream_response_max_bytes(Some("1000")), 0);
    assert_eq!(parse_upstream_response_max_bytes(Some("2000000000")), 0);
    assert_eq!(parse_upstream_response_max_bytes(Some("abc")), 0);
    let json =
        r#"{"error":{"code":"unsupported_parameter","param":"prompt_cache_key","message":"bad"}}"#;
    assert_eq!(
        proxy::unsupported_parameter_name(400, json).as_deref(),
        Some("prompt_cache_key")
    );
    assert_eq!(
        proxy::unsupported_parameter_name(
            400,
            r#"{"code":"unsupported_parameter","message":"prompt_cache_key"}"#
        )
        .as_deref(),
        Some("prompt_cache_key")
    );
    assert_eq!(
        proxy::unsupported_parameter_name(
            400,
            r#"{"error":{"code":"unsupported_parameter","message":"temperature"}}"#
        ),
        None
    );
    assert_eq!(proxy::unsupported_parameter_name(500, json), None);
    assert_eq!(proxy::body_read_failure_status(200, false), 502);
    assert_eq!(proxy::body_read_failure_status(200, true), 504);
    assert_eq!(proxy::body_read_failure_status(500, false), 500);
    assert_eq!(proxy::retry_after_seconds(None, 100), 1);
    assert_eq!(proxy::retry_after_seconds(Some(2_500), 1_000), 2);
    let mut upstream_headers = http::HeaderMap::new();
    upstream_headers.insert("retry-after", "5".parse().unwrap());
    upstream_headers.insert("x-ratelimit-remaining", "10".parse().unwrap());
    upstream_headers.insert("x-stainless-lang", "js".parse().unwrap());
    upstream_headers.insert("content-encoding", "gzip".parse().unwrap());
    upstream_headers.insert("content-type", "text/plain".parse().unwrap());
    let forwarded = forwarded_response_headers(
        &upstream_headers,
        vec![("content-type".into(), "application/json".into())],
    );
    assert_eq!(forwarded.get("retry-after").unwrap(), "5");
    assert_eq!(forwarded.get("x-ratelimit-remaining").unwrap(), "10");
    assert_eq!(forwarded.get("x-stainless-lang").unwrap(), "js");
    assert!(forwarded.get("content-encoding").is_none());
    assert_eq!(forwarded.get("content-type").unwrap(), "application/json");
}

#[test]
fn security_headers_and_csp_hashes() {
    security_headers::remember_inline_script_hashes(
        "<html><script>window.x=1</script><script src=\"/a.js\"></script></html>",
    );
    let headers = security_headers::security_headers();
    let map: std::collections::HashMap<_, _> = headers.into_iter().collect();
    for name in [
        "x-content-type-options",
        "x-frame-options",
        "referrer-policy",
        "permissions-policy",
        "cross-origin-opener-policy",
        "strict-transport-security",
        "content-security-policy",
    ] {
        assert!(map.contains_key(name), "missing {name}");
    }
    assert_eq!(map.get("x-content-type-options").unwrap(), "nosniff");
    let csp = map.get("content-security-policy").unwrap();
    assert!(csp.contains("connect-src 'self'"));
    assert!(csp.contains("'wasm-unsafe-eval'"));
    assert!(csp.contains("'sha256-"));
    security_headers::clear_inline_script_hashes();
}

#[test]
fn model_affinity_ttl_and_sticky() {
    use affinity::*;
    use state::AffinityState;
    let mut affinity = AffinityState::default();
    assert_eq!(learned_model_owner(&affinity, "m", 0), None);
    remember_model_owner(&mut affinity, "m", "p1", 0);
    assert_eq!(
        learned_model_owner(&affinity, "m", 100).as_deref(),
        Some("p1")
    );
    assert_eq!(
        learned_model_owner(&affinity, "m", MODEL_OWNER_AFFINITY_TTL_MS + 1),
        None
    );
    remember_sticky_provider(&mut affinity, "k", "p2", 0);
    assert_eq!(
        learned_sticky_provider(&affinity, "k", 100).as_deref(),
        Some("p2")
    );
    assert_eq!(
        learned_sticky_provider(&affinity, "k", STICKY_AFFINITY_TTL_MS + 1),
        None
    );
    for index in 0..(MODEL_OWNER_AFFINITY_MAX_ENTRIES + 20) {
        remember_model_owner(&mut affinity, &format!("m{index}"), "p", 0);
    }
    assert!(model_affinity_size(&mut affinity, 0) <= MODEL_OWNER_AFFINITY_MAX_ENTRIES);
    reset_model_affinity(&mut affinity);
    assert_eq!(affinity.model_owner.len(), 0);
}

#[test]
fn weighted_rotation_and_health_tiebreak() {
    use rotation::{order_providers, RotationCursor, RotationOptions, RotationStrategy};
    let mut a = provider("a", 0, None, None);
    let mut b = provider("b", 1, None, None);
    a.weight = 2;
    b.weight = 1;
    let providers = vec![a.clone(), b.clone()];
    let mut cursor = RotationCursor::default();
    let mut first_picks = Vec::new();
    for _ in 0..6 {
        let rot = order_providers(
            &providers,
            100,
            RotationStrategy::RoundRobin,
            &RotationOptions::default(),
            &mut cursor,
            || 0.0,
        );
        first_picks.push(rot.candidates[0].id.clone());
    }
    assert_eq!(first_picks, vec!["a", "a", "b", "a", "a", "b"]);
    let random = order_providers(
        &providers,
        100,
        RotationStrategy::Random,
        &RotationOptions::default(),
        &mut RotationCursor::default(),
        || 0.9,
    );
    assert_eq!(random.candidates[0].id, "b");
    assert_eq!(random.candidates.len(), 2);
    let mut heavy = provider("heavy", 5, None, None);
    let mut light = provider("light", 0, None, None);
    heavy.weight = 8;
    heavy.success_count = 1;
    heavy.last_latency_ms = Some(10);
    light.weight = 1;
    light.success_count = 1;
    light.last_latency_ms = Some(1);
    let health = order_providers(
        &[light, heavy],
        100,
        RotationStrategy::Health,
        &RotationOptions::default(),
        &mut RotationCursor::default(),
        || 0.0,
    );
    assert_eq!(health.candidates[0].id, "heavy");
    let priority = order_providers(
        &providers,
        100,
        RotationStrategy::Priority,
        &RotationOptions::default(),
        &mut RotationCursor::default(),
        || 0.0,
    );
    assert_eq!(priority.candidates[0].id, "a");
    assert_eq!(priority.candidates[1].id, "b");
}

#[test]
fn body_limit_zero_falls_back_and_cache_key_shape() {
    use okr_gateway::cache::ResponseCache;
    assert_eq!(proxy::effective_body_limit(0), 128 * 1024 * 1024);
    assert_eq!(proxy::effective_body_limit(4096), 4096);
    let base = ResponseCache::key("POST", "/v1/chat/completions", "m", b"{}");
    let same = ResponseCache::key("POST", "/v1/chat/completions", "m", b"{}");
    let other_model = ResponseCache::key("POST", "/v1/chat/completions", "m2", b"{}");
    let other_body = ResponseCache::key("POST", "/v1/chat/completions", "m", b"{\"a\":1}");
    let other_path = ResponseCache::key("POST", "/v1/messages", "m", b"{}");
    assert_eq!(base, same);
    assert_ne!(base, other_model);
    assert_ne!(base, other_body);
    assert_ne!(base, other_path);
    assert_eq!(base.len(), 64);
}
