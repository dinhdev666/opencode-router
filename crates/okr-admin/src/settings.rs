//! /admin/api/settings: settings view/patch, password change, session revocation,
//! signing-secret rotation, alerts test and the audit log/export
//! (ported from src/admin/settings.ts).

use axum::body::Body;
use axum::extract::{Path, RawQuery, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::Response;
use axum::Extension;
use chrono::{SecondsFormat, TimeZone, Utc};
use okr_core::crypto::random_hex;
use okr_core::settings::{SETTING_MODELS_SYNCED_AT, SETTING_MODELS_SYNC_PROVIDER_ID};
use okr_core::types::now_ms;
use okr_db::AuditQuery;
use serde_json::{json, Value};

use crate::alerts::send_test_alert;
use crate::transfer::{clear_transfer_attempts, finish_password_attempt, reserve_password_attempt};
use crate::util::*;
use crate::{AdminState, DbExt};

const AUDIT_FILTER_FIELDS: &[&str] = &[
    "action", "actor", "since", "until", "limit", "offset", "format",
];
const MAX_AUDIT_FILTER_CHARS: usize = 200;

fn settings_view(state: &AdminState) -> AdminResult<(serde_json::Map<String, Value>, bool)> {
    let all = state.repo.all_settings().or500()?;
    Ok(sanitize_settings(&all))
}

struct AuditFilter {
    action: Option<String>,
    actor: Option<String>,
    since: Option<i64>,
    until: Option<i64>,
    limit: i64,
    offset: i64,
}

fn audit_filter(pairs: &[(String, String)]) -> AdminResult<AuditFilter> {
    reject_repeated_query(pairs, AUDIT_FILTER_FIELDS)?;
    let as_query_string = |field: &str| -> Option<String> {
        let raw = query_one(pairs, field)?;
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    };
    let action = as_query_string("action");
    let actor = as_query_string("actor");
    if let Some(action) = &action {
        if action.chars().count() > MAX_AUDIT_FILTER_CHARS {
            return fail(
                400,
                "invalid_request",
                format!("action must be at most {MAX_AUDIT_FILTER_CHARS} characters"),
            );
        }
    }
    if let Some(actor) = &actor {
        if actor.chars().count() > MAX_AUDIT_FILTER_CHARS {
            return fail(
                400,
                "invalid_request",
                format!("actor must be at most {MAX_AUDIT_FILTER_CHARS} characters"),
            );
        }
    }
    let limit = match query_one(pairs, "limit") {
        None => 100,
        Some(v) => query_int(v, "limit", 1, 500)?,
    };
    let offset = match query_one(pairs, "offset") {
        None => 0,
        Some(v) => query_int(v, "offset", 0, 1_000_000)?,
    };
    Ok(AuditFilter {
        action,
        actor,
        since: query_timestamp(query_one(pairs, "since"), "since")?,
        until: query_timestamp(query_one(pairs, "until"), "until")?,
        limit,
        offset,
    })
}

fn stamp() -> String {
    Utc::now()
        .to_rfc3339_opts(SecondsFormat::Millis, true)
        .replace([':', '.'], "-")
}

fn iso_from_ms(ts: i64) -> String {
    Utc.timestamp_millis_opt(ts)
        .single()
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_else(|| "1970-01-01T00:00:00.000Z".to_string())
}

pub async fn get_settings(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
) -> AdminResult<Response> {
    let current_id = info.session.as_ref().map(|s| s.id.clone());
    let rows = state.repo.list_sessions().or500()?;
    let sessions: Vec<Value> = rows
        .iter()
        .map(|session| {
            json!({
                "id": session.id,
                "createdAt": session.created_at,
                "expiresAt": session.expires_at,
                "lastSeenAt": session.last_seen_at,
                "clientIp": session.client_ip,
                "userAgent": session.user_agent,
                "current": current_id.as_deref() == Some(session.id.as_str()),
            })
        })
        .collect();
    let (settings, password_set) = settings_view(&state)?;
    let table_counts = state.repo.table_counts().or500()?;
    let models_enabled = state.repo.count_enabled_models().or500()?;
    let active_sessions = state.repo.count_active_sessions(now_ms()).or500()?;
    let sync_provider = state
        .repo
        .get_setting(SETTING_MODELS_SYNC_PROVIDER_ID)
        .or500()?
        .filter(|v| !v.is_empty());
    Ok(json_response(json!({
        "settings": settings,
        "passwordSet": password_set,
        "sessions": sessions,
        "dbPath": state.config.db_path,
        "dataDir": state.config.data_dir,
        "version": ADMIN_VERSION,
        "uptimeMs": now_ms() - state.started_at,
        "startedAt": state.started_at,
        "counts": {
            "providers": table_counts.providers,
            "models": table_counts.models,
            "modelsEnabled": models_enabled,
            "keys": table_counts.api_keys,
            "logs": table_counts.request_logs,
            "sessions": active_sessions,
            "audit": table_counts.audit_logs,
        },
        "syncedAt": setting_timestamp(&state, SETTING_MODELS_SYNCED_AT),
        "syncProviderId": sync_provider,
        "scheduler": crate::scheduler::get_scheduler_status(&state),
    })))
}

pub async fn patch_settings(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    if body.len() > MAX_SETTINGS_PATCH_KEYS {
        return fail(
            413,
            "payload_too_large",
            format!("Settings patch may contain at most {MAX_SETTINGS_PATCH_KEYS} keys"),
        );
    }
    let mut changed: Vec<String> = Vec::new();
    let mut ignored: Vec<String> = Vec::new();
    let mut updates: Vec<(String, String)> = Vec::new();
    let mut ignored_chars: usize = 0;
    for (key, value) in &body {
        let validated = validate_setting(&state, key, Some(value))?;
        match validated {
            None => {
                if ignored.len() >= MAX_IGNORED_SETTING_KEYS
                    || ignored_chars + key.chars().count() > MAX_IGNORED_SETTING_KEY_CHARS
                {
                    return fail(
                        413,
                        "payload_too_large",
                        format!(
                            "Unknown settings are limited to {MAX_IGNORED_SETTING_KEYS} keys and {MAX_IGNORED_SETTING_KEY_CHARS} characters"
                        ),
                    );
                }
                ignored.push(key.clone());
                ignored_chars += key.chars().count();
            }
            Some(canonical) => {
                changed.push(key.clone());
                updates.push((key.clone(), canonical));
            }
        }
    }
    if !updates.is_empty() {
        for (key, value) in &updates {
            if key == "alert_webhook_url" && !value.is_empty() {
                assert_public_provider_url_resolved(value, false)
                    .await
                    .map_err(|_| {
                        HttpError::new(
                            400,
                            "invalid_request",
                            "alert_webhook_url must be a public http(s) URL without credentials",
                        )
                    })?;
            }
        }
        state
            .repo
            .transaction(|repo| {
                for (key, value) in &updates {
                    repo.set_setting(key, value)?;
                }
                Ok(())
            })
            .or500()?;
        audit(
            &state,
            "settings.update",
            None,
            Some(&format!("changed={}", changed.join(","))),
            Some(&info),
            None,
        );
    }
    let (settings, password_set) = settings_view(&state)?;
    Ok(json_response(json!({
        "settings": settings,
        "passwordSet": password_set,
        "changed": changed,
        "ignored": ignored,
    })))
}

pub async fn change_password(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_CREDENTIAL_BODY_LIMIT).await?;
    let current_password = match as_string(body.get("currentPassword")) {
        Some(v) => v,
        None => return fail(400, "invalid_request", "currentPassword is required"),
    };
    let new_password = match as_string(body.get("newPassword")) {
        Some(v) => v,
        None => return fail(400, "invalid_request", "newPassword is required"),
    };
    assert_password_length(&current_password, "currentPassword")?;
    assert_password_length(&new_password, "newPassword")?;
    if new_password.chars().count() < 8 {
        return fail(
            400,
            "invalid_request",
            "newPassword must be at least 8 characters",
        );
    }
    if new_password == "123456" {
        return fail(
            400,
            "invalid_request",
            "newPassword must not be the shipped default password",
        );
    }
    let session_id = info.session.as_ref().map(|s| s.id.clone());
    reserve_password_attempt(
        &state,
        session_id.as_deref(),
        "settings.password",
        Some(&info),
    )?;
    let now = now_ms();
    let verified = crate::seed::verify_dashboard_password_async(&state, &current_password).await;
    if !verified {
        finish_password_attempt(&state, session_id.as_deref(), true, now);
        audit(
            &state,
            "settings.password.denied",
            None,
            Some("invalid current password"),
            Some(&info),
            None,
        );
        return fail(400, "invalid_password", "Current password is incorrect");
    }
    finish_password_attempt(&state, session_id.as_deref(), false, now);
    if new_password == current_password {
        return fail(
            400,
            "invalid_request",
            "newPassword must differ from the current password",
        );
    }
    // scrypt is CPU-bound: hash off the async workers and outside the DB transaction lock.
    let password = new_password.clone();
    let new_hash = tokio::task::spawn_blocking(move || okr_core::crypto::hash_password(&password))
        .await
        .map_err(|_| internal_error())?;
    let keep_id = session_id.clone();
    let revoked = state
        .repo
        .transaction(|repo| {
            repo.set_setting("dashboard_password_hash", &new_hash)?;
            repo.delete_other_sessions(keep_id.as_deref())
        })
        .or500()?;
    clear_transfer_attempts(&state, session_id.as_deref());
    audit(
        &state,
        "settings.password.change",
        None,
        Some(&format!("revokedSessions={revoked}")),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "ok": true, "revoked": revoked })))
}

