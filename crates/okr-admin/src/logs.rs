//! /admin/api/logs: filtered query, detail with attempts, clear/prune and exports
//! (ported from src/admin/logs.ts).

use axum::body::{Body, Bytes};
use axum::extract::{Path, RawQuery, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use axum::Extension;
use chrono::{SecondsFormat, TimeZone, Utc};
use okr_core::types::*;
use serde_json::{json, Value};

use crate::stats::{clear_heartbeat_memo, clear_stats_cache};
use crate::util::*;
use crate::{AdminState, DbExt};

const CSV_COLUMNS: &[&str] = &[
    "id",
    "ts",
    "keyId",
    "keyName",
    "providerId",
    "providerName",
    "model",
    "surface",
    "stream",
    "status",
    "ok",
    "errorCode",
    "errorMessage",
    "latencyMs",
    "ttfbMs",
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "reasoningTokens",
    "cachedTokens",
    "attempts",
    "clientIp",
    "userAgent",
    "upstreamRequestId",
];

fn iso_from_ms(ts: i64) -> String {
    Utc.timestamp_millis_opt(ts)
        .single()
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

fn csv_opt_i64(value: Option<i64>) -> String {
    value.map(|v| v.to_string()).unwrap_or_default()
}

fn row_csv_values(row: &RequestLogRow) -> Vec<String> {
    vec![
        csv_escape(Some(&row.id)),
        row.ts.to_string(),
        csv_escape(row.key_id.as_deref()),
        csv_escape(row.key_name.as_deref()),
        csv_escape(row.provider_id.as_deref()),
        csv_escape(row.provider_name.as_deref()),
        csv_escape(row.model.as_deref()),
        csv_escape(Some(row.surface.as_str())),
        row.stream.to_string(),
        row.status.to_string(),
        row.ok.to_string(),
        csv_escape(row.error_code.as_deref()),
        csv_escape(row.error_message.as_deref()),
        csv_opt_i64(row.latency_ms),
        csv_opt_i64(row.ttfb_ms),
        row.input_tokens.to_string(),
        row.output_tokens.to_string(),
        row.total_tokens.to_string(),
        row.reasoning_tokens.to_string(),
        row.cached_tokens.to_string(),
        row.attempts.to_string(),
        csv_escape(row.client_ip.as_deref()),
        csv_escape(row.user_agent.as_deref()),
        csv_escape(row.upstream_request_id.as_deref()),
        csv_escape(Some(&iso_from_ms(row.ts))),
    ]
}

fn to_csv(rows: &[RequestLogRow]) -> String {
    let header: Vec<&str> = CSV_COLUMNS
        .iter()
        .copied()
        .chain(std::iter::once("iso"))
        .collect();
    let mut out = header.join(",");
    out.push_str("\r\n");
    for row in rows {
        let cells = row_csv_values(row);
        out.push_str(&cells.join(","));
        out.push_str("\r\n");
    }
    out
}

fn synthesized_attempt(row: &RequestLogRow) -> Vec<AttemptRow> {
    if row.attempts != 1 {
        return Vec::new();
    }
    let Some(provider_id) = &row.provider_id else {
        return Vec::new();
    };
    vec![AttemptRow {
        id: format!("{}:attempt-1", row.id),
        request_id: row.id.clone(),
        ts: row.ts,
        provider_id: provider_id.clone(),
        provider_name: row.provider_name.clone(),
        attempt: 1,
        status: Some(row.status),
        ok: row.ok,
        error_code: row.error_code.clone(),
        error_message: row.error_message.clone(),
        latency_ms: row.latency_ms,
        upstream_request_id: None,
    }]
}

fn stamp() -> String {
    Utc::now()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
        .replace([':', '.'], "-")
}

pub async fn list_logs(
    State(state): State<AdminState>,
    RawQuery(raw_query): RawQuery,
) -> AdminResult<Response> {
    let pairs = parse_query(raw_query.as_deref());
    let query = parse_log_query(&pairs)?;
    let limit = query.limit.unwrap_or(50);
    let offset = query.offset.unwrap_or(0);
    let page = state.repo.list_logs(&query).or500()?;
    Ok(json_response(json!({
        "logs": page.rows,
        "total": page.total,
        "limit": limit,
        "offset": offset,
    })))
}

pub async fn export_logs(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    RawQuery(raw_query): RawQuery,
) -> AdminResult<Response> {
    let pairs = parse_query(raw_query.as_deref());
    let mut query = parse_log_query(&pairs)?;
    let raw_format = as_string(
        query_one(&pairs, "format")
            .map(|s| Value::String(s.to_string()))
            .as_ref(),
    )
    .unwrap_or_else(|| "json".to_string());
    let format = raw_format.to_ascii_lowercase();
    if format != "json" && format != "csv" && format != "ndjson" {
        return fail(400, "invalid_request", "format must be json, csv or ndjson");
    }
    let stamp = stamp();
    if format == "ndjson" {
        query.limit = Some(500);
        query.offset = Some(0);
        audit(
            &state,
            "log.export",
            None,
            Some("format=ndjson streaming"),
            Some(&info),
            None,
        );
        let disposition = format!("attachment; filename=\"opencode-router-logs-{stamp}.ndjson\"");
        let state_for_stream = state.clone();
        let stream = async_stream::stream! {
            let mut offset = 0i64;
            loop {
                let mut page_query = query.clone();
                page_query.offset = Some(offset);
                let page = match state_for_stream.repo.list_logs(&page_query) {
                    Ok(page) => page,
                    Err(error) => {
                        tracing::error!(error = %error, "admin database operation failed");
                        break;
                    }
                };
                if page.rows.is_empty() {
                    break;
                }
                let mut chunk = String::new();
                for row in &page.rows {
                    match serde_json::to_string(row) {
                        Ok(line) => chunk.push_str(&line),
                        Err(_) => continue,
                    }
                    chunk.push('\n');
                }
                let count = page.rows.len() as i64;
                yield Ok::<Bytes, std::io::Error>(Bytes::from(chunk));
                offset += count;
                if count < 500 || offset >= page.total {
                    break;
                }
            }
        };
        let mut response = Response::new(Body::from_stream(stream));
        *response.status_mut() = StatusCode::OK;
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
        );
        response.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition)
                .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
        );
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Ok(response);
    }
    query.limit = Some(500);
    query.offset = Some(0);
    let page = state.repo.list_logs(&query).or500()?;
    let truncated = page.total > page.rows.len() as i64;
    audit(
        &state,
        "log.export",
        None,
        Some(&format!(
            "format={format} rows={} total={}",
            page.rows.len(),
            page.total
        )),
        Some(&info),
        None,
    );
    let mut response = if format == "csv" {
        let body = to_csv(&page.rows);
        let mut response = Response::new(Body::from(body));
        *response.status_mut() = StatusCode::OK;
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/csv; charset=utf-8"),
        );
        let disposition = format!("attachment; filename=\"opencode-router-logs-{stamp}.csv\"");
        response.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition)
                .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
        );
        response
    } else {
        let body = serde_json::to_string_pretty(&json!({
            "exportedAt": now_ms(),
            "total": page.total,
            "count": page.rows.len(),
            "truncated": truncated,
            "logs": page.rows,
        }))
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
        let mut response = Response::new(Body::from(body));
        *response.status_mut() = StatusCode::OK;
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        let disposition = format!("attachment; filename=\"opencode-router-logs-{stamp}.json\"");
        response.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition)
                .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
        );
        response
    };
    if truncated {
        response
            .headers_mut()
            .insert("x-export-truncated", HeaderValue::from_static("true"));
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

pub async fn get_log(
    State(state): State<AdminState>,
    Path(id): Path<String>,
) -> AdminResult<Response> {
    let Some(row) = state.repo.get_log(&id).or500()? else {
        return fail(404, "log_not_found", format!("Log \"{id}\" not found"));
    };
    let stored = state.repo.list_attempts(&id).or500()?;
    let attempts = if stored.is_empty() {
        synthesized_attempt(&row)
    } else {
        stored
    };
    Ok(json_response(json!({ "log": row, "attempts": attempts })))
}

pub async fn clear_logs_handler(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let removed = state.repo.clear_logs().or500()?;
    clear_stats_cache(&state);
    clear_heartbeat_memo(&state);
    *state
        .metrics_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    audit(
        &state,
        "log.clear",
        None,
        Some(&format!("removed={removed}")),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "ok": true, "removed": removed })))
}

pub async fn prune_logs_handler(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let parsed = as_strict_int(body.get("days"));
    let Some(days) = parsed else {
        return fail(
            400,
            "invalid_request",
            "days must be an integer between 1 and 3650",
        );
    };
    if !(1..=3650).contains(&days) {
        return fail(
            400,
            "invalid_request",
            "days must be an integer between 1 and 3650",
        );
    }
    let cutoff = now_ms() - days * 24 * 60 * 60 * 1000;
    let removed = state.repo.delete_logs_before(cutoff).or500()?;
    clear_stats_cache(&state);
    clear_heartbeat_memo(&state);
    *state
        .metrics_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    audit(
        &state,
        "log.prune",
        None,
        Some(&format!("days={days} removed={removed}")),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "removed": removed })))
}
