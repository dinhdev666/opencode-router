//! Logs, stats, exports, live SSE events and log-filter validation.

use serde_json::json;

use crate::harness::{Harness, MODEL};
use crate::http::{BoxError, Res};
use crate::report::Reporter;

fn code(body: &serde_json::Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

pub async fn run(h: &Harness, r: &mut Reporter) {
    r.check(
        "logs captured with tokens, surfaces and attempts",
        || async {
            let body = h.get("/logs?limit=200").await?;
            let total = body["total"].as_u64().unwrap_or(0);
            crate::http::require(total > 20, format!("expected >20 logs, got {total}"))?;
            let logs = body["logs"].as_array().cloned().unwrap_or_default();
            crate::http::require(
                logs.iter()
                    .any(|log| log["totalTokens"].as_u64().unwrap_or(0) > 0),
                "expected token usage on logs",
            )?;
            crate::http::require(
                logs.iter()
                    .any(|log| log["attempts"].as_u64().unwrap_or(0) >= 2),
                "expected multi-attempt log rows",
            )?;
            let surfaces: Vec<&str> = logs
                .iter()
                .filter_map(|log| log["surface"].as_str())
                .collect();
            crate::http::require(
                surfaces.contains(&"chat")
                    && surfaces.contains(&"responses")
                    && surfaces.contains(&"messages"),
                "missing surfaces",
            )?;
            crate::http::require(
                logs.iter()
                    .filter(|log| log["ok"] == true && log["attempts"].as_u64().unwrap_or(0) > 0)
                    .all(|log| !log["providerName"].is_null()),
                "expected provider attribution on successful proxied rows",
            )?;
            let auth = format!("Bearer {}", h.api_key());
            let models = h
                .http_get("/v1/models", &[("authorization", &auth)])
                .await?;
            let models_request_id = models
                .header("x-opencode-router-request-id")
                .ok_or("models response is missing x-opencode-router-request-id")?;
            crate::http::require(
                models.ok(),
                format!("models list failed: {}", models.status),
            )?;
            let _ = models.text();
            let models_row = h
                .find_log_by_id(&models_request_id, 8_000)
                .await?
                .ok_or(format!(
                    "no log row recorded for the /v1/models request {models_request_id}"
                ))?;
            crate::http::require(
                models_row["attempts"] == 0,
                format!("models row attempts={}, expected 0", models_row["attempts"]),
            )?;
            crate::http::require(
                models_row["providerId"].is_null() && models_row["providerName"].is_null(),
                "models rows must not carry provider attribution",
            )?;
            crate::http::require(
                models_row["surface"] == "chat",
                format!(
                    "models row surface={}, expected chat",
                    models_row["surface"]
                ),
            )?;
            Ok::<_, BoxError>(format!(
                "total={total} (models row: attempts=0, no provider)"
            ))
        },
    )
    .await;

    r.check("stats overview aggregates traffic", || async {
        let body = h.get("/stats?window=24h").await?;
        let requests = body["totals"]["requests"].as_u64().unwrap_or(0);
        crate::http::require(
            requests > 20,
            format!("expected requests > 20, got {requests}"),
        )?;
        crate::http::require(
            body["totals"]["tokensTotal"].as_u64().unwrap_or(0) > 0,
            "expected token totals",
        )?;
        crate::http::require(
            body["totals"]["successRate"].as_f64().unwrap_or(0.0) > 0.5,
            format!("success rate too low: {}", body["totals"]["successRate"]),
        )?;
        let requests_last = body["requestsLast60s"].as_u64().unwrap_or(0);
        let errors_last = body["errorsLast60s"].as_u64().unwrap_or(0);
        crate::http::require(
            requests_last > 0,
            format!("requestsLast60s={requests_last}"),
        )?;
        crate::http::require(
            errors_last < requests_last,
            "errorsLast60s cannot exceed requestsLast60s",
        )?;
        crate::http::require(body["series"].is_array(), "series missing")?;
        Ok::<_, BoxError>(format!(
            "requests={requests} tokens={} last60s={requests_last}/{errors_last}",
            body["totals"]["tokensTotal"]
        ))
    })
    .await;

    r.check("request detail exposes attempt timeline", || async {
        let logs = h.get("/logs?limit=100").await?;
        let target = logs["logs"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .find(|log| log["attempts"].as_u64().unwrap_or(0) > 0)
            .ok_or("no proxied log rows with attempts recorded")?;
        let id = target["id"].as_str().unwrap_or("");
        let detail = h.get(&format!("/logs/{id}")).await?;
        let attempts = detail["attempts"].as_array().cloned().unwrap_or_default();
        crate::http::require(!attempts.is_empty(), "no attempts recorded")?;
        crate::http::require(
            attempts.len() as u64 == target["attempts"].as_u64().unwrap_or(0),
            format!(
                "timeline {} != log attempts {}",
                attempts.len(),
                target["attempts"]
            ),
        )?;
        Ok::<_, BoxError>(format!("attempts={}", attempts.len()))
    })
    .await;

    r.check("SSE live events deliver request lifecycle", || async {
        let feed = h.open_event_feed().await?;
        let result = async {
            let response = h
                .gateway(
                    "/v1/chat/completions",
                    json!({"model": MODEL, "messages": [{"role": "user", "content": "live event ping"}], "max_tokens": 8}),
                )
                .await?;
            crate::http::require(response.ok(), format!("gateway status {}", response.status))?;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::time::Instant::now() < deadline {
                if feed.events().iter().any(|(event, _)| event == "request:end") {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
            let events = feed.events();
            crate::http::require(events.iter().any(|(event, _)| event == "request:start"), "missing request:start event")?;
            crate::http::require(events.iter().any(|(event, _)| event == "request:end"), "missing request:end event")?;
            crate::http::require(events.iter().any(|(event, _)| event == "stats"), "missing initial stats frame")?;
            Ok::<_, BoxError>("received request:start + request:end".to_string())
        }
        .await;
        feed.close();
        result
    })
    .await;

    r.check(
        "unauthenticated malformed JSON: 401 missing_api_key, one log row, one start/end pair",
        || async {
            let feed = h.open_event_feed().await?;
            let result = async {
                let before = h.log_total().await?;
                let marker = format!(
                    "e2e-reject-{}",
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_millis())
                        .unwrap_or(0)
                );
                let response = h
                    .gateway_raw(
                        "/v1/chat/completions",
                        "{\"model\":",
                        &[("user-agent", &marker)],
                    )
                    .await?;
                let body = response.json()?;
                crate::http::require(
                    response.status == 401,
                    format!(
                        "expected 401 (auth before body parsing), got {}",
                        response.status
                    ),
                )?;
                crate::http::require(
                    code(&body) == "missing_api_key",
                    format!("unexpected code {}", code(&body)),
                )?;
                let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
                crate::http::require(
                    after == before + 1,
                    format!(
                        "expected exactly one new log row, delta={}",
                        after as i64 - before as i64
                    ),
                )?;
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
                while std::time::Instant::now() < deadline {
                    if feed
                        .events()
                        .iter()
                        .any(|(event, _)| event == "request:end")
                    {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
                let events = feed.events();
                let starts: Vec<_> = events
                    .iter()
                    .filter(|(event, _)| event == "request:start")
                    .collect();
                let ends: Vec<_> = events
                    .iter()
                    .filter(|(event, _)| event == "request:end")
                    .collect();
                crate::http::require(
                    starts.len() == 1,
                    format!("expected 1 request:start, got {}", starts.len()),
                )?;
                crate::http::require(
                    ends.len() == 1,
                    format!("expected 1 request:end, got {}", ends.len()),
                )?;
                let start_id = starts[0].1["id"].as_str().unwrap_or("");
                let end_id = ends[0].1["log"]["id"].as_str().unwrap_or("");
                crate::http::require(
                    start_id == end_id,
                    format!("start/end ids differ: {start_id} vs {end_id}"),
                )?;
                Ok::<_, BoxError>(format!(
                    "401 missing_api_key, log delta 1, start/end {}",
                    &start_id[..start_id.len().min(8)]
                ))
            }
            .await;
            feed.close();
            result
        },
    )
    .await;

    r.check(
        "authenticated malformed JSON: 400 invalid_request_error and one log row",
        || async {
            let before = h.log_total().await?;
            let key = h.api_key();
            let auth = format!("Bearer {key}");
            let response = h
                .gateway_raw(
                    "/v1/chat/completions",
                    "{\"model\":",
                    &[("authorization", &auth)],
                )
                .await?;
            let body = response.json()?;
            crate::http::require(
                response.status == 400,
                format!("expected 400, got {}", response.status),
            )?;
            crate::http::require(
                code(&body) == "invalid_request",
                format!("unexpected code {}", code(&body)),
            )?;
            let after = h.wait_for_log_total_stable(before + 1, 1_000).await?;
            crate::http::require(
                after == before + 1,
                format!(
                    "expected exactly one new log row, delta={}",
                    after as i64 - before as i64
                ),
            )?;
            Ok::<_, BoxError>("400 invalid_request, log delta 1".to_string())
        },
    )
    .await;
    r.check("logs export (json + csv)", || async {
        let json = h
            .admin_resp("GET", "/logs/export?format=json", None)
            .await?;
        crate::http::require(json.ok(), format!("json export {}", json.status))?;
        let csv = h.admin_resp("GET", "/logs/export?format=csv", None).await?;
        let text = csv.text();
        crate::http::require(csv.ok(), format!("csv export {}", csv.status))?;
        let lines = text.split('\n').count();
        crate::http::require(lines > 2, "csv export too small")?;
        Ok::<_, BoxError>(format!("json + csv ok ({lines} lines)"))
    })
    .await;

    r.check("CSV export neutralises formula injection from a user-agent", || async {
        let marker = "=1+1";
        let sent = h
            .gateway_headers(
                "/v1/chat/completions",
                Some(&h.api_key()),
                &json!({"model": MODEL, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 8}),
                &[("user-agent", marker)],
            )
            .await?;
        crate::http::require(sent.ok(), format!("gateway request failed: {}", sent.status))?;
        let mut logged = false;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while std::time::Instant::now() < deadline && !logged {
            let rows = h.get("/logs?limit=10").await?;
            logged = rows["logs"]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .iter()
                .any(|row| row["userAgent"] == marker);
            if !logged {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
        crate::http::require(logged, "the gateway request with the marker user-agent was not logged")?;
        let csv = h.admin_resp("GET", "/logs/export?format=csv", None).await?;
        let text = csv.text();
        crate::http::require(csv.ok(), format!("csv export {}", csv.status))?;
        let line = text
            .split("\r\n")
            .find(|entry| entry.contains(marker))
            .ok_or("marker user-agent missing from the CSV export")?
            .to_string();
        crate::http::require(
            line.contains("'=1+1"),
            format!("formula cell was not prefixed with a quote: {line}"),
        )?;
        let json = h.admin_resp("GET", "/logs/export?format=json", None).await?;
        let payload = json.json()?;
        let total = payload["total"].as_u64().unwrap_or(0);
        if total > 500 {
            crate::http::require(payload["truncated"] == true, format!("export claims no truncation with {total} rows"))?;
            crate::http::require(payload["count"] == 500, format!("export count={}, expected the 500-row cap", payload["count"]))?;
            crate::http::require(csv.header("x-export-truncated").as_deref() == Some("true"), "missing x-export-truncated on a capped export")?;
        } else {
            crate::http::require(payload["truncated"] == false, "export claims truncation below the cap")?;
            crate::http::require(payload["count"] == payload["total"], "count != total below the cap")?;
            crate::http::require(csv.header("x-export-truncated").is_none(), "unexpected truncation header below the cap")?;
        }
        Ok::<_, BoxError>(format!("'=1+1 escaped; count={} total={total}", payload["count"]))
    })
    .await;

    r.check("log query validation rejects junk filters", || async {
        let since = h.admin_resp("GET", "/logs?since=not-a-date", None).await?;
        let since_body = since.json()?;
        crate::http::require(
            since.status == 400,
            format!("expected 400 for since=not-a-date, got {}", since.status),
        )?;
        crate::http::require(
            code(&since_body) == "invalid_request",
            format!("unexpected code {}", code(&since_body)),
        )?;
        let limit = h.admin_resp("GET", "/logs?limit=2.9", None).await?;
        crate::http::require(
            limit.status == 400,
            format!("expected 400 for a fractional limit, got {}", limit.status),
        )?;
        Ok::<_, BoxError>("400 invalid_request for since + fractional limit".to_string())
    })
    .await;

    r.check(
        "B-16: /audit and /activity reject junk limits like /logs",
        || async {
            for path in [
                "/audit?limit=abc",
                "/audit?limit=-1",
                "/activity?limit=0",
                "/activity?limit=1000",
            ] {
                let response = h.admin_resp("GET", path, None).await?;
                let body = response.json()?;
                crate::http::require(
                    response.status == 400,
                    format!("{path} expected 400, got {}", response.status),
                )?;
                crate::http::require(
                    code(&body) == "invalid_request",
                    format!("{path} code={}", code(&body)),
                )?;
            }
            for path in ["/audit", "/audit?limit=20", "/activity?limit=20"] {
                let response = h.admin_resp("GET", path, None).await?;
                crate::http::require(
                    response.ok(),
                    format!("{path} expected 200, got {}", response.status),
                )?;
            }
            Ok::<_, BoxError>("400 for limit=abc/-1/0/1000, defaults still fine".to_string())
        },
    )
    .await;

    r.check("B-18: the log model filter is a case-insensitive contains match with literal % and _", || async {
        let _ = h
            .gateway_headers(
                "/v1/chat/completions",
                Some(&h.api_key()),
                &json!({"model": MODEL, "messages": [{"role": "user", "content": "model filter"}], "max_tokens": 8}),
                &[("user-agent", "e2e-b18-model-filter")],
            )
            .await?;
        let contains = h.get("/logs?model=flint&limit=50").await?;
        let total = contains["total"].as_u64().unwrap_or(0);
        crate::http::require(total > 0, "model=flint matched nothing")?;
        let logs = contains["logs"].as_array().cloned().unwrap_or_default();
        crate::http::require(logs.len() as u64 == total.min(50), format!("page={} vs total={total}", logs.len()))?;
        crate::http::require(
            logs.iter().all(|row| row["model"].as_str().unwrap_or("").to_lowercase().contains("flint")),
            "a contains filter returned a row without the substring",
        )?;
        let upper = h.get("/logs?model=FLINT&limit=5").await?;
        crate::http::require(upper["total"].as_u64().unwrap_or(0) == total, "case-insensitive match failed")?;
        let wildcard = h.get("/logs?model=%25&limit=50").await?;
        let total_logs = h.log_total().await?;
        crate::http::require(wildcard["total"] == 0, format!("model=% matched {} rows; % must be literal", wildcard["total"]))?;
        crate::http::require((wildcard["total"].as_u64().unwrap_or(0)) < total_logs, "model=% behaved like a wildcard")?;
        let underscore = h.get("/logs?model=_&limit=5").await?;
        crate::http::require(underscore["total"] == 0, format!("model=_ matched {} rows; _ must be literal", underscore["total"]))?;
        Ok::<_, BoxError>(format!("flint={total} (== page), FLINT={total}, percent=0, underscore=0"))
    })
    .await;

    let _: Res<()> = Ok(());
}