pub async fn delete_other_sessions(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let current_id = info.session.as_ref().map(|s| s.id.clone());
    let revoked = state
        .repo
        .delete_other_sessions(current_id.as_deref())
        .or500()?;
    audit(
        &state,
        "settings.sessions.revoke",
        None,
        Some(&format!("revoked={revoked}")),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "ok": true, "revoked": revoked })))
}

pub async fn delete_session(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let current_id = info.session.as_ref().map(|s| s.id.clone());
    if current_id.as_deref() == Some(id.as_str()) {
        return fail(
            400,
            "cannot_revoke_current",
            "Cannot revoke the current session; use logout instead",
        );
    }
    if state.repo.get_session(&id).or500()?.is_none() {
        return fail(
            404,
            "session_not_found",
            format!("Session \"{id}\" not found"),
        );
    }
    state.repo.delete_session(&id).or500()?;
    audit(
        &state,
        "settings.session.revoke",
        Some(&id),
        None,
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "ok": true, "revoked": 1 })))
}

fn persisting_secret(state: &AdminState, secret: &str) -> std::io::Result<()> {
    let path = std::path::Path::new(&state.config.data_dir).join(".secret");
    let mut options = std::fs::OpenOptions::new();
    options.create(true).write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    {
        use std::io::Write;
        let mut file = options.open(&path)?;
        file.write_all(secret.as_bytes())?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // mode only applies when the file is created; tighten a pre-existing file too.
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub async fn rotate_secret(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    if !state.config.secret.trim().is_empty() {
        return fail(
            409,
            "secret_from_env",
            "ROUTER_SECRET is set; the signing secret is managed by the environment. Unset it and restart to rotate from the dashboard.",
        );
    }
    let secret = random_hex(32);
    if let Err(error) = persisting_secret(&state, &secret) {
        tracing::error!(error = %error, "failed to persist rotated signing secret");
        return fail(
            500,
            "secret_persist_failed",
            "Could not persist the new signing secret; nothing was changed",
        );
    }
    state.repo.set_secret(secret.clone());
    state.repo.delete_all_sessions().or500()?;
    audit(
        &state,
        "settings.secret.rotate",
        None,
        Some("dashboard sessions invalidated; gateway key hashes unchanged"),
        Some(&info),
        None,
    );
    let mut response = json_response(json!({
        "ok": true,
        "secret": secret,
        "sessionsRevoked": true,
        "notes": "Gateway API keys are unaffected (sha256 of plaintext).",
    }));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

pub async fn test_alert(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let url = state
        .repo
        .get_setting("alert_webhook_url")
        .or500()?
        .unwrap_or_default();
    if url.is_empty() {
        return fail(
            400,
            "invalid_request",
            "Alert webhook URL is not configured",
        );
    }
    if let Err(error) = send_test_alert(&state).await {
        audit(
            &state,
            "alerts.test.failed",
            None,
            Some(&format!("delivery failed: {}", error.message)),
            Some(&info),
            None,
        );
        return Err(error);
    }
    audit(
        &state,
        "alerts.test",
        None,
        Some("webhook test delivered"),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "ok": true })))
}

