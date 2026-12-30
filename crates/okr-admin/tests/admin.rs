use axum::body::Body;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use okr_admin::session::{
    build_session_cookie, create_session, parse_session_cookie, resolve_session_with_cookie,
    sign_session,
};
use okr_admin::transfer::{
    build_snapshot, decrypt_snapshot_envelope, encrypt_snapshot_json, parse_snapshot,
};
use okr_admin::util::{
    assert_public_provider_url, csv_escape, http_base_url, is_blocked_address,
    key_allowed_cidrs_from, key_allowed_models_from, key_allowed_surfaces_from,
    key_expires_at_from, key_name_from, mask_api_key, provider_headers_from, validate_setting,
};
use okr_admin::{admin_router, metrics_router, AdminState};
use okr_core::config::{AppConfig, TrustProxySetting};
use okr_core::types::now_ms;
use okr_db::Repo;
use serde_json::{json, Value};
use tower::ServiceExt;

fn config() -> AppConfig {
    AppConfig {
        host: "127.0.0.1".to_string(),
        port: 0,
        data_dir: "/tmp/okr-admin-test".to_string(),
        db_path: "/tmp/okr-admin-test.db".to_string(),
        log_level: "error".to_string(),
        body_limit: 128 * 1024 * 1024,
        default_dashboard_password: "123456".to_string(),
        secret: String::new(),
        session_ttl_ms: 7 * 24 * 60 * 60 * 1000,
        web_dist_dir: "web/dist".to_string(),
        public_url: None,
        trust_proxy: TrustProxySetting::Bool(false),
        provider_allow_private_hosts: true,
        gateway_cors_origins: Vec::new(),
        metrics_token: None,
    }
}

fn state_with(config: AppConfig) -> AdminState {
    let repo = Repo::open_in_memory().expect("in-memory db");
    repo.set_secret("test-secret");
    AdminState::new(config, repo)
}

fn state() -> AdminState {
    state_with(config())
}

async fn raw_call(
    state: &AdminState,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Value>,
) -> (StatusCode, HeaderMap, String) {
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let request = builder
        .body(
            body.map(|v| Body::from(v.to_string()))
                .unwrap_or_else(Body::empty),
        )
        .expect("request");
    let response = admin_router(state.clone())
        .oneshot(request)
        .await
        .expect("response");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("body");
    (
        status,
        headers,
        String::from_utf8_lossy(&bytes).into_owned(),
    )
}

fn cookie_from(headers: &HeaderMap) -> String {
    headers
        .get("set-cookie")
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(';').next().unwrap_or("").to_string())
        .unwrap_or_default()
}

