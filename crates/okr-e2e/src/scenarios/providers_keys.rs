//! Providers, models and API keys: CRUD, sync, limits, allowlists and SSRF guard.

use serde_json::json;

use crate::harness::{Harness, DEAD_UPSTREAM, MOCK_KEY, MODEL, PLAIN_MODEL};
use crate::http::{BoxError, Res};
use crate::report::Reporter;

fn code(body: &serde_json::Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

pub async fn run(h: &Harness, r: &mut Reporter) {
    r.check("create provider (primary → mockA)", || async {
        let body = h
            .post(
                "/providers",
                json!({
                    "id": "primary",
                    "name": "Mock A",
                    "baseUrl": h.mock_a_url(),
                    "apiKey": MOCK_KEY,
                    "enabled": true,
                    "priority": 10
                }),
            )
            .await?;
        crate::http::require(
            body["provider"]["id"] == "primary",
            "unexpected provider id",
        )?;
        Ok::<_, BoxError>("primary created".to_string())
    })
    .await;

    r.check("provider test connection reports models", || async {
        let body = h.post("/providers/primary/test", json!({})).await?;
        crate::http::require(body["ok"] == true, format!("test failed: {body}"))?;
        crate::http::require(
            body["models"] == 3,
            format!("expected 3 models, got {}", body["models"]),
        )?;
        crate::http::require(body["latencyMs"].is_number(), "latencyMs missing")?;
        Ok::<_, BoxError>(format!("ok, {} models", body["models"]))
    })
    .await;

    r.check(
        "provider draft test accepts an optional id and reuses the stored key",
        || async {
            let body = h
                .post(
                    "/providers/test",
                    json!({"id": "primary", "baseUrl": h.mock_a_url()}),
                )
                .await?;
            crate::http::require(body["ok"] == true, format!("draft test failed: {body}"))?;
            crate::http::require(
                body["models"] == 3,
                format!("expected 3 models, got {}", body["models"]),
            )?;
            Ok::<_, BoxError>("draft baseUrl + stored key accepted".to_string())
        },
    )
    .await;

    r.check(
        "provider test failure is recorded on the provider row",
        || async {
            let result = async {
                h.post(
                    "/providers",
                    json!({
                        "id": "probe-dead",
                        "name": "Probe Dead",
                        "baseUrl": DEAD_UPSTREAM,
                        "apiKey": MOCK_KEY,
                        "enabled": false,
                        "priority": 99
                    }),
                )
                .await?;
                let test = h.post("/providers/probe-dead/test", json!({})).await?;
                crate::http::require(
                    test["ok"] == false,
                    format!("expected a failed probe, got {test}"),
                )?;
                let row = h.provider_state("probe-dead").await?;
                let failures = row["failureCount"].as_u64().unwrap_or(0);
                crate::http::require(failures >= 1, format!("failureCount={failures}"))?;
                crate::http::require(
                    row["lastError"]
                        .as_str()
                        .map(|s| !s.is_empty())
                        .unwrap_or(false),
                    "lastError was not recorded",
                )?;
                Ok::<_, BoxError>(format!("ok=false, failureCount={failures}"))
            }
            .await;
            let _ = h.delete("/providers/probe-dead").await;
            result
        },
    )
    .await;

    r.check("sync models from provider", || async {
        let body = h
            .post("/models/sync", json!({"providerId": "primary"}))
            .await?;
        crate::http::require(
            body["total"] == 3,
            format!("expected 3 models, got {}", body["total"]),
        )?;
        Ok::<_, BoxError>(format!("total={} added={}", body["total"], body["added"]))
    })
    .await;

    r.check("models list carries capabilities + reasoning", || async {
        let body = h.get("/models").await?;
        let models = body["models"].as_array().cloned().unwrap_or_default();
        let target = models
            .iter()
            .find(|model| model["id"] == MODEL)
            .ok_or(format!("expected {MODEL}"))?;
        crate::http::require(
            target["capabilities"]["tools"] == true,
            "expected tools capability",
        )?;
        let efforts = target["reasoning"]["efforts"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        crate::http::require(
            efforts.iter().any(|effort| effort == "xhigh"),
            "expected reasoning efforts",
        )?;
        Ok::<_, BoxError>(format!("{} models", models.len()))
    })
    .await;

    r.check("create gateway api key", || async {
        let body = h.post("/keys", json!({"name": "e2e"})).await?;
        let plaintext = body["plaintext"].as_str().unwrap_or("").to_string();
        crate::http::require(
            plaintext.starts_with("okr-"),
            format!("unexpected key {plaintext}"),
        )?;
        h.set_api_key(plaintext.clone());
        Ok::<_, BoxError>(format!("prefix={}", &plaintext[..plaintext.len().min(8)]))
    })
    .await;

    r.check("gateway rejects invalid key", || async {
        let response = h
            .gateway_key(
                "/v1/chat/completions",
                Some("okr-00000000000000000000000000000000"),
                json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(
            response.status == 401,
            format!("expected 401, got {}", response.status),
        )?;
        crate::http::require(
            code(&body) == "invalid_api_key",
            format!("unexpected code {}", code(&body)),
        )?;
        Ok::<_, BoxError>("401 invalid_api_key".to_string())
    })
    .await;

    r.check("gateway rejects unknown model (authenticated)", || async {
        let response = h
            .gateway(
                "/v1/chat/completions",
                json!({"model": "does/not-exist", "messages": [{"role": "user", "content": "hi"}]}),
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
        Ok::<_, BoxError>("404 model_not_found".to_string())
    })
    .await;

    r.check(
        "gateway rejects a request with no key: 401 missing_api_key",
        || async {
            let response = h
                .gateway_key(
                    "/v1/chat/completions",
                    None,
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}),
                )
                .await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 401,
                format!("expected 401, got {}", response.status),
            )?;
            crate::http::require(
                code(&body) == "missing_api_key",
                format!("unexpected code {}", code(&body)),
            )?;
            Ok::<_, BoxError>("401 missing_api_key".to_string())
        },
    )
    .await;

    r.check("gateway accepts the x-api-key header", || async {
        let key = h.api_key();
        let response = h
            .gateway_headers(
                "/v1/chat/completions",
                None,
                &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                &[("x-api-key", &key)],
            )
            .await?;
        let body = response.json()?;
        crate::http::require(response.ok(), format!("expected 200, got {}", response.status))?;
        let content = body["choices"][0]["message"]["content"].as_str().unwrap_or("");
        crate::http::require(content.contains("mock"), format!("unexpected body {content}"))?;
        Ok::<_, BoxError>("x-api-key accepted".to_string())
    })
    .await;

    r.check(
        "revoked gateway key → 401 invalid_api_key with exactly one log row",
        || async {
            let created = h.post("/keys", json!({"name": "revoked-e2e"})).await?;
            let plaintext = created["plaintext"].as_str().unwrap_or("").to_string();
            let id = created["key"]["id"].as_str().unwrap_or("").to_string();
            let result = async {
                let before = h
                    .gateway_key(
                        "/v1/chat/completions",
                        Some(&plaintext),
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                    )
                    .await?;
                crate::http::require(before.ok(), format!("fresh key was rejected ({})", before.status))?;
                h.post(&format!("/keys/{id}/revoke"), json!({})).await?;
                let total = h.log_total().await?;
                let response = h
                    .gateway_key(
                        "/v1/chat/completions",
                        Some(&plaintext),
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}]}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 401, format!("expected 401, got {}", response.status))?;
                crate::http::require(code(&body) == "invalid_api_key", format!("unexpected code {}", code(&body)))?;
                let after = h.wait_for_log_total_stable(total + 1, 1_000).await?;
                crate::http::require(
                    after == total + 1,
                    format!("expected exactly one new log row, delta={}", after as i64 - total as i64),
                )?;
                Ok::<_, BoxError>("401 invalid_api_key, log delta 1".to_string())
            }
            .await;
            let _ = h.delete(&format!("/keys/{id}")).await;
            result
        },
    )
    .await;

    r.check(
        "disabled gateway key → 401 invalid_api_key with exactly one log row",
        || async {
            let created = h.post("/keys", json!({"name": "disabled-e2e"})).await?;
            let plaintext = created["plaintext"].as_str().unwrap_or("").to_string();
            let id = created["key"]["id"].as_str().unwrap_or("").to_string();
            let result = async {
                h.patch(&format!("/keys/{id}"), json!({"enabled": false}))
                    .await?;
                let total = h.log_total().await?;
                let response = h
                    .gateway_key(
                        "/v1/chat/completions",
                        Some(&plaintext),
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}]}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(
                    response.status == 401,
                    format!("expected 401, got {}", response.status),
                )?;
                crate::http::require(
                    code(&body) == "invalid_api_key",
                    format!("unexpected code {}", code(&body)),
                )?;
                let after = h.wait_for_log_total_stable(total + 1, 1_000).await?;
                crate::http::require(
                    after == total + 1,
                    format!(
                        "expected exactly one new log row, delta={}",
                        after as i64 - total as i64
                    ),
                )?;
                Ok::<_, BoxError>("401 invalid_api_key, log delta 1".to_string())
            }
            .await;
            let _ = h.delete(&format!("/keys/{id}")).await;
            result
        },
    )
    .await;

    r.check(
        "C3: a key over its per-minute budget answers 429 rate_limit_exceeded with Retry-After",
        || async {
            let created = h
                .post("/keys", json!({"name": "rate-limited-e2e", "rateLimitRpm": 2}))
                .await?;
            let plaintext = created["plaintext"].as_str().unwrap_or("").to_string();
            let id = created["key"]["id"].as_str().unwrap_or("").to_string();
            let result = async {
                crate::http::require(
                    created["key"]["rateLimitRpm"] == 2,
                    format!("rateLimitRpm not persisted: {}", created["key"]["rateLimitRpm"]),
                )?;
                let chat = || {
                    h.gateway_key(
                        "/v1/chat/completions",
                        Some(&plaintext),
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                    )
                };
                let first = chat().await?;
                let second = chat().await?;
                crate::http::require(first.ok(), format!("first request inside the budget failed: {}", first.status))?;
                crate::http::require(second.ok(), format!("second request inside the budget failed: {}", second.status))?;
                let before = h.log_total().await?;
                let third = chat().await?;
                let body = third.json()?;
                crate::http::require(third.status == 429, format!("expected 429, got {}", third.status))?;
                crate::http::require(
                    code(&body) == "rate_limit_exceeded",
                    format!("unexpected code {}", code(&body)),
                )?;
                let retry_after: i64 = third
                    .header("retry-after")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                crate::http::require(retry_after >= 1, format!("bad Retry-After {}", third.header("retry-after").unwrap_or_default()))?;
                let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
                crate::http::require(
                    after == before + 1,
                    format!("expected exactly one new log row, delta={}", after as i64 - before as i64),
                )?;
                Ok::<_, BoxError>(format!("429 after 2, Retry-After={retry_after}s, log delta 1"))
            }
            .await;
            let _ = h.delete(&format!("/keys/{id}")).await;
            result
        },
    )
    .await;

    r.check(
        "C3: a model allowlist rejects an off-list model with 403 and no provider attempt",
        || async {
            let created = h
                .post("/keys", json!({"name": "scoped-e2e", "allowedModels": [MODEL]}))
                .await?;
            let plaintext = created["plaintext"].as_str().unwrap_or("").to_string();
            let id = created["key"]["id"].as_str().unwrap_or("").to_string();
            let result = async {
                let allowed_models = created["key"]["allowedModels"].as_array().cloned().unwrap_or_default();
                crate::http::require(allowed_models.len() == 1, format!("allowedModels not persisted: {allowed_models:?}"))?;
                let allowed = h
                    .gateway_key(
                        "/v1/chat/completions",
                        Some(&plaintext),
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                    )
                    .await?;
                crate::http::require(allowed.ok(), format!("allow-listed model was rejected: {}", allowed.status))?;
                let served_before = h.mock_stats('a').await?.served + h.mock_stats('b').await?.served;
                let before = h.log_total().await?;
                let denied = h
                    .gateway_key(
                        "/v1/chat/completions",
                        Some(&plaintext),
                        json!({"model": PLAIN_MODEL, "messages": [{"role": "user", "content": "ping"}]}),
                    )
                    .await?;
                let body = denied.json()?;
                crate::http::require(denied.status == 403, format!("expected 403, got {}", denied.status))?;
                crate::http::require(code(&body) == "model_not_allowed", format!("unexpected code {}", code(&body)))?;
                crate::http::require(
                    body["error"]["type"] == "permission_error",
                    format!("unexpected type {}", body["error"]["type"]),
                )?;
                let served_after = h.mock_stats('a').await?.served + h.mock_stats('b').await?.served;
                crate::http::require(
                    served_after == served_before,
                    format!("an upstream was called: {served_before} → {served_after}"),
                )?;
                let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
                crate::http::require(after == before + 1, "expected exactly one new log row")?;
                let auth = format!("Bearer {plaintext}");
                let models = h.http_get("/v1/models", &[("authorization", &auth)]).await?;
                crate::http::require(models.ok(), format!("GET /v1/models status {}", models.status))?;
                let listed = models.json()?;
                let ids: Vec<String> = listed["data"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .iter()
                    .filter_map(|model| model["id"].as_str().map(str::to_string))
                    .collect();
                crate::http::require(ids.len() == 1 && ids[0] == MODEL, format!("allowlisted list = {ids:?}"))?;
                let forbidden = h
                    .http_get("/v1/models/opencode%2Fbig-pickle", &[("authorization", &auth)])
                    .await?;
                let forbidden_body = forbidden.json()?;
                crate::http::require(forbidden.status == 404, format!("forbidden model id status {}", forbidden.status))?;
                crate::http::require(
                    code(&forbidden_body) == "model_not_found",
                    format!("forbidden model id code {}", code(&forbidden_body)),
                )?;
                Ok::<_, BoxError>("403 model_not_allowed, no upstream call, log delta 1, models list filtered".to_string())
            }
            .await;
            let _ = h.delete(&format!("/keys/{id}")).await;
            result
        },
    )
    .await;

    r.check("key rotate issues a new plaintext and invalidates the old one", || async {
        let created = h.post("/keys", json!({"name": "rotate-e2e"})).await?;
        let old_key = created["plaintext"].as_str().unwrap_or("").to_string();
        let id = created["key"]["id"].as_str().unwrap_or("").to_string();
        let result = async {
            let rotated = h.post(&format!("/keys/{id}/rotate"), json!({})).await?;
            let plaintext = rotated["plaintext"].as_str().unwrap_or("").to_string();
            crate::http::require(plaintext.starts_with("okr-"), format!("unexpected plaintext {plaintext}"))?;
            crate::http::require(plaintext != old_key, "rotate returned the same plaintext")?;
            crate::http::require(rotated["key"]["id"] == id.as_str(), "rotate changed the key id")?;
            let old_response = h
                .gateway_key(
                    "/v1/chat/completions",
                    Some(&old_key),
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}),
                )
                .await?;
            crate::http::require(old_response.status == 401, format!("old key still works ({})", old_response.status))?;
            let new_response = h
                .gateway_key(
                    "/v1/chat/completions",
                    Some(&plaintext),
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                )
                .await?;
            crate::http::require(new_response.ok(), format!("rotated key rejected ({})", new_response.status))?;
            Ok::<_, BoxError>("old 401, new 200".to_string())
        }
        .await;
        let _ = h.delete(&format!("/keys/{id}")).await;
        result
    })
    .await;

    r.check(
        "DELETE /admin/api/keys/:id unknown id → 404 key_not_found",
        || async {
            let response = h.admin_resp("DELETE", "/keys/does-not-exist", None).await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 404,
                format!("expected 404, got {}", response.status),
            )?;
            crate::http::require(
                code(&body) == "key_not_found",
                format!("unexpected code {}", code(&body)),
            )?;
            Ok::<_, BoxError>("404 key_not_found".to_string())
        },
    )
    .await;

    r.check("B-11: apiKey validation rejects control characters, newlines and over-long values", || async {
        let cases: [(String, String); 3] = [
            ("control-char".to_string(), "a\u{0001}b".to_string()),
            ("newline".to_string(), "line\nbreak".to_string()),
            ("over-long".to_string(), "k".repeat(4097)),
        ];
        for (label, api_key) in cases {
            let response = h
                .admin_resp(
                    "POST",
                    "/providers",
                    Some(json!({"id": format!("bad-key-{label}"), "name": "Bad Key", "baseUrl": h.mock_a_url(), "apiKey": api_key})),
                )
                .await?;
            let text = response.text();
            crate::http::require(
                response.status == 400,
                format!("{label}: expected 400, got {}: {}", response.status, text.chars().take(200).collect::<String>()),
            )?;
            let prefix: String = api_key.chars().take(20).collect();
            crate::http::require(!text.contains(&prefix), format!("{label}: the rejected apiKey was echoed back"))?;
            crate::http::require(!text.contains('\u{0001}'), format!("{label}: a control character reached the response"))?;
        }
        let ok = h
            .post(
                "/providers",
                json!({"id": "good-key-e2e", "name": "Good Key", "baseUrl": h.mock_a_url(), "apiKey": MOCK_KEY, "enabled": false}),
            )
            .await?;
        crate::http::require(ok["provider"]["id"] == "good-key-e2e", "a valid apiKey was rejected")?;
        let _ = h.delete("/providers/good-key-e2e").await;
        Ok::<_, BoxError>("400 for control char / newline / 4097 chars, no echo; valid key accepted".to_string())
    })
    .await;

    r.check("SSRF guard rejects loopback provider URLs without PROVIDER_ALLOW_PRIVATE_HOSTS", || async {
        let alt = h.start_alt(&[]).await?;
        let result = async {
            let cookie = alt.login("123456").await?;
            let response = alt
                .admin(
                    "POST",
                    "/admin/api/providers/test",
                    &cookie,
                    Some(&json!({"baseUrl": format!("http://127.0.0.1:{}/v1", h.mock_a_port), "apiKey": "x"})),
                )
                .await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 400,
                format!("expected 400, got {}: {body}", response.status),
            )?;
            crate::http::require(code(&body) == "invalid_request", format!("unexpected code {}", code(&body)))?;
            Ok::<_, BoxError>("400 invalid_request (loopback provider refused)".to_string())
        }
        .await;
        alt.stop().await;
        result
    })
    .await;

    r.check("B-12: the SSRF guard rejects CGNAT, protocol-assignment and benchmarking ranges", || async {
        let alt = h.start_alt(&[]).await?;
        let result = async {
            let cookie = alt.login("123456").await?;
            let mut seen = Vec::new();
            for (index, base_url) in [
                "http://100.64.0.1/v1",
                "http://192.0.0.5/v1",
                "http://198.18.0.7/v1",
            ]
            .iter()
            .enumerate()
            {
                let response = alt
                    .admin(
                        "POST",
                        "/admin/api/providers",
                        &cookie,
                        Some(&json!({"id": format!("ssrf-{index}"), "name": "SSRF", "baseUrl": base_url, "apiKey": MOCK_KEY})),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(
                    response.status == 400,
                    format!("{base_url} expected 400, got {}", response.status),
                )?;
                crate::http::require(
                    code(&body) == "invalid_request",
                    format!("{base_url} code={}", code(&body)),
                )?;
                seen.push(base_url.to_string());
            }
            Ok::<_, BoxError>(format!("400 for {}", seen.join(", ")))
        }
        .await;
        alt.stop().await;
        result
    })
    .await;

    r.check("B-13: the shared sync/probe path refuses a stored loopback provider (SSRF guard)", || async {
        let legacy_id = "legacy-loop";
        h.post(
            "/providers",
            json!({
                "id": legacy_id,
                "name": "Legacy Loopback",
                "baseUrl": h.mock_a_url(),
                "apiKey": MOCK_KEY,
                "enabled": true,
                "priority": 0
            }),
        )
        .await?;
        let result = async {
            let alt = h.start_secondary(&[]).await?;
            let inner = async {
                let cookie = alt.login(&h.current_password()).await?;
                let served_before = h.mock_stats('a').await?.served;
                for (path, body) in [
                    ("/admin/api/models/sync", json!({"providerId": legacy_id})),
                    ("/admin/api/providers/legacy-loop/sync-models", json!({})),
                ] {
                    let response = alt.admin("POST", path, &cookie, Some(&body)).await?;
                    let payload = response.json()?;
                    crate::http::require(
                        response.status == 400,
                        format!("{path} expected 400 from the SSRF guard, got {}: {}", response.status, payload),
                    )?;
                    crate::http::require(
                        code(&payload) == "invalid_request",
                        format!("{path} code={}", code(&payload)),
                    )?;
                    let message = payload["error"]["message"].as_str().unwrap_or("");
                    crate::http::require(
                        message.contains("PROVIDER_ALLOW_PRIVATE_HOSTS"),
                        format!("{path} message is not the SSRF guard message: {message}"),
                    )?;
                }
                let served_after = h.mock_stats('a').await?.served;
                crate::http::require(
                    served_after == served_before,
                    format!("the guarded sync reached the network ({served_before} → {served_after})"),
                )?;
                Ok::<_, BoxError>(format!("both sync paths → 400 invalid_request, mock served {served_before}→{served_after}"))
            }
            .await;
            alt.stop().await;
            inner
        }
        .await;
        h.delete_provider_ignore(legacy_id).await;
        result
    })
    .await;

    r.check(
        "503 no_provider_configured when every provider is disabled",
        || async {
            let providers = h.get("/providers").await?;
            let ids: Vec<String> = providers["providers"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|p| p["id"].as_str().map(str::to_string))
                .collect();
            let result = async {
                for id in &ids {
                    h.patch(&format!("/providers/{id}"), json!({"enabled": false}))
                        .await?;
                }
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(
                    response.status == 503,
                    format!("expected 503, got {}", response.status),
                )?;
                crate::http::require(
                    code(&body) == "no_provider_configured",
                    format!("unexpected code {}", code(&body)),
                )?;
                Ok::<_, BoxError>("503 no_provider_configured".to_string())
            }
            .await;
            for id in &ids {
                h.patch(&format!("/providers/{id}"), json!({"enabled": true}))
                    .await?;
            }
            result
        },
    )
    .await;

    r.check(
        "503 no_models_configured when every model is disabled",
        || async {
            let models = h.get("/models").await?;
            let ids: Vec<String> = models["models"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|m| m["id"].as_str().map(str::to_string))
                .collect();
            let result = async {
                let bulk = h
                    .post("/models/bulk", json!({"action": "disable", "ids": ids}))
                    .await?;
                crate::http::require(
                    bulk["updated"] == ids.len(),
                    format!("expected {} disabled, got {}", ids.len(), bulk["updated"]),
                )?;
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(
                    response.status == 503,
                    format!("expected 503, got {}", response.status),
                )?;
                crate::http::require(
                    code(&body) == "no_models_configured",
                    format!("unexpected code {}", code(&body)),
                )?;
                Ok::<_, BoxError>("503 no_models_configured".to_string())
            }
            .await;
            let restored = h
                .post("/models/bulk", json!({"action": "enable", "ids": ids}))
                .await?;
            crate::http::require(restored["updated"] == ids.len(), "failed to restore models")?;
            result
        },
    )
    .await;

    r.check("model_allow_unknown=true lets an unknown model through", || async {
        h.patch("/settings", json!({"model_allow_unknown": "true"})).await?;
        let result = async {
            let response = h
                .gateway(
                    "/v1/chat/completions",
                    json!({"model": "opencode/unknown-e2e-model", "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.ok(), format!("expected 200, got {}: {}", response.status, body))?;
            let content = body["choices"][0]["message"]["content"].as_str().unwrap_or("");
            crate::http::require(content.contains("mock"), "unknown model was not proxied to the mock upstream")?;
            Ok::<_, BoxError>("unknown model served by mock".to_string())
        }
        .await;
        h.patch("/settings", json!({"model_allow_unknown": "false"})).await?;
        result
    })
    .await;

    r.check(
        "B-10: deleting the syncing provider clears syncProviderId",
        || async {
            let created = h
                .post(
                    "/providers",
                    json!({
                        "id": "sync-owner",
                        "name": "Sync Owner",
                        "baseUrl": h.mock_b_url(),
                        "apiKey": MOCK_KEY,
                        "enabled": true,
                        "priority": 0
                    }),
                )
                .await?;
            crate::http::require(
                created["provider"]["id"] == "sync-owner",
                "provider not created",
            )?;
            h.post("/models/sync", json!({"providerId": "sync-owner"}))
                .await?;
            let synced = h.get("/models").await?;
            crate::http::require(
                synced["syncProviderId"] == "sync-owner",
                format!(
                    "syncProviderId={}, expected sync-owner",
                    synced["syncProviderId"]
                ),
            )?;
            h.delete("/providers/sync-owner").await?;
            let after = h.get("/models").await?;
            crate::http::require(
                after["syncProviderId"].is_null(),
                format!(
                    "syncProviderId still points at the deleted provider: {}",
                    after["syncProviderId"]
                ),
            )?;
            h.post("/models/sync", json!({"providerId": "primary"}))
                .await?;
            let restored = h.get("/models").await?;
            crate::http::require(
                restored["syncProviderId"] == "primary",
                format!("catalog not restored: {}", restored["syncProviderId"]),
            )?;
            Ok::<_, BoxError>(
                "deleted syncing provider → syncProviderId null, catalog restored".to_string(),
            )
        },
    )
    .await;

    let _: Res<()> = Ok(());
}