pub async fn list_audit(
    State(state): State<AdminState>,
    RawQuery(raw_query): RawQuery,
) -> AdminResult<Response> {
    let pairs = parse_query(raw_query.as_deref());
    let filter = audit_filter(&pairs)?;
    let page = state
        .repo
        .list_audit_page(&AuditQuery {
            action: filter.action,
            actor: filter.actor,
            since: filter.since,
            until: filter.until,
            limit: Some(filter.limit),
            offset: Some(filter.offset),
        })
        .or500()?;
    Ok(json_response(json!({
        "items": page.rows,
        "total": page.total,
        "limit": filter.limit,
        "offset": filter.offset,
    })))
}

pub async fn export_audit(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    RawQuery(raw_query): RawQuery,
) -> AdminResult<Response> {
    let pairs = parse_query(raw_query.as_deref());
    let raw_format = as_string(
        query_one(&pairs, "format")
            .map(|s| Value::String(s.to_string()))
            .as_ref(),
    )
    .unwrap_or_else(|| "json".to_string());
    let format = raw_format.to_ascii_lowercase();
    if format != "json" && format != "csv" {
        return fail(400, "invalid_request", "format must be json or csv");
    }
    let filter = audit_filter(&pairs)?;
    let page = state
        .repo
        .list_audit_page_max(
            &AuditQuery {
                action: filter.action,
                actor: filter.actor,
                since: filter.since,
                until: filter.until,
                limit: Some(5_000),
                offset: Some(0),
            },
            5_000,
        )
        .or500()?;
    let truncated = page.total > page.rows.len() as i64;
    audit(
        &state,
        "audit.export",
        None,
        Some(&format!(
            "format={format} rows={} total={}",
            page.rows.len(),
            page.total
        )),
        Some(&info),
        None,
    );
    let stamp = stamp();
    let mut response = if format == "csv" {
        let mut body = String::from("id,ts,iso,actor,action,target,detail\r\n");
        for row in &page.rows {
            let cells = [
                csv_escape(Some(&row.id)),
                row.ts.to_string(),
                csv_escape(Some(&iso_from_ms(row.ts))),
                csv_escape(Some(&row.actor)),
                csv_escape(Some(&row.action)),
                csv_escape(row.target.as_deref()),
                csv_escape(row.detail.as_deref()),
            ];
            body.push_str(&cells.join(","));
            body.push_str("\r\n");
        }
        let mut response = Response::new(Body::from(body));
        *response.status_mut() = StatusCode::OK;
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/csv; charset=utf-8"),
        );
        let disposition = format!("attachment; filename=\"opencode-router-audit-{stamp}.csv\"");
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
            "items": page.rows,
        }))
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
        let mut response = Response::new(Body::from(body));
        *response.status_mut() = StatusCode::OK;
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        let disposition = format!("attachment; filename=\"opencode-router-audit-{stamp}.json\"");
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
