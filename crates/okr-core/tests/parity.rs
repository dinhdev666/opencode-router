use okr_core::config::parse_cors_origins;
use okr_core::crypto::{
    hash_api_key, hash_password, hmac_sign, is_valid_scrypt_hash, safe_equal, verify_password,
};
use okr_core::errors::{sanitize_error_message, upstream_error_from, ApiError, ErrorType};
use okr_core::models::{
    extract_models, parse_model_capabilities_strict, parse_model_reasoning_strict, resolve_effort,
};
use okr_core::types::Surface;
use serde_json::json;

#[test]
fn verifies_node_generated_scrypt_hash() {
    let stored =
        "scrypt$16384$8$1$AAECAwQFBgcICQoLDA0ODw$MZjCR_G8_alZzzp_3quw57IvfrGkUHWKQ6mH4qObwOM";
    assert!(is_valid_scrypt_hash(stored));
    assert!(verify_password("test-password", stored));
    assert!(!verify_password("wrong", stored));
}

#[test]
fn rejects_out_of_band_or_malformed_scrypt_hashes() {
    assert!(!verify_password(
        "test-password",
        "scrypt$16384$8$1$c2FsdA$"
    ));
    assert!(!verify_password(
        "test-password",
        "scrypt$32768$8$1$AAECAwQFBgcICQoLDA0ODw$MZjCR_G8_alZzzp_3quw57IvfrGkUHWKQ6mH4qObwOM"
    ));
    assert!(!verify_password(
        "test-password",
        "scrypt$1000$8$1$AAECAwQFBgcICQoLDA0ODw$MZjCR_G8_alZzzp_3quw57IvfrGkUHWKQ6mH4qObwOM"
    ));
    assert!(!is_valid_scrypt_hash("not-a-hash"));
}

#[test]
fn round_trips_new_password_hash() {
    let hash = hash_password("s3cret-pass");
    assert!(hash.starts_with("scrypt$16384$8$1$"));
    assert!(verify_password("s3cret-pass", &hash));
    assert!(!verify_password("nope", &hash));
}

#[test]
fn matches_node_api_key_hash_hmac_and_safe_equal() {
    assert_eq!(
        hash_api_key("okr-0123456789abcdef0123456789abcdef"),
        "0356402d5dda1f31892ab26a983d250b73acdbe1190478ba99f07d2d1544ecc6"
    );
    assert_eq!(
        hmac_sign("router-secret", "sid123.1700000000"),
        "OyfYR8NAW_qQwU0rpMXASOjs3WMW9x3qaKVSbRWBPtI"
    );
    assert!(safe_equal("same", "same"));
    assert!(!safe_equal("same", "diff"));
}

#[test]
fn error_envelopes_match_surfaces() {
    let err = ApiError::invalid_request("bad model", Some("model_not_found".into()));
    assert_eq!(err.status, 400);
    let openai = err.to_json(Surface::Chat);
    assert_eq!(openai["error"]["message"], "bad model");
    assert_eq!(openai["error"]["code"], "model_not_found");
    let anthropic = err.to_json(Surface::Messages);
    assert_eq!(anthropic["type"], "error");
    assert_eq!(anthropic["error"]["type"], "invalid_request_error");
    let not_found = ApiError::not_found("missing", None);
    assert_eq!(
        not_found.to_json(Surface::Responses)["error"]["type"],
        "invalid_request_error"
    );
}

#[test]
fn scrubs_provider_secrets_and_maps_upstream_errors() {
    let secrets = vec!["sk-supersecret".to_string()];
    let scrubbed =
        sanitize_error_message("Authorization: Bearer abcdef key sk-supersecret", &secrets);
    assert!(!scrubbed.contains("sk-supersecret"));
    assert!(!scrubbed.contains("abcdef"));
    let err = upstream_error_from(
        429,
        r#"{"error":{"message":"slow down sk-abcdef1234","type":"rate_limit_error","code":"rate"}}"#,
        "p",
        &secrets,
    );
    assert_eq!(err.status, 429);
    assert_eq!(err.error_type, ErrorType::RateLimitError);
    assert_eq!(err.code.as_deref(), Some("rate"));
    assert!(!err.message.contains("sk-abcdef1234"));
}

#[test]
fn parses_cors_and_model_metadata_like_ts() {
    assert_eq!(
        parse_cors_origins(Some("https://app.example.com, http://localhost:3000")).unwrap(),
        vec!["https://app.example.com", "http://localhost:3000"]
    );
    assert!(parse_cors_origins(Some("*")).is_err());
    assert!(parse_cors_origins(Some("https://app.example.com/")).is_err());
    let caps =
        parse_model_capabilities_strict(Some(&json!({"tools": false, "input": ["text", "text"]})))
            .unwrap();
    assert!(!caps.tools);
    assert_eq!(caps.input, vec!["text"]);
    let reasoning = parse_model_reasoning_strict(Some(
        &json!({"efforts": ["low", "high"], "defaultEffort": "low"}),
    ))
    .unwrap();
    assert!(reasoning.supported);
    assert_eq!(reasoning.default_effort.as_deref(), Some("low"));
    assert!(parse_model_reasoning_strict(Some(
        &json!({"efforts": ["low"], "defaultEffort": "high"})
    ))
    .is_err());
}

#[test]
fn normalizes_catalog_and_resolves_effort() {
    let models = extract_models(&json!({"data": [
        {"id": " a/b ", "name": " Model ", "context_length": "128", "reasoning": {"efforts": ["low", "high"]}},
        {"id": "bad\u{0001}id"},
        {"model": "c"}
    ]}));
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "a/b");
    assert_eq!(models[0].context_length, Some(128));
    let supported = vec!["low".to_string(), "high".to_string()];
    assert_eq!(
        resolve_effort(Some("xhigh"), &supported, None).as_deref(),
        Some("high")
    );
    assert_eq!(
        resolve_effort(Some("unknown"), &supported, Some("low")).as_deref(),
        Some("low")
    );
    assert_eq!(
        resolve_effort(None, &["medium".to_string()], None).as_deref(),
        Some("medium")
    );
}
