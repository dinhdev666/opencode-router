//! Gateway CORS (§2.8): preflight, actual responses, disallowed origins and boot validation.

use serde_json::json;

use crate::harness::{Harness, CORS_DISALLOWED_ORIGIN, CORS_ORIGIN, MODEL};
use crate::http::{BoxError, Res};
use crate::report::Reporter;

fn code(body: &serde_json::Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

pub async fn run(h: &Harness, r: &mut Reporter) {
    r.check(
        "C1: an allowlisted CORS preflight answers 204 without auth, a log row or events",
        || async {
            let feed = h.open_event_feed().await?;
            let result = async {
                let before = h.log_total().await?;
                let preflight = h
                    .gateway_request(
                        "OPTIONS",
                        "/v1/chat/completions",
                        None,
                        &[
                            ("origin", CORS_ORIGIN),
                            ("access-control-request-method", "POST"),
                            (
                                "access-control-request-headers",
                                "authorization, content-type, x-stainless-lang",
                            ),
                            ("user-agent", "e2e-c1-preflight"),
                        ],
                    )
                    .await?;
                let _ = preflight.text();
                crate::http::require(
                    preflight.status == 204,
                    format!("expected 204, got {}", preflight.status),
                )?;
                crate::http::require(
                    preflight.header("access-control-allow-origin").as_deref() == Some(CORS_ORIGIN),
                    format!(
                        "allow-origin={:?}",
                        preflight.header("access-control-allow-origin")
                    ),
                )?;
                crate::http::require(
                    preflight
                        .header("access-control-allow-methods")
                        .unwrap_or_default()
                        .contains("POST"),
                    format!(
                        "allow-methods={:?}",
                        preflight.header("access-control-allow-methods")
                    ),
                )?;
                crate::http::require(
                    preflight
                        .header("access-control-allow-headers")
                        .unwrap_or_default()
                        .contains("x-stainless-lang"),
                    format!(
                        "allow-headers={:?}",
                        preflight.header("access-control-allow-headers")
                    ),
                )?;
                crate::http::require(
                    preflight.header("access-control-max-age").as_deref() == Some("600"),
                    format!("max-age={:?}", preflight.header("access-control-max-age")),
                )?;
                crate::http::require(
                    preflight
                        .header("vary")
                        .unwrap_or_default()
                        .to_lowercase()
                        .contains("origin"),
                    format!("vary={:?}", preflight.header("vary")),
                )?;
                crate::http::require(
                    preflight
                        .header("access-control-allow-credentials")
                        .is_none(),
                    "a preflight must never allow credentials",
                )?;
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                let after = h.log_total().await?;
                crate::http::require(
                    after == before,
                    format!(
                        "the preflight wrote {} log row(s)",
                        after as i64 - before as i64
                    ),
                )?;
                let lifecycle: Vec<_> = feed
                    .events()
                    .into_iter()
                    .filter(|(event, _)| event == "request:start" || event == "request:end")
                    .collect();
                crate::http::require(
                    lifecycle.is_empty(),
                    format!("the preflight emitted {} request event(s)", lifecycle.len()),
                )?;
                Ok::<_, BoxError>(
                    "204 + allow-origin/methods/headers/max-age/vary, 0 log rows, 0 events"
                        .to_string(),
                )
            }
            .await;
            feed.close();
            result
        },
    )
    .await;

    r.check("C1: an allowlisted origin gets CORS headers on buffered, streamed and error replies", || async {
        let snapshot = h.only_providers(&["primary"]).await?;
        let result = async {
            let buffered = h
                .gateway_headers(
                    "/v1/chat/completions",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                    &[("origin", CORS_ORIGIN), ("user-agent", "e2e-c1-buffered")],
                )
                .await?;
            let _ = buffered.text();
            crate::http::require(buffered.ok(), format!("buffered status {}", buffered.status))?;
            crate::http::require(
                buffered.header("access-control-allow-origin").as_deref() == Some(CORS_ORIGIN),
                format!("buffered allow-origin={:?}", buffered.header("access-control-allow-origin")),
            )?;
            crate::http::require(
                buffered.header("vary").unwrap_or_default().to_lowercase().contains("origin"),
                format!("buffered vary={:?}", buffered.header("vary")),
            )?;
            let exposed = buffered.header("access-control-expose-headers").unwrap_or_default();
            crate::http::require(
                exposed.contains("x-opencode-router-provider") && exposed.contains("retry-after"),
                format!("expose-headers={exposed}"),
            )?;
            let streamed = h
                .gateway_headers(
                    "/v1/chat/completions",
                    Some(&h.api_key()),
                    &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "stream": true, "max_tokens": 8}),
                    &[("origin", CORS_ORIGIN)],
                )
                .await?;
            let streamed_text = streamed.text();
            crate::http::require(streamed.ok(), format!("streamed status {}", streamed.status))?;
            crate::http::require(!streamed_text.is_empty(), "streamed reply was empty")?;
            crate::http::require(
                streamed.header("access-control-allow-origin").as_deref() == Some(CORS_ORIGIN),
                format!("hijacked streamed reply allow-origin={:?}", streamed.header("access-control-allow-origin")),
            )?;
            crate::http::require(
                streamed.header("vary").unwrap_or_default().to_lowercase().contains("origin"),
                format!("hijacked streamed reply vary={:?}", streamed.header("vary")),
            )?;
            let bad = h
                .gateway_headers(
                    "/v1/chat/completions",
                    Some(&h.api_key()),
                    &json!({"messages": []}),
                    &[("origin", CORS_ORIGIN)],
                )
                .await?;
            let bad_body = bad.json()?;
            crate::http::require(bad.status == 400 && code(&bad_body) == "model_required", format!("error status {}", bad.status))?;
            crate::http::require(
                bad.header("access-control-allow-origin").as_deref() == Some(CORS_ORIGIN),
                format!("error envelope allow-origin={:?}", bad.header("access-control-allow-origin")),
            )?;
            Ok::<_, BoxError>("buffered + hijacked streamed + 400 envelope carry allow-origin/vary/expose".to_string())
        }
        .await;
        h.restore_providers(&snapshot).await?;
        result
    })
    .await;

    r.check("C1: a disallowed or absent origin behaves exactly as before CORS", || async {
        let before = h.log_total().await?;
        let key = h.api_key();
        let auth = format!("Bearer {key}");
        let disallowed = h
            .gateway_request(
                "OPTIONS",
                "/v1/chat/completions",
                None,
                &[("origin", CORS_DISALLOWED_ORIGIN), ("authorization", &auth)],
            )
            .await?;
        let _ = disallowed.text();
        crate::http::require(disallowed.status == 405, format!("disallowed OPTIONS expected 405, got {}", disallowed.status))?;
        crate::http::require(disallowed.header("allow").as_deref() == Some("POST"), format!("Allow={:?}", disallowed.header("allow")))?;
        crate::http::require(
            disallowed.header("access-control-allow-origin").is_none(),
            "a disallowed origin must not receive allow-origin",
        )?;
        let no_origin = h
            .gateway_request(
                "OPTIONS",
                "/v1/chat/completions",
                None,
                &[("authorization", &auth)],
            )
            .await?;
        let _ = no_origin.text();
        crate::http::require(no_origin.status == 405, format!("origin-less OPTIONS expected 405, got {}", no_origin.status))?;
        crate::http::require(no_origin.header("access-control-allow-origin").is_none(), "an origin-less OPTIONS gained CORS headers")?;
        let actual = h
            .gateway_headers(
                "/v1/chat/completions",
                Some(&key),
                &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                &[("origin", CORS_DISALLOWED_ORIGIN), ("user-agent", "e2e-c1-disallowed")],
            )
            .await?;
        let _ = actual.text();
        crate::http::require(actual.ok(), format!("actual request status {}", actual.status))?;
        crate::http::require(actual.header("access-control-allow-origin").is_none(), "actual reply gained allow-origin")?;
        crate::http::require(actual.header("vary").is_none(), format!("actual reply gained vary={:?}", actual.header("vary")))?;
        let anonymous_get = h
            .gateway_request(
                "GET",
                "/v1/models",
                None,
                &[("origin", CORS_DISALLOWED_ORIGIN), ("user-agent", "e2e-c1-anon-get")],
            )
            .await?;
        let anonymous_body = anonymous_get.json()?;
        crate::http::require(anonymous_get.status == 401, format!("anonymous GET expected 401, got {}", anonymous_get.status))?;
        crate::http::require(code(&anonymous_body) == "missing_api_key", format!("anonymous GET code={}", code(&anonymous_body)))?;
        crate::http::require(anonymous_get.header("access-control-allow-origin").is_none(), "the anonymous GET gained allow-origin")?;
        let after = h.wait_for_log_total_stable(before + 4, 1_000).await?;
        crate::http::require(after == before + 4, format!("expected 4 ordinary log rows, delta={}", after as i64 - before as i64))?;
        Ok::<_, BoxError>("405 + Allow: POST, no access-control-*, anonymous GET 401, 4 log rows".to_string())
    })
    .await;

    r.check(
        "C1: a malformed GATEWAY_CORS_ORIGINS aborts the boot without echoing the value",
        || async {
            let (code, output) = h
                .expect_boot_failure(&[(
                    "GATEWAY_CORS_ORIGINS",
                    "https://fine.e2e.example,https://secret-value.e2e.example/path",
                )])
                .await?;
            crate::http::require(
                code.map(|value| value != 0).unwrap_or(false),
                format!("expected a non-zero exit, got {code:?}"),
            )?;
            crate::http::require(
                output.contains("GATEWAY_CORS_ORIGINS entry 2"),
                format!(
                    "boot message did not name the offending entry: {}",
                    output.chars().take(300).collect::<String>()
                ),
            )?;
            crate::http::require(
                !output.contains("secret-value"),
                "the boot log echoed the rejected origin value",
            )?;
            Ok::<_, BoxError>(format!("exit {code:?}, entry 2 named, value not echoed"))
        },
    )
    .await;

    let _: Res<()> = Ok(());
}
