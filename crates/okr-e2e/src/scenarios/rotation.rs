//! Rotation, failover, cooldown and timeout behavior (SPEC §2.2).

use serde_json::json;

use crate::harness::{Harness, DEAD_UPSTREAM, MOCK_KEY, MODEL};
use crate::http::{BoxError, Res};
use crate::recorder::RecorderResponse;
use crate::report::Reporter;

fn code(body: &serde_json::Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

fn content_of(body: &serde_json::Value) -> &str {
    body["choices"][0]["message"]["content"]
        .as_str()
        .unwrap_or("")
}

async fn add_provider(h: &Harness, id: &str, name: &str, base_url: &str, priority: u32) -> Res<()> {
    h.post(
        "/providers",
        json!({"id": id, "name": name, "baseUrl": base_url, "apiKey": MOCK_KEY, "priority": priority}),
    )
    .await?;
    Ok(())
}

async fn cleanup_providers(h: &Harness, ids: &[&str]) {
    for id in ids {
        h.delete_provider_ignore(id).await;
    }
}

pub async fn run(h: &Harness, r: &mut Reporter) {
    r.check("add second provider (secondary → mockB)", || async {
        let body = h
            .post(
                "/providers",
                json!({"id": "secondary", "name": "Mock B", "baseUrl": h.mock_b_url(), "apiKey": MOCK_KEY, "priority": 20}),
            )
            .await?;
        crate::http::require(body["provider"]["id"] == "secondary", "missing secondary provider")?;
        Ok::<_, BoxError>("secondary created".to_string())
    })
    .await;

    r.check("round-robin distributes across both providers", || async {
        h.mock_reset('a').await?;
        h.mock_reset('b').await?;
        for index in 0..6 {
            let response = h
                .gateway(
                    "/v1/chat/completions",
                    json!({"model": MODEL, "messages": [{"role": "user", "content": format!("ping {index}")}], "max_tokens": 8}),
                )
                .await?;
            crate::http::require(response.ok(), format!("request {index} failed with {}", response.status))?;
        }
        let a = h.mock_stats('a').await?.served;
        let b = h.mock_stats('b').await?.served;
        h.set_round_robin_served(a, b);
        crate::http::require(a >= 1 && b >= 1, format!("expected both providers to serve, got A={a} B={b}"))?;
        crate::http::require(a + b == 6, format!("expected exactly 6 upstream calls, got A={a} B={b}"))?;
        // /stats is short-TTL cached (~2s); poll until the fresh rows are visible.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(4);
        let mut ids: Vec<String>;
        loop {
            let stats = h.get("/stats?window=1h").await?;
            ids = stats["byProvider"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .filter_map(|entry| entry["providerId"].as_str().map(str::to_string))
                .collect();
            if (ids.iter().any(|id| id == "primary") && ids.iter().any(|id| id == "secondary"))
                || std::time::Instant::now() >= deadline
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        }
        crate::http::require(
            ids.iter().any(|id| id == "primary") && ids.iter().any(|id| id == "secondary"),
            format!("expected both providers, got {ids:?}"),
        )?;
        Ok::<_, BoxError>(format!("providers used: primary, secondary (A={a} B={b})"))
    })
    .await;

    r.check("mock upstreams actually served the traffic", || async {
        let (expected_a, expected_b) = h.round_robin_served();
        let a = h.mock_stats('a').await?.served;
        let b = h.mock_stats('b').await?.served;
        crate::http::require(
            a == expected_a && b == expected_b,
            format!("unexpected extra upstream traffic since the round-robin loop: A={a} B={b}"),
        )?;
        Ok::<_, BoxError>(format!("A={a} B={b} (6 round-robin calls, no retries)"))
    })
    .await;

    r.check("dead-provider failover still serves the request", || async {
        h.mock_reset('a').await?;
        h.mock_reset('b').await?;
        add_provider(h, "dead-a", "Dead A", DEAD_UPSTREAM, 1).await?;
        add_provider(h, "alive-b", "Alive B", &h.mock_b_url(), 2).await?;
        let result = async {
            for id in ["primary", "secondary"] {
                h.patch(&format!("/providers/{id}"), json!({"enabled": false})).await?;
            }
            let mut attempts = Vec::new();
            for index in 0..2 {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": format!("ping dead {index}")}], "max_tokens": 8}),
                    )
                    .await?;
                crate::http::require(response.ok(), format!("expected success through failover, got {}", response.status))?;
                attempts.push(
                    response
                        .header("x-opencode-router-attempts")
                        .and_then(|v| v.parse::<u32>().ok())
                        .unwrap_or(0),
                );
            }
            let max = attempts.iter().copied().max().unwrap_or(0);
            crate::http::require(max >= 2, format!("expected a 2-attempt request, got {attempts:?}"))?;
            Ok::<_, BoxError>(format!("attempts={}", attempts.iter().map(u32::to_string).collect::<Vec<_>>().join(",")))
        }
        .await;
        cleanup_providers(h, &["dead-a", "alive-b"]).await;
        for id in ["primary", "secondary"] {
            let _ = h.patch(&format!("/providers/{id}"), json!({"enabled": true})).await;
        }
        result
    })
    .await;

    r.check("429 failover: rate-limited provider is skipped", || async {
        h.mock_reset('a').await?;
        h.mock_reset('b').await?;
        h.mock_control('a', json!({"failAfter": 0})).await?;
        add_provider(h, "flaky-a", "Flaky A", &h.mock_a_url(), 1).await?;
        add_provider(h, "healthy-b", "Healthy B", &h.mock_b_url(), 2).await?;
        let result = async {
            for id in ["primary", "secondary"] {
                h.patch(&format!("/providers/{id}"), json!({"enabled": false})).await?;
            }
            let mut attempts = Vec::new();
            for index in 0..2 {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": format!("ping limited {index}")}], "max_tokens": 8}),
                    )
                    .await?;
                let payload = response.json()?;
                crate::http::require(response.ok(), format!("expected failover success, got {}: {payload}", response.status))?;
                crate::http::require(
                    content_of(&payload).contains("mockB"),
                    format!("expected mockB to serve, got {}", content_of(&payload)),
                )?;
                attempts.push(
                    response
                        .header("x-opencode-router-attempts")
                        .and_then(|v| v.parse::<u32>().ok())
                        .unwrap_or(0),
                );
            }
            let max = attempts.iter().copied().max().unwrap_or(0);
            crate::http::require(max >= 2, format!("expected a 2-attempt request, got {attempts:?}"))?;
            Ok::<_, BoxError>(format!("attempts={max}, served by healthy-b"))
        }
        .await;
        cleanup_providers(h, &["flaky-a", "healthy-b"]).await;
        for id in ["primary", "secondary"] {
            let _ = h.patch(&format!("/providers/{id}"), json!({"enabled": true})).await;
        }
        let _ = h.mock_reset('a').await;
        result
    })
    .await;

    r.check("cooldown-skipped providers add no attempt row and attempts matches the header", || async {
        h.mock_reset('a').await?;
        h.mock_reset('b').await?;
        h.mock_control('a', json!({"failAfter": 0})).await?;
        add_provider(h, "cd-flaky", "CD Flaky", &h.mock_a_url(), 1).await?;
        add_provider(h, "cd-healthy", "CD Healthy", &h.mock_b_url(), 2).await?;
        let result = async {
            let snapshot = h.only_providers(&["cd-flaky", "cd-healthy"]).await?;
            let inner = async {
                let _ = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "warm the cooldown"}], "max_tokens": 8}),
                    )
                    .await?;
                let mut detail = String::new();
                for index in 0..2 {
                    let response = h
                        .gateway(
                            "/v1/chat/completions",
                            json!({"model": MODEL, "messages": [{"role": "user", "content": format!("cooled {index}")}], "max_tokens": 8}),
                        )
                        .await?;
                    crate::http::require(response.ok(), format!("expected success, got {}", response.status))?;
                    let attempts_header = response
                        .header("x-opencode-router-attempts")
                        .and_then(|v| v.parse::<u64>().ok())
                        .unwrap_or(0);
                    let request_id = response.header("x-opencode-router-request-id").ok_or("missing x-opencode-router-request-id")?;
                    crate::http::require(attempts_header == 1, format!("expected 1 attempt while cd-flaky cools, got {attempts_header}"))?;
                    let row = h.get(&format!("/logs/{request_id}")).await?;
                    let attempts = row["attempts"].as_array().cloned().unwrap_or_default();
                    crate::http::require(
                        attempts.len() as u64 == attempts_header,
                        format!("timeline {} != header {attempts_header}", attempts.len()),
                    )?;
                    crate::http::require(
                        attempts.iter().all(|attempt| attempt["errorCode"] != "provider_cooldown"),
                        "cooldown-skipped provider was written as an attempt row",
                    )?;
                    crate::http::require(
                        row["log"]["attempts"].as_u64().unwrap_or(0) == attempts_header,
                        format!("log attempts {} != header {attempts_header}", row["log"]["attempts"]),
                    )?;
                    detail = format!("attempts=1, {} timeline row, no provider_cooldown", attempts.len());
                }
                Ok::<_, BoxError>(detail)
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        cleanup_providers(h, &["cd-flaky", "cd-healthy"]).await;
        let _ = h.mock_reset('a').await;
        result
    })
    .await;

    r.check("non-retryable 400 → single attempt, no other provider burned", || async {
        h.mock_reset('a').await?;
        h.mock_reset('b').await?;
        h.mock_control('a', json!({"alwaysStatus": 400})).await?;
        h.patch("/settings", json!({"rotation_strategy": "priority"})).await?;
        add_provider(h, "nr-400", "NR 400", &h.mock_a_url(), 1).await?;
        add_provider(h, "nr-healthy", "NR Healthy", &h.mock_b_url(), 2).await?;
        let result = async {
            let snapshot = h.only_providers(&["nr-400", "nr-healthy"]).await?;
            let inner = async {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "client error"}], "max_tokens": 8}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 400, format!("expected 400, got {}: {body}", response.status))?;
                crate::http::require(code(&body) == "provider.free-limit", format!("unexpected code {}", code(&body)))?;
                let attempts = response.header("x-opencode-router-attempts").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
                crate::http::require(attempts == 1, format!("expected exactly 1 attempt for a client error, got {attempts}"))?;
                let healthy = h.mock_stats('b').await?;
                crate::http::require(healthy.served == 0, format!("a client error burned another provider (mockB served {})", healthy.served))?;
                Ok::<_, BoxError>("400, attempts=1, second provider untouched".to_string())
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.mock_reset('a').await;
        let _ = h.patch("/settings", json!({"rotation_strategy": "round-robin"})).await;
        cleanup_providers(h, &["nr-400", "nr-healthy"]).await;
        result
    })
    .await;

    r.check("T7: an upstream 3xx → 502 upstream_redirect, single attempt, cooled down, key never replayed", || async {
        h.mock_reset('a').await?;
        h.mock_reset('b').await?;
        h.mock_control('a', json!({"alwaysStatus": 302})).await?;
        h.patch("/settings", json!({"rotation_strategy": "priority"})).await?;
        add_provider(h, "rd-302", "Redirect 302", &h.mock_a_url(), 1).await?;
        add_provider(h, "rd-healthy", "Redirect Healthy", &h.mock_b_url(), 2).await?;
        let result = async {
            let snapshot = h.only_providers(&["rd-302", "rd-healthy"]).await?;
            let inner = async {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "redirect me"}], "max_tokens": 8}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 502, format!("expected 502, got {}: {body}", response.status))?;
                crate::http::require(code(&body) == "upstream_redirect", format!("unexpected code {}", code(&body)))?;
                let attempts = response.header("x-opencode-router-attempts").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
                crate::http::require(attempts == 1, format!("a redirect must be fatal for this request, got {attempts} attempt(s)"))?;
                let redirect_traffic = h.mock_stats('a').await?;
                let healthy_traffic = h.mock_stats('b').await?;
                crate::http::require(redirect_traffic.total == 1, format!("expected exactly 1 upstream call, got {}", redirect_traffic.total))?;
                crate::http::require(
                    healthy_traffic.total == 0 && healthy_traffic.served == 0,
                    "the redirect burned another provider",
                )?;
                let provider = h.provider_state("rd-302").await?;
                let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
                let cooldown = provider["cooldownUntil"].as_u64().unwrap_or(0);
                crate::http::require(
                    cooldown > now_ms,
                    format!("rd-302 was not cooled down after the redirect (cooldownUntil={cooldown})"),
                )?;
                Ok::<_, BoxError>("502 upstream_redirect, attempts=1, mockB untouched, rd-302 cooled down".to_string())
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.mock_reset('a').await;
        let _ = h.patch("/settings", json!({"rotation_strategy": "round-robin"})).await;
        cleanup_providers(h, &["rd-302", "rd-healthy"]).await;
        result
    })
    .await;

    r.check("503 failover: retryable upstream error moves to the next provider", || async {
        h.mock_reset('a').await?;
        h.mock_reset('b').await?;
        h.mock_control('a', json!({"alwaysStatus": 503})).await?;
        h.patch("/settings", json!({"rotation_strategy": "priority"})).await?;
        add_provider(h, "fo503-a", "FO503 A", &h.mock_a_url(), 1).await?;
        add_provider(h, "fo503-b", "FO503 B", &h.mock_b_url(), 2).await?;
        let result = async {
            let snapshot = h.only_providers(&["fo503-a", "fo503-b"]).await?;
            let inner = async {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.ok(), format!("expected failover success, got {}: {body}", response.status))?;
                crate::http::require(content_of(&body).contains("mockB"), "the healthy provider did not serve the failover")?;
                let attempts = response.header("x-opencode-router-attempts").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
                crate::http::require(attempts == 2, format!("expected 2 attempts, got {attempts}"))?;
                Ok::<_, BoxError>("503 → next provider, attempts=2".to_string())
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.mock_reset('a').await;
        let _ = h.patch("/settings", json!({"rotation_strategy": "round-robin"})).await;
        cleanup_providers(h, &["fo503-a", "fo503-b"]).await;
        result
    })
    .await;

    r.check("A-14: an upstream 501 (any 5xx) fails over to the next provider", || async {
        h.recorder.reset();
        h.recorder.configure(RecorderResponse {
            status: Some(501),
            body: Some(json!({"error": {"message": "not implemented", "type": "api_error"}}).to_string()),
            ..Default::default()
        });
        h.mock_reset('b').await?;
        h.patch("/settings", json!({"rotation_strategy": "priority"})).await?;
        add_provider(h, "fo501-a", "FO501 A", &h.recorder.base, 1).await?;
        add_provider(h, "fo501-b", "FO501 B", &h.mock_b_url(), 2).await?;
        let result = async {
            let snapshot = h.only_providers(&["fo501-a", "fo501-b"]).await?;
            let inner = async {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.ok(), format!("expected failover success, got {}: {body}", response.status))?;
                crate::http::require(content_of(&body).contains("mockB"), "the healthy provider did not serve the failover")?;
                let attempts = response.header("x-opencode-router-attempts").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
                crate::http::require(attempts == 2, format!("expected 2 attempts, got {attempts}"))?;
                crate::http::require(
                    response.header("x-opencode-router-provider").as_deref() == Some("fo501-b"),
                    format!("served by {:?}", response.header("x-opencode-router-provider")),
                )?;
                Ok::<_, BoxError>("501 → next provider, attempts=2".to_string())
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        h.recorder.reset();
        let _ = h.patch("/settings", json!({"rotation_strategy": "round-robin"})).await;
        cleanup_providers(h, &["fo501-a", "fo501-b"]).await;
        result
    })
    .await;

    r.check("short request_timeout_ms → 504 upstream_timeout, logged and attributed", || async {
        h.mock_reset('a').await?;
        h.mock_control('a', json!({"delayMs": 5_000})).await?;
        h.patch("/settings", json!({"request_timeout_ms": "1500"})).await?;
        add_provider(h, "slow-a", "Slow A", &h.mock_a_url(), 1).await?;
        let result = async {
            let snapshot = h.only_providers(&["slow-a"]).await?;
            let inner = async {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "too slow"}], "max_tokens": 8}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 504, format!("expected 504, got {}: {body}", response.status))?;
                crate::http::require(code(&body) == "upstream_timeout", format!("unexpected code {}", code(&body)))?;
                let request_id = response.header("x-opencode-router-request-id").ok_or("missing request id on the timeout response")?;
                let row = h
                    .find_log_by_id(&request_id, 8_000)
                    .await?
                    .ok_or("the timed-out request was never logged")?;
                crate::http::require(row["status"] == 504, format!("log status={}", row["status"]))?;
                crate::http::require(row["errorCode"] == "upstream_timeout", format!("log errorCode={}", row["errorCode"]))?;
                crate::http::require(row["attempts"] == 1, format!("log attempts={}, expected 1", row["attempts"]))?;
                crate::http::require(row["providerId"] == "slow-a", format!("timed-out attempt not attributed: {}", row["providerId"]))?;
                Ok::<_, BoxError>("504 upstream_timeout, attempts=1, attributed to slow-a".to_string())
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.mock_reset('a').await;
        h.delete_provider_ignore("slow-a").await;
        let _ = h.patch("/settings", json!({"request_timeout_ms": "600000"})).await;
        result
    })
    .await;

    r.check("Retry-After longer than the configured cooldown is honoured", || async {
        h.mock_reset('a').await?;
        h.mock_control('a', json!({"retryAfterSeconds": 2})).await?;
        h.patch("/settings", json!({"provider_cooldown_ms": "1000"})).await?;
        add_provider(h, "ra-provider", "RA Provider", &h.mock_a_url(), 1).await?;
        let result = async {
            let snapshot = h.only_providers(&["ra-provider"]).await?;
            let inner = async {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "retry after"}], "max_tokens": 8}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 429, format!("expected 429, got {}", response.status))?;
                crate::http::require(code(&body) == "all_providers_rate_limited", format!("unexpected code {}", code(&body)))?;
                let provider = h.provider_state("ra-provider").await?;
                let cooldown = provider["cooldownUntil"].as_u64().ok_or("no cooldown was recorded")?;
                let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
                let remaining = cooldown.saturating_sub(now_ms);
                crate::http::require(
                    remaining > 1_200 && remaining < 3_000,
                    format!("cooldown={remaining}ms; expected ~2000ms from retry-after, not the 1000ms setting or the 60s default"),
                )?;
                Ok::<_, BoxError>(format!("cooldownUntil in {remaining}ms (retry-after 2s > 1s setting)"))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.mock_reset('a').await;
        h.delete_provider_ignore("ra-provider").await;
        let _ = h.patch("/settings", json!({"provider_cooldown_ms": "60000"})).await;
        result
    })
    .await;

    r.check("A-01: retry-after is clamped to one hour", || async {
        h.mock_reset('a').await?;
        h.mock_control('a', json!({"retryAfterSeconds": 31_536_000u64})).await?;
        h.patch("/settings", json!({"provider_cooldown_ms": "1000"})).await?;
        add_provider(h, "ra-clamp", "RA Clamp", &h.mock_a_url(), 1).await?;
        let result = async {
            let snapshot = h.only_providers(&["ra-clamp"]).await?;
            let inner = async {
                let response = h
                    .gateway(
                        "/v1/chat/completions",
                        json!({"model": MODEL, "messages": [{"role": "user", "content": "retry after clamp"}], "max_tokens": 8}),
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(response.status == 429, format!("expected 429, got {}: {body}", response.status))?;
                crate::http::require(code(&body) == "all_providers_rate_limited", format!("unexpected code {}", code(&body)))?;
                crate::http::require(
                    response.header("retry-after").as_deref() == Some("3600"),
                    format!("retry-after={:?}", response.header("retry-after")),
                )?;
                let provider = h.provider_state("ra-clamp").await?;
                let cooldown = provider["cooldownUntil"].as_u64().ok_or("no cooldown was recorded")?;
                let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
                let remaining = cooldown.saturating_sub(now_ms);
                crate::http::require(remaining <= 3_600_000 + 5_000, format!("cooldown={remaining}ms exceeds the one-hour cap"))?;
                crate::http::require(remaining > 3_500_000, format!("cooldown={remaining}ms is not ~1h; the raw value was not clamped"))?;
                Ok::<_, BoxError>(format!("retry-after 31536000s → cooldown {}s (cap 3600s)", remaining / 1000))
            }
            .await;
            h.restore_providers(&snapshot).await?;
            inner
        }
        .await;
        let _ = h.patch("/providers/ra-clamp", json!({"enabled": false})).await;
        let _ = h.mock_reset('a').await;
        h.delete_provider_ignore("ra-clamp").await;
        let _ = h.patch("/settings", json!({"provider_cooldown_ms": "60000"})).await;
        result
    })
    .await;

    r.check("all providers dead → 502 all_providers_failed", || async {
        h.patch("/providers/primary", json!({"baseUrl": DEAD_UPSTREAM})).await?;
        h.patch("/providers/secondary", json!({"baseUrl": DEAD_UPSTREAM})).await?;
        let result = async {
            let response = h
                .gateway_headers(
                    "/v1/chat/completions",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "messages": [{"role": "user", "content": "nobody home"}], "max_tokens": 8}),
                    &[("user-agent", "e2e-a02-total-failure")],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.status == 502, format!("expected 502, got {}", response.status))?;
            crate::http::require(code(&body) == "all_providers_failed", format!("unexpected code {}", code(&body)))?;
            let attempts = response.header("x-opencode-router-attempts").and_then(|v| v.parse::<u64>().ok()).unwrap_or(0);
            crate::http::require(attempts >= 1, format!("attempts header={:?}", response.header("x-opencode-router-attempts")))?;
            crate::http::require(
                response.header("x-opencode-router-provider").as_deref() == Some("secondary"),
                format!("provider header={:?}, expected the last attempted provider", response.header("x-opencode-router-provider")),
            )?;
            crate::http::require(
                response.header("x-opencode-router-name").as_deref() == Some("Mock B"),
                format!("name header={:?}", response.header("x-opencode-router-name")),
            )?;
            crate::http::require(response.header("x-opencode-router-request-id").is_some(), "missing request id header")?;
            let row = h
                .find_log_by_user_agent("e2e-a02-total-failure", 8_000)
                .await?
                .ok_or("the aggregated failure was never logged")?;
            crate::http::require(
                row["status"] == 502 && row["errorCode"] == "all_providers_failed",
                format!("row status={} code={}", row["status"], row["errorCode"]),
            )?;
            crate::http::require(
                row["providerId"] == "secondary",
                format!("log providerId={}, expected the last attempted provider", row["providerId"]),
            )?;
            crate::http::require(row["attempts"] == attempts, format!("log attempts={} != header {attempts}", row["attempts"]))?;
            Ok::<_, BoxError>(format!("502 attributed to secondary, attempts={attempts}, 3 router headers"))
        }
        .await;
        let _ = h.patch("/providers/primary", json!({"baseUrl": h.mock_a_url()})).await;
        let _ = h.patch("/providers/secondary", json!({"baseUrl": h.mock_b_url()})).await;
        result
    })
    .await;

    r.check("all providers rate limited → 429 all_providers_rate_limited", || async {
        h.mock_control('a', json!({"alwaysStatus": 429})).await?;
        h.mock_control('b', json!({"alwaysStatus": 429})).await?;
        let result = async {
            let response = h
                .gateway(
                    "/v1/chat/completions",
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "all limited"}], "max_tokens": 8}),
                )
                .await?;
            let body = response.json()?;
            crate::http::require(response.status == 429, format!("expected 429, got {}", response.status))?;
            crate::http::require(code(&body) == "all_providers_rate_limited", format!("unexpected code {}", code(&body)))?;
            let retry_after: i64 = response.header("retry-after").and_then(|v| v.parse().ok()).unwrap_or(0);
            crate::http::require(retry_after >= 1, format!("retry-after header={:?}", response.header("retry-after")))?;
            let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
            let cooldown_until: u64 = response
                .header("x-opencode-router-cooldown-until")
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            crate::http::require(
                cooldown_until > now_ms,
                format!("x-opencode-router-cooldown-until={:?}", response.header("x-opencode-router-cooldown-until")),
            )?;
            Ok::<_, BoxError>(format!("429 all_providers_rate_limited, retry-after={retry_after}s, cooldown-until set"))
        }
        .await;
        let _ = h.mock_reset('a').await;
        let _ = h.mock_reset('b').await;
        result
    })
    .await;

    let _: Res<()> = Ok(());
}
