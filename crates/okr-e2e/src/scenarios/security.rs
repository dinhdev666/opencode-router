//! Metrics, login brute-force guard, gateway auth-failure throttle, secret rotation and
//! response security headers.

use serde_json::json;

use crate::harness::{Harness, METRICS_TOKEN, MODEL};
use crate::http::{BoxError, Res};
use crate::report::Reporter;

fn code(body: &serde_json::Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

pub async fn run(h: &Harness, r: &mut Reporter) {
    r.check(
        "C4: /metrics is token-gated and exposes Prometheus text",
        || async {
            let unauthenticated = h.http_get("/metrics", &[]).await?;
            crate::http::require(
                unauthenticated.status == 401,
                format!(
                    "expected 401 without a token, got {}",
                    unauthenticated.status
                ),
            )?;
            let wrong = h
                .http_get("/metrics", &[("authorization", "Bearer not-the-token")])
                .await?;
            crate::http::require(
                wrong.status == 401,
                format!("expected 401 for a wrong token, got {}", wrong.status),
            )?;
            let bearer = format!("Bearer {METRICS_TOKEN}");
            let response = h
                .http_get("/metrics", &[("authorization", &bearer)])
                .await?;
            crate::http::require(
                response.status == 200,
                format!("expected 200, got {}", response.status),
            )?;
            crate::http::require(
                response
                    .header("content-type")
                    .unwrap_or_default()
                    .starts_with("text/plain"),
                format!(
                    "unexpected content-type {:?}",
                    response.header("content-type")
                ),
            )?;
            crate::http::require(
                response.header("cache-control").as_deref() == Some("no-store"),
                "metrics must not be cached",
            )?;
            let text = response.text();
            for line in [
                "opencode_router_up 1",
                "opencode_router_active_requests",
                "opencode_router_requests{surface=\"chat\"}",
                "opencode_router_provider_health{",
                "opencode_router_storage_rows{table=\"request_logs\"}",
            ] {
                crate::http::require(text.contains(line), format!("missing metric line {line}"))?;
            }
            let non_finite = regex::Regex::new(r"\b(NaN|Infinity)\b").unwrap();
            crate::http::require(
                !non_finite.is_match(&text),
                "metrics payload contains a non-finite value",
            )?;
            crate::http::require(
                !text.contains("okr-"),
                "metrics payload leaked a gateway key",
            )?;
            let before = h.log_total().await?;
            let scrape = h
                .http_get("/metrics", &[("x-metrics-token", METRICS_TOKEN)])
                .await?;
            crate::http::require(
                scrape.ok(),
                format!("X-Metrics-Token scrape failed: {}", scrape.status),
            )?;
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            crate::http::require(
                h.log_total().await? == before,
                "a metrics scrape wrote a request log row",
            )?;
            Ok::<_, BoxError>("prometheus text, 401 without token, no log row".to_string())
        },
    )
    .await;

    r.check(
        "C4: /metrics answers 404 when METRICS_TOKEN is unset",
        || async {
            let alt = h.start_alt(&[]).await?;
            let result = async {
                let response = alt.request("GET", "/metrics", &[], None).await?;
                crate::http::require(
                    response.status == 404,
                    format!("expected 404, got {}", response.status),
                )?;
                Ok::<_, BoxError>("404 when disabled".to_string())
            }
            .await;
            alt.stop().await;
            result
        },
    )
    .await;

    r.check(
        "rotate-secret refuses with 409 when ROUTER_SECRET is set and keeps sessions",
        || async {
            let alt = h.start_alt(&[("ROUTER_SECRET", "e2e-alt-secret")]).await?;
            let result = async {
                let cookie = alt.login("123456").await?;
                let rotate = alt
                    .admin("POST", "/admin/api/settings/rotate-secret", &cookie, None)
                    .await?;
                let body = rotate.json()?;
                crate::http::require(
                    rotate.status == 409,
                    format!("expected 409, got {}: {body}", rotate.status),
                )?;
                crate::http::require(
                    code(&body) == "secret_from_env",
                    format!("unexpected code {}", code(&body)),
                )?;
                let after = alt
                    .admin("GET", "/admin/api/bootstrap", &cookie, None)
                    .await?;
                crate::http::require(
                    after.ok(),
                    format!(
                        "the refused rotation deleted sessions (bootstrap {})",
                        after.status
                    ),
                )?;
                Ok::<_, BoxError>("409 secret_from_env, session intact".to_string())
            }
            .await;
            alt.stop().await;
            result
        },
    )
    .await;

    r.check(
        "rotate-secret generates a new secret and invalidates sessions when ROUTER_SECRET is empty",
        || async {
            let alt = h.start_alt(&[]).await?;
            let result = async {
                let cookie = alt.login("123456").await?;
                let rotate = alt
                    .admin("POST", "/admin/api/settings/rotate-secret", &cookie, None)
                    .await?;
                let body = rotate.json()?;
                crate::http::require(
                    rotate.ok(),
                    format!("rotate-secret failed: {}: {body}", rotate.status),
                )?;
                crate::http::require(
                    body["secret"]
                        .as_str()
                        .map(|s| s.len() >= 16)
                        .unwrap_or(false),
                    format!("unexpected secret payload: {body}"),
                )?;
                crate::http::require(
                    rotate.header("cache-control").as_deref() == Some("no-store"),
                    "rotate-secret must be no-store",
                )?;
                let stale = alt
                    .admin("GET", "/admin/api/bootstrap", &cookie, None)
                    .await?;
                crate::http::require(
                    stale.status == 401,
                    format!("old session still works after rotate ({})", stale.status),
                )?;
                let relogin = alt.login("123456").await?;
                crate::http::require(!relogin.is_empty(), "login after rotate-secret failed")?;
                Ok::<_, BoxError>(
                    "secret rotated, sessions invalidated, password login still works".to_string(),
                )
            }
            .await;
            alt.stop().await;
            result
        },
    )
    .await;

    r.check(
        "login brute-force guard → 429 with Retry-After after 10 failures",
        || async {
            let alt = h.start_alt(&[]).await?;
            let result = async {
                let mut statuses = Vec::new();
                let mut retry_after_detail = String::new();
                for index in 0..11 {
                    let response = alt
                        .post_json(
                            "/admin/api/login",
                            &json!({"password": format!("wrong-{index}")}),
                            &[],
                        )
                        .await?;
                    statuses.push(response.status);
                    if response.status == 429 {
                        let header = response.header("retry-after").unwrap_or_default();
                        let body = response.json()?;
                        crate::http::require(
                            code(&body) == "too_many_attempts",
                            format!("unexpected code {}", code(&body)),
                        )?;
                        let retry_after = body["error"]["retryAfter"].as_u64().unwrap_or(0);
                        crate::http::require(
                            retry_after >= 1,
                            format!("body retryAfter={retry_after}"),
                        )?;
                        crate::http::require(
                            header == retry_after.to_string(),
                            format!("retry-after header {header} != body retryAfter {retry_after}"),
                        )?;
                        retry_after_detail = format!("Retry-After={header}");
                    } else {
                        let _ = response.text();
                    }
                }
                crate::http::require(
                    statuses[..10].iter().all(|status| *status == 401),
                    format!("expected ten 401s first, got {statuses:?}"),
                )?;
                crate::http::require(
                    statuses[10] == 429,
                    format!("expected the 11th attempt to be 429, got {statuses:?}"),
                )?;
                Ok::<_, BoxError>(format!(
                    "401×10 then 429 with {retry_after_detail} header + body retryAfter"
                ))
            }
            .await;
            alt.stop().await;
            result
        },
    )
    .await;

    r.check("gateway auth-failure throttle: 21st bad credential answers 429 too_many_requests with no log row", || async {
        let alt = h.start_alt(&[]).await?;
        let result = async {
            let cookie = alt.login("123456").await?;
            let created = alt
                .admin("POST", "/admin/api/keys", &cookie, Some(&json!({"name": "throttle"})))
                .await?;
            let key = created.json()?["plaintext"].as_str().unwrap_or("").to_string();
            let before = alt.log_total(&cookie).await?;
            let mut statuses = Vec::new();
            for _ in 0..21 {
                let body = serde_json::to_vec(&json!({"model": MODEL, "messages": [{"role": "user", "content": "hi"}]}))?;
                let response = alt
                    .request(
                        "POST",
                        "/v1/chat/completions",
                        &[("content-type", "application/json"), ("authorization", "Bearer okr-bad-credential")],
                        Some(body),
                    )
                    .await?;
                let _ = response.text();
                statuses.push(response.status);
            }
            crate::http::require(
                statuses[..20].iter().all(|status| *status == 401),
                format!("expected 20 401s, got {statuses:?}"),
            )?;
            crate::http::require(statuses[20] == 429, format!("expected the 21st rejection to be 429, got {statuses:?}"))?;
            let body = serde_json::to_vec(&json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}))?;
            let auth = format!("Bearer {key}");
            let throttled = alt
                .request(
                    "POST",
                    "/v1/chat/completions",
                    &[("content-type", "application/json"), ("authorization", "Bearer okr-bad-credential")],
                    Some(body.clone()),
                )
                .await?;
            let throttled_body = throttled.json()?;
            crate::http::require(throttled.status == 429, format!("expected retry 429, got {}", throttled.status))?;
            crate::http::require(code(&throttled_body) == "too_many_requests", format!("unexpected code {}", code(&throttled_body)))?;
            let retry_after: i64 = throttled.header("retry-after").and_then(|v| v.parse().ok()).unwrap_or(0);
            crate::http::require(retry_after >= 1, "throttle response needs a whole-second Retry-After")?;
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            let after = alt.log_total(&cookie).await?;
            crate::http::require(
                after == before + 20,
                format!("throttled rejections wrote log rows: delta={}", after as i64 - before as i64),
            )?;
            let valid = alt
                .request(
                    "POST",
                    "/v1/chat/completions",
                    &[("content-type", "application/json"), ("authorization", &auth)],
                    Some(body),
                )
                .await?;
            let valid_body = valid.json()?;
            crate::http::require(
                valid.status != 429,
                format!("a valid key was throttled: {}", valid.status),
            )?;
            // A fresh server has no providers configured, so an authenticated request
            // reaches the routing stage and answers 503 no_provider_configured.
            crate::http::require(
                valid.status == 503 && code(&valid_body) == "no_provider_configured",
                format!("a valid key did not pass authentication: {} {valid_body}", valid.status),
            )?;
            Ok::<_, BoxError>("20 rejections logged, 21st + over-budget 429 without a row, valid key passes auth".to_string())
        }
        .await;
        alt.stop().await;
        result
    })
    .await;

    r.check(
        "dashboard and gateway replies carry security headers and CSP without unsafe-eval",
        || async {
            for path in ["/login", "/health"] {
                let response = h.http_get(path, &[]).await?;
                for (name, value) in [
                    ("x-content-type-options", "nosniff"),
                    ("x-frame-options", "DENY"),
                    ("referrer-policy", "same-origin"),
                ] {
                    crate::http::require(
                        response.header(name).as_deref() == Some(value),
                        format!("{path} {name}={:?}", response.header(name)),
                    )?;
                }
                let csp = response
                    .header("content-security-policy")
                    .unwrap_or_default();
                crate::http::require(
                    csp.contains("default-src 'self'"),
                    format!("{path} CSP missing default-src: {csp}"),
                )?;
                crate::http::require(
                    csp.contains("script-src"),
                    format!("{path} CSP missing script-src: {csp}"),
                )?;
                let stripped = csp.replace("wasm-unsafe-eval", "");
                crate::http::require(
                    !stripped.contains("'unsafe-eval'"),
                    format!("{path} CSP allows unsafe-eval: {csp}"),
                )?;
                crate::http::require(
                    !stripped.contains("'unsafe-inline'") || csp.contains("sha256-"),
                    format!("{path} CSP allows unsafe-inline without a hash: {csp}"),
                )?;
            }
            Ok::<_, BoxError>(
                "nosniff + DENY + same-origin + CSP on /login and /health".to_string(),
            )
        },
    )
    .await;

    let _: Res<()> = Ok(());
}