async fn login(state: &AdminState) -> String {
    let (status, headers, body) = raw_call(
        state,
        Method::POST,
        "/admin/api/login",
        &[],
        Some(json!({ "password": "123456" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "login failed: {body}");
    cookie_from(&headers)
}

fn json_of(body: &str) -> Value {
    serde_json::from_str(body).expect("valid json")
}

async fn metrics_call(
    state: AdminState,
    headers: Vec<(&'static str, &'static str)>,
) -> (StatusCode, HeaderMap, String) {
    let mut builder = Request::builder().method(Method::GET).uri("/metrics");
    for (k, v) in headers {
        builder = builder.header(k, v);
    }
    let response = metrics_router(state)
        .oneshot(builder.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    (
        status,
        headers,
        String::from_utf8_lossy(&bytes).into_owned(),
    )
}

/// Minimal one-shot-per-connection HTTP server for webhook and provider-probe tests.
async fn spawn_http_server(
    status: u16,
    response_body: &'static str,
) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind test server");
    let addr = listener.local_addr().expect("local addr");
    let captured = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let captured_clone = captured.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let captured = captured_clone.clone();
            tokio::spawn(async move {
                let mut data = Vec::new();
                let mut buf = [0u8; 4096];
                loop {
                    let read = match socket.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    data.extend_from_slice(&buf[..read]);
                    if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&data[..pos]).to_string();
                        let content_length = head
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if data.len() >= pos + 4 + content_length {
                            let body =
                                String::from_utf8_lossy(&data[pos + 4..pos + 4 + content_length])
                                    .to_string();
                            captured
                                .lock()
                                .unwrap()
                                .push(format!("{head}\r\n\r\n{body}"));
                            break;
                        }
                    }
                }
                let response = format!(
                    "HTTP/1.1 {status} TEST\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{response_body}",
                    response_body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });
    (format!("http://{addr}"), captured)
}

fn request_log_row(ok: bool) -> okr_core::types::RequestLogRow {
    okr_core::types::RequestLogRow {
        id: format!("log-{}", now_ms()),
        ts: now_ms(),
        key_id: None,
        key_name: None,
        provider_id: None,
        provider_name: None,
        model: None,
        surface: okr_core::types::Surface::Chat,
        stream: false,
        status: if ok { 200 } else { 502 },
        ok,
        error_code: None,
        error_message: None,
        latency_ms: None,
        ttfb_ms: None,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        reasoning_tokens: 0,
        cached_tokens: 0,
        attempts: 1,
        client_ip: None,
        user_agent: None,
        upstream_request_id: None,
    }
}

#[tokio::test]
async fn session_cookie_signs_verifies_and_rejects_tampering() {
    let state = state();
    let info = okr_admin::util::RequestInfo {
        ip: Some("127.0.0.1".to_string()),
        protocol: "http".to_string(),
        user_agent: Some("test-agent".to_string()),
        session: None,
    };
    let session = create_session(&state, &info).expect("session");
    let cookie = build_session_cookie(&state.repo.secret(), &session.id, session.expires_at);
    let parsed = parse_session_cookie(Some(&cookie)).expect("payload");
    assert_eq!(parsed.sid, session.id);
    assert_eq!(parsed.expires_at, session.expires_at);
    assert_eq!(
        parsed.signature,
        sign_session(&state.repo.secret(), &session.id, session.expires_at)
    );
    assert!(resolve_session_with_cookie(&state, Some(&cookie)).is_some());
    let tampered = format!("{cookie}x");
    assert!(resolve_session_with_cookie(&state, Some(&tampered)).is_none());
    assert!(resolve_session_with_cookie(&state, Some("a.b.c")).is_none());
    // Expired in-cookie deadline is rejected before any DB lookup.
    let expired = build_session_cookie(&state.repo.secret(), &session.id, now_ms() - 1);
    assert!(resolve_session_with_cookie(&state, Some(&expired)).is_none());
}

#[test]
fn validates_settings_like_the_ts_table() {
    let state = state();
    let validate = |key: &str, value: Value| validate_setting(&state, key, Some(&value));
    assert_eq!(
        validate("auto_sync_models", json!("yes")).unwrap(),
        Some("true".to_string())
    );
    assert_eq!(
        validate("auto_sync_models", json!("lol"))
            .unwrap_err()
            .status,
        400
    );
    assert_eq!(
        validate("max_retries", json!("5")).unwrap(),
        Some("5".to_string())
    );
    assert!(validate("max_retries", json!(1.5)).is_err());
    assert!(validate("max_retries", json!("1e2")).is_err());
    assert!(validate("max_retries", json!("0")).is_err());
    assert!(validate("max_retries", json!("11")).is_err());
    assert_eq!(
        validate("upstream_response_max_bytes", json!("0")).unwrap(),
        Some("0".to_string())
    );
    assert_eq!(
        validate("upstream_response_max_bytes", json!("1024")).unwrap(),
        Some("1024".to_string())
    );
    assert!(validate("upstream_response_max_bytes", json!("1023")).is_err());
    assert!(validate("stream_idle_timeout_ms", json!(999)).is_err());
    assert!(validate("stream_idle_timeout_ms", json!(1000)).is_ok());
    assert!(validate("audit_retention_days", json!("0")).is_err());
    assert!(validate("rotation_strategy", json!("custom")).is_err());
    assert_eq!(
        validate("rotation_strategy", json!("priority")).unwrap(),
        Some("priority".to_string())
    );
    assert!(validate("upstream_user_agent", json!("ok\r\nX: 1")).is_err());
    assert!(validate("upstream_user_agent", json!("caf\u{e9}")).is_err());
    assert!(validate("alert_min_severity", json!("debug")).is_err());
    assert!(validate("alert_webhook_url", json!("http://127.0.0.1/hook")).is_err());
    assert_eq!(
        validate("response_cache_enabled", json!("yes")).unwrap(),
        Some("true".to_string())
    );
    assert!(validate("response_cache_ttl_ms", json!("999")).is_err());
    assert_eq!(
        validate("response_cache_ttl_ms", json!("1000")).unwrap(),
        Some("1000".to_string())
    );
    assert!(validate("response_cache_max_entries", json!("0")).is_err());
    assert!(validate("response_cache_max_entries", json!("10001")).is_err());
    assert_eq!(
        validate("auto_backup_enabled", json!(false)).unwrap(),
        Some("false".to_string())
    );
    assert!(validate("backup_interval_ms", json!("59999")).is_err());
    assert_eq!(
        validate("backup_interval_ms", json!("60000")).unwrap(),
        Some("60000".to_string())
    );
    assert!(validate("backup_keep", json!("0")).is_err());
    assert!(validate("backup_keep", json!("101")).is_err());
    assert_eq!(
        validate("backup_keep", json!("14")).unwrap(),
        Some("14".to_string())
    );
    assert_eq!(
        validate("alert_event_quota", json!("off")).unwrap(),
        Some("false".to_string())
    );
    assert_eq!(
        validate("alert_event_rate_limit", json!("1")).unwrap(),
        Some("true".to_string())
    );
    assert!(validate("alert_error_rate_threshold_percent", json!("101")).is_err());
    assert_eq!(
        validate("alert_error_rate_threshold_percent", json!("0")).unwrap(),
        Some("0".to_string())
    );
    assert_eq!(validate("log_store_bodies", json!("1")).unwrap(), None);
    assert_eq!(validate("constructor", json!("x")).unwrap(), None);
}

#[test]
fn provider_headers_reject_hop_by_hop_and_reserved_names() {
    for name in [
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
        "connection",
        "host",
        "content-length",
        "authorization",
        "x-api-key",
    ] {
        let value = json!({ name: "x" });
        assert!(
            provider_headers_from(Some(&value)).is_err(),
            "expected {name} to be rejected"
        );
    }
    let ok = provider_headers_from(Some(&json!({ "X-Custom-Header": "value" }))).unwrap();
    assert_eq!(
        ok.unwrap().get("x-custom-header").map(String::as_str),
        Some("value")
    );
}

#[test]
fn key_cidr_and_surface_validators_normalise_and_reject_bad_values() {
    let cidrs = key_allowed_cidrs_from(
        Some(&json!([
            "10.0.0.1/8",
            "10.0.0.0/8",
            "192.168.1.5",
            "2001:db8::1/32"
        ])),
        "allowedCidrs",
    )
    .unwrap();
    assert_eq!(
        cidrs,
        Some(vec![
            "10.0.0.0/8".to_string(),
            "192.168.1.5/32".to_string(),
            "2001:db8::/32".to_string()
        ])
    );
    assert!(key_allowed_cidrs_from(Some(&json!(["not-a-cidr"])), "allowedCidrs").is_err());
    assert!(key_allowed_cidrs_from(Some(&json!([1])), "allowedCidrs").is_err());
    assert!(key_allowed_cidrs_from(Some(&json!([" "])), "allowedCidrs").is_err());
    let surfaces =
        key_allowed_surfaces_from(Some(&json!(["chat", "models", "chat"])), "allowedSurfaces")
            .unwrap();
    assert_eq!(
        surfaces,
        Some(vec!["chat".to_string(), "models".to_string()])
    );
    assert!(key_allowed_surfaces_from(Some(&json!(["admin"])), "allowedSurfaces").is_err());
    assert!(key_allowed_surfaces_from(Some(&json!([1])), "allowedSurfaces").is_err());
}

#[test]
fn validates_keys_names_and_timestamps() {
    let models = key_allowed_models_from(Some(&json!(["a", "b", "a"])), "allowedModels").unwrap();
    assert_eq!(models, Some(vec!["a".to_string(), "b".to_string()]));
    assert!(key_allowed_models_from(Some(&json!([" "])), "allowedModels").is_err());
    assert!(key_allowed_models_from(Some(&json!([1])), "allowedModels").is_err());
    assert!(key_allowed_models_from(Some(&json!(["x".repeat(201)])), "allowedModels").is_err());
    assert!(key_name_from(Some(&json!("ok")), "name").is_ok());
    assert!(key_name_from(Some(&json!("")), "name").is_err());
    let future = now_ms() + 3_600_000;
    assert_eq!(
        key_expires_at_from(Some(&json!(future)), "expiresAt").unwrap(),
        Some(Some(future))
    );
    assert_eq!(
        key_expires_at_from(Some(&json!(null)), "expiresAt").unwrap(),
        Some(None)
    );
    assert!(key_expires_at_from(Some(&json!(now_ms() - 5)), "expiresAt").is_err());
    assert!(key_expires_at_from(Some(&json!(1.5)), "expiresAt").is_err());
    assert!(key_expires_at_from(Some(&json!("not-a-date")), "expiresAt").is_err());
}

#[test]
fn ssrf_guard_blocks_private_and_tricky_hosts() {
    assert!(assert_public_provider_url("https://api.example.com/v1", false).is_ok());
    for blocked in [
        "http://localhost/",
        "http://localhost./",
        "http://foo.localhost/",
        "http://127.0.0.1/",
        "http://10.0.0.5/",
        "http://172.16.3.2/",
        "http://192.168.1.1/",
        "http://169.254.169.254/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://[fc00::1]/",
        "http://[fe80::1]/",
        "http://100.64.0.1/",
    ] {
        assert!(
            assert_public_provider_url(blocked, false).is_err(),
            "should block {blocked}"
        );
        assert!(
            assert_public_provider_url(blocked, true).is_ok(),
            "allow_private should pass {blocked}"
        );
    }
    assert!(is_blocked_address("127.0.0.1"));
    assert!(!is_blocked_address("8.8.8.8"));
    assert_eq!(
        http_base_url(Some(&json!("https://api.example.com/v1///?a=b/"))).unwrap(),
        "https://api.example.com/v1?a=b/"
    );
    assert!(http_base_url(Some(&json!("ftp://x"))).is_err());
    assert!(http_base_url(Some(&json!("https://u:p@x/v1"))).is_err());
    assert!(http_base_url(Some(&json!("https://x/v1#frag"))).is_err());
    assert_eq!(mask_api_key("sk-1234567890"), "sk...90");
    assert_eq!(mask_api_key("short"), "****");
    assert_eq!(mask_api_key(""), "");
}

#[test]
fn csv_escape_neutralises_formulas_and_quotes() {
    assert_eq!(csv_escape(Some("=SUM(A1)")), "'=SUM(A1)");
    assert_eq!(csv_escape(Some("+1")), "'+1");
    assert_eq!(csv_escape(Some("-1")), "'-1");
    assert_eq!(csv_escape(Some("@cmd")), "'@cmd");
    assert_eq!(csv_escape(Some("a\"b,c")), "\"a\"\"b,c\"");
    assert_eq!(csv_escape(Some("plain")), "plain");
    assert_eq!(csv_escape(None), "");
}

#[test]
fn decrypts_ts_oracle_snapshot_and_roundtrips() {
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/fixtures/snapshot-encrypted.json"
    ))
    .expect("fixture");
    let fixture: Value = serde_json::from_str(&raw).expect("fixture json");
    let password = fixture["password"].as_str().unwrap();
    let envelope = &fixture["envelope"];
    let decrypted = decrypt_snapshot_envelope(envelope, password).expect("decrypt");
    assert_eq!(decrypted, fixture["snapshot"]);
    assert!(decrypt_snapshot_envelope(envelope, "wrong-password").is_err());
    let mut tampered = envelope.clone();
    let data = tampered["data"].as_str().unwrap().to_string();
    let mut bytes = data.into_bytes();
    bytes[0] = if bytes[0] == b'A' { b'B' } else { b'A' };
    tampered["data"] = json!(String::from_utf8(bytes).unwrap());
    assert!(decrypt_snapshot_envelope(&tampered, password).is_err());
    let mut bad_cipher = envelope.clone();
    bad_cipher["cipher"] = json!("aes-128-gcm");
    let err = decrypt_snapshot_envelope(&bad_cipher, password).unwrap_err();
    assert_eq!(err.message, "Unsupported encrypted backup format");
    let encrypted = encrypt_snapshot_json(&fixture["snapshot"], "other-password").expect("encrypt");
    assert_eq!(encrypted["kind"], "opencode-router.settings.encrypted");
    let decrypted_again =
        decrypt_snapshot_envelope(&encrypted, "other-password").expect("decrypt2");
    assert_eq!(decrypted_again, fixture["snapshot"]);
}

#[tokio::test]
async fn auth_guard_csrf_and_brute_force() {
    let state = state();
    let (status, _, body) = raw_call(&state, Method::GET, "/admin/api/bootstrap", &[], None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json_of(&body)["error"]["code"], "unauthorized");

    let (status, _, body) = raw_call(&state, Method::GET, "/admin/api/session", &[], None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_of(&body)["authenticated"], false);

    // Cross-site mutation with a valid session is rejected before any state change.
    let cookie = login(&state).await;
    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        "/admin/api/settings",
        &[
            ("cookie", &cookie),
            ("host", "127.0.0.1"),
            ("origin", "http://evil.example"),
        ],
        Some(json!({ "max_retries": "5" })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(json_of(&body)["error"]["code"], "cross_site_request");
    assert_eq!(
        state.repo.get_setting("max_retries").unwrap().as_deref(),
        Some("3")
    );

    let (status, _, _) = raw_call(
        &state,
        Method::GET,
        "/admin/api/session",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    // 10 failed logins -> 429 for even the correct password with Retry-After.
    for _ in 0..10 {
        let (status, _, _) = raw_call(
            &state,
            Method::POST,
            "/admin/api/login",
            &[],
            Some(json!({ "password": "wrong" })),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }
    let (status, headers, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/login",
        &[],
        Some(json!({ "password": "123456" })),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    let parsed = json_of(&body);
    assert_eq!(parsed["error"]["code"], "too_many_attempts");
    let retry_after = parsed["error"]["retryAfter"].as_i64().unwrap();
    assert!(retry_after >= 1);
    assert_eq!(headers["retry-after"], retry_after.to_string());
}

#[tokio::test]
async fn settings_patch_validate_then_apply_and_audit() {
    let state = state();
    let cookie = login(&state).await;
    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        "/admin/api/settings",
        &[("cookie", &cookie)],
        Some(json!({ "max_retries": "5", "request_timeout_ms": 999 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    assert_eq!(
        state.repo.get_setting("max_retries").unwrap().as_deref(),
        Some("3")
    );

    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        "/admin/api/settings",
        &[("cookie", &cookie)],
        Some(json!({ "max_retries": "5", "audit_retention_days": "30", "nope": "1" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let parsed = json_of(&body);
    assert_eq!(parsed["ignored"], json!(["nope"]));
    assert_eq!(parsed["settings"]["max_retries"], "5");
    assert_eq!(
        state
            .repo
            .get_setting("audit_retention_days")
            .unwrap()
            .as_deref(),
        Some("30")
    );

    let (_, _, audit_body) = raw_call(
        &state,
        Method::GET,
        "/admin/api/audit?action=settings.&limit=10",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    let audit = json_of(&audit_body);
    let entry = audit["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["action"] == "settings.update")
        .expect("audit row");
    assert!(entry["actor"].as_str().unwrap().starts_with("session:"));
    assert!(entry["detail"].as_str().unwrap().contains("ip=127.0.0.1"));
}

#[tokio::test]
async fn providers_models_and_keys_crud() {
    let state = state();
    let cookie = login(&state).await;

    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/providers",
        &[("cookie", &cookie)],
        Some(json!({ "name": "p", "baseUrl": "http://127.0.0.1:1/v1", "apiKey": "sk-secret-123456" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let provider = json_of(&body)["provider"].clone();
    let provider_id = provider["id"].as_str().unwrap().to_string();
    assert_eq!(provider["apiKeyMasked"], "sk...56");
    assert!(provider.get("apiKey").is_none());

    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        &format!("/admin/api/providers/{provider_id}"),
        &[("cookie", &cookie)],
        Some(json!({ "priority": 7, "modelAliases": { "a": "b" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let updated = json_of(&body)["provider"].clone();
    assert_eq!(updated["priority"], 7);
    assert_eq!(updated["modelAliases"]["a"], "b");

    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/models",
        &[("cookie", &cookie)],
        Some(json!({ "id": "openai/gpt", "contextLength": 1000 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(json_of(&body)["model"]["source"], "manual");
    let (status, _, _) = raw_call(
        &state,
        Method::POST,
        "/admin/api/models",
        &[("cookie", &cookie)],
        Some(json!({ "id": "openai/gpt" })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        "/admin/api/models/openai/gpt",
        &[("cookie", &cookie)],
        Some(json!({ "enabled": false, "reasoning": { "efforts": ["low", "high"], "defaultEffort": "low" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let model = json_of(&body)["model"].clone();
    assert_eq!(model["enabled"], false);
    assert_eq!(model["reasoning"]["defaultEffort"], "low");

    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/models/bulk",
        &[("cookie", &cookie)],
        Some(json!({ "action": "enable", "ids": ["openai/gpt"] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(json_of(&body)["updated"], 1);

    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/keys",
        &[("cookie", &cookie)],
        Some(json!({
            "name": "k1",
            "allowedModels": ["m", "m"],
            "rateLimitRpm": 5,
            "allowedCidrs": ["10.0.0.1/8", "10.0.0.0/8", "192.168.1.5"],
            "allowedSurfaces": ["chat", "models", "chat"],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let created = json_of(&body);
    let key_id = created["key"]["id"].as_str().unwrap().to_string();
    assert!(created["plaintext"].as_str().unwrap().starts_with("okr-"));
    assert_eq!(created["key"]["allowedModels"], json!(["m"]));
    assert_eq!(
        created["key"]["allowedCidrs"],
        json!(["10.0.0.0/8", "192.168.1.5/32"])
    );
    assert_eq!(created["key"]["allowedSurfaces"], json!(["chat", "models"]));

    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        &format!("/admin/api/keys/{key_id}"),
        &[("cookie", &cookie)],
        Some(json!({ "allowedCidrs": ["bad-cidr"] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        &format!("/admin/api/keys/{key_id}"),
        &[("cookie", &cookie)],
        Some(json!({ "allowedSurfaces": ["admin"] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        &format!("/admin/api/keys/{key_id}"),
        &[("cookie", &cookie)],
        Some(json!({ "allowedCidrs": ["192.168.0.0/16"], "allowedSurfaces": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let patched = json_of(&body)["key"].clone();
    assert_eq!(patched["allowedCidrs"], json!(["192.168.0.0/16"]));
    assert_eq!(patched["allowedSurfaces"], json!([]));

    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        &format!("/admin/api/keys/{key_id}/revoke"),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(json_of(&body)["key"]["revokedAt"].is_number());
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        &format!("/admin/api/keys/{key_id}/rotate"),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(json_of(&body)["error"]["code"], "key_revoked");
    let (status, _, body) = raw_call(
        &state,
        Method::PATCH,
        &format!("/admin/api/keys/{key_id}"),
        &[("cookie", &cookie)],
        Some(json!({ "enabled": true })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(json_of(&body)["error"]["code"], "key_revoked");

    let (status, _, body) = raw_call(
        &state,
        Method::DELETE,
        "/admin/api/keys/does-not-exist",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json_of(&body)["error"]["code"], "key_not_found");

    // Deleting the provider removes synced models, keeps manual rows, clears sync provider.
    let (status, _, body) = raw_call(
        &state,
        Method::DELETE,
        &format!("/admin/api/providers/{provider_id}"),
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(json_of(&body)["modelsRemoved"], 0);
    assert!(state.repo.get_model("openai/gpt").unwrap().is_some());
}

#[tokio::test]
async fn logs_list_filters_export_and_audit_export() {
    let state = state();
    let cookie = login(&state).await;
    let row = okr_core::types::RequestLogRow {
        id: "log1".to_string(),
        ts: now_ms(),
        key_id: None,
        key_name: Some("k".to_string()),
        provider_id: Some("p1".to_string()),
        provider_name: Some("P".to_string()),
        model: Some("m/x".to_string()),
        surface: okr_core::types::Surface::Chat,
        stream: false,
        status: 200,
        ok: true,
        error_code: None,
        error_message: Some("=1+1".to_string()),
        latency_ms: Some(12),
        ttfb_ms: Some(4),
        input_tokens: 1,
        output_tokens: 2,
        total_tokens: 3,
        reasoning_tokens: 0,
        cached_tokens: 0,
        attempts: 1,
        client_ip: None,
        user_agent: None,
        upstream_request_id: None,
    };
    state.repo.insert_log(&row).unwrap();

    let (status, _, body) = raw_call(
        &state,
        Method::GET,
        "/admin/api/logs?model=x&limit=10",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let parsed = json_of(&body);
    assert_eq!(parsed["total"], 1);
    assert_eq!(parsed["logs"][0]["id"], "log1");

    let (status, _, _) = raw_call(
        &state,
        Method::GET,
        "/admin/api/logs?limit=1&limit=2",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, _) = raw_call(
        &state,
        Method::GET,
        "/admin/api/logs?surface=bogus",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // LIKE metacharacters in the model filter are literal, not wildcards.
    for query in ["model=%25", "model=_"] {
        let (status, _, body) = raw_call(
            &state,
            Method::GET,
            &format!("/admin/api/logs?{query}&limit=50"),
            &[("cookie", &cookie)],
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{query}: {body}");
        assert_eq!(
            json_of(&body)["total"],
            0,
            "{query} must be literal: {body}"
        );
    }

    let (status, _, body) = raw_call(
        &state,
        Method::GET,
        "/admin/api/logs/log1",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let detail = json_of(&body);
    assert_eq!(detail["attempts"][0]["id"], "log1:attempt-1");

    let (status, headers, body) = raw_call(
        &state,
        Method::GET,
        "/admin/api/logs/export?format=csv",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(headers["content-type"]
        .to_str()
        .unwrap()
        .contains("text/csv"));
    assert!(body.contains("'=1+1"));
    assert!(body.starts_with("id,ts,keyId"));

    let (status, headers, body) = raw_call(
        &state,
        Method::GET,
        "/admin/api/logs/export?format=ndjson",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers["content-type"].to_str().unwrap().contains("ndjson"));
    assert!(body.trim().contains("\"id\":\"log1\""));

    state
        .repo
        .audit(
            "session:a",
            "provider.create",
            Some("p1"),
            Some("=SUM(A1:A2)"),
        )
        .unwrap();
    let (status, _, body) = raw_call(
        &state,
        Method::GET,
        "/admin/api/audit/export?format=csv&action=provider.",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.contains("'=SUM(A1:A2)"));
    assert!(body.contains("id,ts,iso,actor,action,target,detail\r\n"));
}

#[tokio::test]
async fn export_import_snapshot_roundtrip_and_validation() {
    let state = state();
    let cookie = login(&state).await;
    let (status, _, _) = raw_call(
        &state,
        Method::POST,
        "/admin/api/providers",
        &[("cookie", &cookie)],
        Some(json!({ "name": "p", "baseUrl": "http://127.0.0.1:1/v1", "apiKey": "sk-secret-123456" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/keys",
        &[("cookie", &cookie)],
        Some(json!({
            "name": "k1",
            "allowedCidrs": ["10.0.0.0/8"],
            "allowedSurfaces": ["chat", "models"],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let key_id = json_of(&body)["key"]["id"].as_str().unwrap().to_string();

    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/export",
        &[("cookie", &cookie)],
        Some(json!({ "password": "123456" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let default_envelope = json_of(&body);
    assert_eq!(
        default_envelope["kind"], "opencode-router.settings.encrypted",
        "encryption must be the default when encrypt is omitted"
    );

    // Explicit encrypt:false keeps the backward-compatible plaintext snapshot.
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/export",
        &[("cookie", &cookie)],
        Some(json!({ "password": "123456", "encrypt": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let snapshot = json_of(&body);
    assert_eq!(snapshot["kind"], "opencode-router.settings");
    assert_eq!(snapshot["version"], 1);
    assert_eq!(snapshot["providers"].as_array().unwrap().len(), 1);
    assert_eq!(snapshot["providers"][0]["apiKey"], "sk-secret-123456");
    assert_eq!(snapshot["apiKeys"][0]["id"], key_id);
    assert_eq!(snapshot["apiKeys"][0]["name"], "k1");
    assert_eq!(
        snapshot["apiKeys"][0]["allowedCidrs"],
        json!(["10.0.0.0/8"])
    );
    assert_eq!(
        snapshot["apiKeys"][0]["allowedSurfaces"],
        json!(["chat", "models"])
    );

    // Encrypted export round-trips through import.
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/export",
        &[("cookie", &cookie)],
        Some(json!({ "password": "123456", "encrypt": true })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let envelope = json_of(&body);
    assert_eq!(envelope["kind"], "opencode-router.settings.encrypted");

    // Wrong password on a plain snapshot import is 401 invalid_password.
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/import",
        &[("cookie", &cookie)],
        Some(json!({ "password": "wrong", "data": snapshot })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json_of(&body)["error"]["code"], "invalid_password");

    // Wrong password on an encrypted envelope is a 400 decrypt failure.
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/import",
        &[("cookie", &cookie)],
        Some(json!({ "password": "wrong", "data": envelope })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json_of(&body)["error"]["code"], "invalid_request");

    // Unknown setting key in snapshot -> 400 and nothing applied.
    let mut bad = snapshot.clone();
    bad["settings"]["log_store_bodies"] = json!("1");
    let (status, _, _) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/import",
        &[("cookie", &cookie)],
        Some(json!({ "password": "123456", "data": bad })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Invalid scrypt hash -> 400.
    let mut bad_hash = snapshot.clone();
    bad_hash["settings"]["dashboard_password_hash"] = json!("scrypt$16384$8$1$c2FsdA$");
    let (status, _, _) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/import",
        &[("cookie", &cookie)],
        Some(json!({ "password": "123456", "data": bad_hash })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/import",
        &[("cookie", &cookie)],
        Some(json!({ "password": "123456", "data": envelope })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let imported = json_of(&body);
    assert_eq!(imported["ok"], true);
    assert_eq!(imported["imported"]["providers"], 1);
    assert_eq!(imported["imported"]["apiKeys"], 1);
    assert_eq!(state.repo.list_providers().unwrap().len(), 1);

    // build_snapshot/parse_snapshot direct round-trip.
    let direct = build_snapshot(&state).unwrap();
    let parsed = parse_snapshot(&state, &direct).unwrap();
    assert_eq!(parsed.providers.len(), 1);
    assert_eq!(parsed.api_keys.len(), 1);
    assert_eq!(parsed.api_keys[0].allowed_cidrs, vec!["10.0.0.0/8"]);
    assert_eq!(
        parsed.api_keys[0].allowed_surfaces,
        vec!["chat".to_string(), "models".to_string()]
    );
}

#[test]
fn metrics_exposition_is_parseable_and_gated() {
    let state = state();
    okr_admin::record_cache_hit_metric(&state);
    let text = okr_admin::render_prometheus_metrics(&state, Some(now_ms())).expect("metrics");
    assert!(text.ends_with('\n'));
    assert!(!text.contains("\n\n"));
    assert!(text.contains("opencode_router_up 1"));
    assert!(text.contains("opencode_router_storage_rows{table=\"request_logs\"} 0"));
    assert!(text.contains("opencode_router_gateway_ready 0"));
    assert!(!text.contains("NaN"));
    assert!(!text.contains("Infinity"));
    assert!(text.contains("opencode_router_response_cache_hits_total 1"));
    let again = okr_admin::render_prometheus_metrics(&state, Some(1_700_000_000_000)).unwrap();
    assert!(again.contains("opencode_router_up 1"));
}

#[tokio::test]
async fn metrics_router_token_gating() {
    let mut cfg = config();
    cfg.metrics_token = Some("metrics-secret-token".to_string());
    let state = state_with(cfg);
    let (status, _, _) = metrics_call(state.clone(), vec![]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, headers, _) =
        metrics_call(state.clone(), vec![("authorization", "Bearer wrong")]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(headers.contains_key("www-authenticate"));
    let (status, headers, body) = metrics_call(
        state.clone(),
        vec![("x-metrics-token", "metrics-secret-token")],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers["content-type"]
        .to_str()
        .unwrap()
        .starts_with("text/plain"));
    assert_eq!(headers["cache-control"], "no-store");
    assert!(body.contains("opencode_router_up 1"));

    let disabled = state_with(config());
    let response = metrics_router(disabled)
        .oneshot(
            Request::builder()
                .uri("/metrics")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

#[test]
fn seed_defaults_prunes_and_migrates_legacy_values() {
    let state = state();
    state.repo.set_setting("log_retention_days", "30").unwrap();
    okr_admin::seed_defaults(&state).expect("seed");
    let hash = state
        .repo
        .get_setting("dashboard_password_hash")
        .unwrap()
        .unwrap_or_default();
    assert!(okr_core::crypto::is_valid_scrypt_hash(&hash));
    assert!(okr_admin::verify_dashboard_password(&state, "123456"));
    assert!(!okr_admin::verify_dashboard_password(&state, "other"));
    // Legacy default "30" was migrated to "3" and audited; marker prevents a second migration.
    assert_eq!(
        state
            .repo
            .get_setting("log_retention_days")
            .unwrap()
            .as_deref(),
        Some("3")
    );
    let audits = state.repo.list_audit(50).unwrap();
    assert!(audits
        .iter()
        .any(|a| a.action == "settings.default.migrated"));
    assert!(state
        .repo
        .get_schema_meta("migration.legacy_default.log_retention_days")
        .unwrap()
        .is_some());
    state.repo.set_setting("log_retention_days", "30").unwrap();
    let migrated = okr_admin::migrate_legacy_defaults(&state).unwrap();
    assert!(migrated.is_empty());
    assert_eq!(
        state
            .repo
            .get_setting("log_retention_days")
            .unwrap()
            .as_deref(),
        Some("30")
    );

    // Prune removes old request logs but respects audit retention and attempts by parent identity.
    state.repo.set_setting("log_retention_days", "3").unwrap();
    let old_ts = now_ms() - 10 * 24 * 60 * 60 * 1000;
    let row = okr_core::types::RequestLogRow {
        id: "old".to_string(),
        ts: old_ts,
        key_id: None,
        key_name: None,
        provider_id: None,
        provider_name: None,
        model: None,
        surface: okr_core::types::Surface::Chat,
        stream: false,
        status: 200,
        ok: true,
        error_code: None,
        error_message: None,
        latency_ms: None,
        ttfb_ms: None,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        reasoning_tokens: 0,
        cached_tokens: 0,
        attempts: 1,
        client_ip: None,
        user_agent: None,
        upstream_request_id: None,
    };
    state.repo.insert_log(&row).unwrap();
    state
        .repo
        .audit("system", "old.action", None, None)
        .unwrap();
    let removed = okr_admin::prune_logs(&state).unwrap();
    assert_eq!(removed, 1);
    assert!(state.repo.get_log("old").unwrap().is_none());
    // Audit default retention is 90 days: the row survives.
    assert!(!state.repo.list_audit(50).unwrap().is_empty());

    let delta = okr_admin::ms_until_next_local_midnight(now_ms());
    assert!((1..=25 * 60 * 60 * 1000).contains(&delta));
}

#[tokio::test]
async fn password_change_enforces_rules_and_revokes_other_sessions() {
    let state = state();
    okr_admin::seed_defaults(&state).unwrap();
    let cookie = login(&state).await;
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/password",
        &[("cookie", &cookie)],
        Some(json!({ "currentPassword": "123456", "newPassword": "short" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    let (status, _, _) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/password",
        &[("cookie", &cookie)],
        Some(json!({ "currentPassword": "wrong", "newPassword": "newpass123" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/settings/password",
        &[("cookie", &cookie)],
        Some(json!({ "currentPassword": "123456", "newPassword": "newpass123" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(json_of(&body)["ok"], true);
    assert!(okr_admin::verify_dashboard_password(&state, "newpass123"));
    assert!(!okr_admin::verify_dashboard_password(&state, "123456"));
}

#[tokio::test]
async fn diagnostics_report_documented_shape() {
    let state = state();
    let cookie = login(&state).await;
    let (status, _, body) = raw_call(
        &state,
        Method::GET,
        "/admin/api/diagnostics",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let report = json_of(&body);
    let ids: Vec<&str> = report["checks"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect();
    assert_eq!(
        ids.join(","),
        "password.default,providers.enabled,keys.active,models.enabled,version.schema,clock.skew,providers.cooldown"
    );
    assert_eq!(report["checks"][0]["status"], "warn");
    assert_eq!(report["scheduler"]["running"], false);
    assert!(report["storage"]["busyTimeoutMs"].as_i64().unwrap() > 0);
    assert_eq!(report["storage"]["logRows"], 0);
    assert_eq!(report["checks"][4]["status"], "ok");
    // Unauthenticated diagnostics is 401.
    let (status, _, _) = raw_call(&state, Method::GET, "/admin/api/diagnostics", &[], None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn events_stream_sends_initial_stats_frame_and_releases_slot() {
    use futures_util::StreamExt;
    let state = state();
    let cookie = login(&state).await;
    let request = Request::builder()
        .method(Method::GET)
        .uri("/admin/api/events")
        .header("cookie", &cookie)
        .body(Body::empty())
        .unwrap();
    let response = admin_router(state.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers()["content-type"]
        .to_str()
        .unwrap()
        .contains("text/event-stream"));
    assert_eq!(okr_admin::active_event_stream_count(&state), 1);
    let mut stream = response.into_body().into_data_stream();
    let first = tokio::time::timeout(std::time::Duration::from_secs(2), stream.next())
        .await
        .expect("initial frame timeout")
        .expect("stream ended")
        .expect("frame");
    let text = String::from_utf8_lossy(&first);
    assert!(text.contains("event: stats"), "first frame: {text}");
    assert!(text.contains("\"requestsLast60s\""));
    drop(stream);
    // The RAII slot is released when the body stream is dropped.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while okr_admin::active_event_stream_count(&state) != 0 && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(okr_admin::active_event_stream_count(&state), 0);
    // Stream cap reaches 32 and answers 503 for the next caller.
    for _ in 0..okr_admin::MAX_EVENTS_STREAMS {
        assert!(okr_admin::acquire_event_stream(&state));
    }
    assert!(!okr_admin::acquire_event_stream(&state));
    let (status, _, body) = raw_call(
        &state,
        Method::GET,
        "/admin/api/events",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json_of(&body)["error"]["code"], "too_many_streams");
    okr_admin::reset_event_streams(&state);
}

#[tokio::test]
async fn alert_delivery_failures_surface_in_test_endpoint_and_audit() {
    let (failing_base, _) = spawn_http_server(500, "fail").await;
    let state = state();
    state
        .repo
        .set_setting("alert_webhook_url", &format!("{failing_base}/hook"))
        .unwrap();
    state
        .repo
        .set_setting("alert_webhook_secret", "secret")
        .unwrap();
    let error = okr_admin::send_test_alert(&state).await.unwrap_err();
    assert_eq!(error.status, 502);
    assert_eq!(error.code, "alert_delivery_failed");

    let cookie = login(&state).await;
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/alerts/test",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY, "{body}");
    assert!(state
        .repo
        .list_audit(50)
        .unwrap()
        .iter()
        .any(|a| a.action == "alerts.test.failed"));

    let (ok_base, captured) = spawn_http_server(200, "ok").await;
    state
        .repo
        .set_setting("alert_webhook_url", &format!("{ok_base}/hook"))
        .unwrap();
    let (status, _, body) = raw_call(
        &state,
        Method::POST,
        "/admin/api/alerts/test",
        &[("cookie", &cookie)],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert!(state
        .repo
        .list_audit(50)
        .unwrap()
        .iter()
        .any(|a| a.action == "alerts.test"));
    let requests = captured.lock().unwrap().clone();
    assert_eq!(requests.len(), 1);
    let lower = requests[0].to_ascii_lowercase();
    assert!(lower.contains("x-opencode-router-signature: sha256="));
    assert!(requests[0].contains("\"type\":\"test\""));
}

#[tokio::test]
async fn alert_events_respect_gates_and_error_rate_threshold() {
    let (base, captured) = spawn_http_server(200, "ok").await;
    let state = state();
    state
        .repo
        .set_setting("alert_webhook_url", &format!("{base}/hook"))
        .unwrap();
    okr_admin::reset_alerts_for_tests(&state);

    state
        .repo
        .set_setting("alert_event_quota", "false")
        .unwrap();
    okr_admin::notify_key_quota_exhausted(&state, "k1", "Key One", "day", 60);
    assert!(state.alerts.lock().unwrap().recent.is_empty());
    state.repo.set_setting("alert_event_quota", "true").unwrap();
    okr_admin::notify_key_quota_exhausted(&state, "k1", "Key One", "day", 60);
    assert!(state
        .alerts
        .lock()
        .unwrap()
        .recent
        .contains_key("key.quota.exhausted:k1:day"));
    // Same event within the 60s dedupe window is dropped.
    let before = state.alerts.lock().unwrap().recent.len();
    okr_admin::notify_key_quota_exhausted(&state, "k1", "Key One", "day", 60);
    assert_eq!(state.alerts.lock().unwrap().recent.len(), before);

    state
        .repo
        .set_setting("alert_event_rate_limit", "false")
        .unwrap();
    okr_admin::notify_key_rate_limited(&state, "k1", "Key One", 10);
    assert!(!state
        .alerts
        .lock()
        .unwrap()
        .recent
        .contains_key("key.rate_limited:k1"));
    state
        .repo
        .set_setting("alert_event_rate_limit", "true")
        .unwrap();
    okr_admin::notify_key_rate_limited(&state, "k1", "Key One", 10);
    okr_admin::notify_provider_rate_limited(&state, "p1", "Provider One", 429);
    assert!(state
        .alerts
        .lock()
        .unwrap()
        .recent
        .contains_key("key.rate_limited:k1"));
    assert!(state
        .alerts
        .lock()
        .unwrap()
        .recent
        .contains_key("provider.rate_limited:p1:429"));

    // Error-rate alerting is disabled at threshold 0 and fires above the threshold.
    okr_admin::reset_alerts_for_tests(&state);
    state
        .repo
        .set_setting("alert_error_rate_threshold_percent", "0")
        .unwrap();
    okr_admin::observe_request(&state, &request_log_row(false));
    assert!(state.alerts.lock().unwrap().recent.is_empty());
    state
        .repo
        .set_setting("alert_error_rate_threshold_percent", "50")
        .unwrap();
    okr_admin::observe_request(&state, &request_log_row(true));
    assert!(state.alerts.lock().unwrap().recent.is_empty());
    okr_admin::observe_request(&state, &request_log_row(false));
    okr_admin::observe_request(&state, &request_log_row(false));
    assert!(state
        .alerts
        .lock()
        .unwrap()
        .recent
        .contains_key("request.error_rate"));

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while captured.lock().unwrap().len() < 4 && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let requests = captured.lock().unwrap().clone();
    assert!(requests
        .iter()
        .any(|r| r.contains("\"type\":\"key.quota.exhausted\"") && r.contains("\"keyId\":\"k1\"")));
    assert!(requests
        .iter()
        .any(|r| r.contains("\"type\":\"request.error_rate\"")
            && r.contains("\"thresholdPercent\":50")));
}

#[tokio::test]
async fn alert_delivery_uses_resolved_ssrf_guard() {
    let (base, _) = spawn_http_server(200, "ok").await;
    let state = state();
    state
        .repo
        .set_setting("alert_webhook_url", &format!("{base}/hook"))
        .unwrap();
    assert!(okr_admin::send_test_alert(&state).await.is_ok());

    let mut cfg = config();
    cfg.provider_allow_private_hosts = false;
    let strict = state_with(cfg);
    strict
        .repo
        .set_setting("alert_webhook_url", &format!("{base}/hook"))
        .unwrap();
    let error = okr_admin::send_test_alert(&strict).await.unwrap_err();
    assert_eq!(error.status, 400);
    assert!(
        okr_admin::util::assert_public_provider_url_resolved("http://127.0.0.1/hook", false)
            .await
            .is_err()
    );
    assert!(
        okr_admin::util::assert_public_provider_url_resolved("http://127.0.0.1/hook", true)
            .await
            .is_ok()
    );
    let cookie = login(&strict).await;
    let (status, _, _) = raw_call(
        &strict,
        Method::PATCH,
        "/admin/api/settings",
        &[("cookie", &cookie)],
        Some(json!({ "alert_webhook_url": "http://127.0.0.1/hook" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[test]
fn transfer_password_limiter_reservation_is_atomic() {
    use std::sync::{Arc, Barrier};
    let state = state();
    okr_admin::transfer::reset_transfer_attempts(&state);
    let burst = 24;
    let barrier = Arc::new(Barrier::new(burst));
    let mut handles = Vec::new();
    for _ in 0..burst {
        let state = state.clone();
        let barrier = barrier.clone();
        handles.push(std::thread::spawn(move || {
            barrier.wait();
            okr_admin::transfer::reserve_password_attempt(
                &state,
                Some("sess-1"),
                "settings.export",
                None,
            )
            .is_ok()
        }));
    }
    let mut allowed = 0;
    for handle in handles {
        if handle.join().unwrap() {
            allowed += 1;
        }
    }
    assert_eq!(allowed, okr_admin::TRANSFER_MAX_ATTEMPTS as usize);
}

#[tokio::test]
async fn scheduler_recovery_probe_records_health_metadata() {
    let (base, _) = spawn_http_server(200, r#"{"data":[{"id":"m1"}]}"#).await;
    let state = state();
    let created = state
        .repo
        .create_provider(&okr_db::NewProvider::new(
            "p",
            format!("{base}/v1"),
            "sk-test",
        ))
        .unwrap();
    state
        .repo
        .record_provider_failure(&created.id, Some(429), "rate limited", 0)
        .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    okr_admin::scheduler::recover_cooldowns_once(&state).await;
    let after = state.repo.get_provider(&created.id).unwrap().unwrap();
    assert!(after.success_count >= 1, "success_count not incremented");
    assert!(after.last_latency_ms.is_some());
    assert!(after.last_checked_at.is_some());
    assert_eq!(after.cooldown_until, None);
    assert_eq!(after.status, okr_core::types::ProviderStatus::Ok);
    let status = okr_admin::get_scheduler_status(&state);
    assert!(status.last_recovery_at.is_some());
    assert_eq!(status.last_backup_at, None);
}

#[tokio::test]
async fn scheduled_backup_writes_verified_copy_and_audits() {
    let dir = std::env::temp_dir().join(format!("okr-admin-backup-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    let db_path = dir.join("router.db");
    let data_dir = dir.join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    let mut cfg = config();
    cfg.db_path = db_path.to_string_lossy().to_string();
    cfg.data_dir = data_dir.to_string_lossy().to_string();
    let repo = okr_db::Repo::open_paths(&db_path, &data_dir, "test-secret").unwrap();
    let state = AdminState::new(cfg, repo);
    state
        .repo
        .set_setting("auto_backup_enabled", "true")
        .unwrap();
    okr_admin::scheduler::run_backup_tick(&state).await;
    let status = okr_admin::get_scheduler_status(&state);
    assert!(status.last_backup_at.is_some());
    assert_eq!(status.last_backup_error, None);
    let backups: Vec<_> = std::fs::read_dir(data_dir.join("backups"))
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".db"))
        .collect();
    assert_eq!(backups.len(), 1);
    assert!(state
        .repo
        .list_audit(50)
        .unwrap()
        .iter()
        .any(|a| a.action == "settings.backup"));

    let mut missing_cfg = state.config().clone();
    missing_cfg.db_path = dir.join("missing.db").to_string_lossy().to_string();
    let failing = AdminState::new(missing_cfg, okr_db::Repo::open_in_memory().unwrap());
    failing
        .repo
        .set_setting("auto_backup_enabled", "true")
        .unwrap();
    okr_admin::scheduler::run_backup_tick(&failing).await;
    let status = okr_admin::get_scheduler_status(&failing);
    assert!(status.last_backup_error.is_some());
    assert!(failing
        .repo
        .list_audit(50)
        .unwrap()
        .iter()
        .any(|a| a.action == "settings.backup"
            && a.detail.as_deref().unwrap_or_default().contains("failed")));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn diagnostics_warns_when_a_required_table_is_missing() {
    let state = state();
    let report = okr_admin::build_diagnostics(&state);
    assert_eq!(report.checks[4].id, "version.schema");
    assert_eq!(report.checks[4].status, "ok");
    state
        .repo
        .execute_batch("DROP TABLE api_key_usage")
        .unwrap();
    let report = okr_admin::build_diagnostics(&state);
    assert_eq!(report.checks[4].status, "warn");
    assert!(report.checks[4].detail.contains("api_key_usage"));
}
