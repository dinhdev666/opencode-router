//! /admin/api/keys: gateway API key lifecycle (ported from src/admin/keys.ts).
//! The plaintext key is returned exactly once at creation and never stored or echoed again.

use axum::body::Body;
use axum::extract::{Path, State};
use axum::response::Response;
use axum::Extension;
use okr_core::crypto::generate_api_key;
use okr_core::types::*;
use okr_db::ApiKeyPatch;
use serde_json::{json, Value};

use crate::util::*;
use crate::{AdminState, DbExt};

fn api_key_view(row: &ApiKeyRow) -> Value {
    json!({
        "id": row.id,
        "name": row.name,
        "prefix": row.key_prefix,
        "suffix": row.key_suffix,
        "enabled": row.enabled,
        "requestCount": row.request_count,
        "lastUsedAt": row.last_used_at,
        "createdAt": row.created_at,
        "revokedAt": row.revoked_at,
        "rateLimitRpm": row.rate_limit_rpm,
        "allowedModels": row.allowed_models,
        "expiresAt": row.expires_at,
        "dailyRequestLimit": row.daily_request_limit,
        "dailyTokenLimit": row.daily_token_limit,
        "monthlyTokenLimit": row.monthly_token_limit,
        "allowedCidrs": row.allowed_cidrs,
        "allowedSurfaces": row.allowed_surfaces,
    })
}

fn load_key(state: &AdminState, id: &str) -> AdminResult<ApiKeyRow> {
    match state.repo.get_api_key(id).or500()? {
        Some(key) => Ok(key),
        None => fail(404, "key_not_found", format!("API key \"{id}\" not found")),
    }
}

pub async fn list_keys(State(state): State<AdminState>) -> AdminResult<Response> {
    let now = chrono::Utc::now();
    let day = format!("day:{}", now.format("%Y-%m-%d"));
    let month = format!("month:{}", now.format("%Y-%m"));
    let rows = state.repo.list_api_keys().or500()?;
    let mut keys = Vec::with_capacity(rows.len());
    for row in &rows {
        let day_usage = state.repo.get_api_key_usage(&row.id, &day).or500()?;
        let month_usage = state.repo.get_api_key_usage(&row.id, &month).or500()?;
        let mut view = api_key_view(row);
        view["usage"] = json!({
            "day": { "requests": day_usage.requests, "tokens": day_usage.tokens },
            "month": { "tokens": month_usage.tokens },
        });
        keys.push(view);
    }
    Ok(json_response(json!({ "keys": keys })))
}

pub async fn create_key(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let name = key_name_from(body.get("name"), "name")?;
    let rate_limit_rpm = key_rate_limit_create_from(body.get("rateLimitRpm"), "rateLimitRpm")?;
    let allowed_models =
        key_allowed_models_create_from(body.get("allowedModels"), "allowedModels")?;
    let allowed_cidrs = key_allowed_cidrs_create_from(body.get("allowedCidrs"), "allowedCidrs")?;
    let allowed_surfaces =
        key_allowed_surfaces_create_from(body.get("allowedSurfaces"), "allowedSurfaces")?;
    let expires_at = key_expires_at_create_from(body.get("expiresAt"), "expiresAt")?;
    let daily_request_limit = key_quota_limit_from(
        body.get("dailyRequestLimit"),
        "dailyRequestLimit",
        MAX_KEY_DAILY_REQUEST_LIMIT,
        false,
    )?
    .unwrap_or(0);
    let daily_token_limit = key_quota_limit_from(
        body.get("dailyTokenLimit"),
        "dailyTokenLimit",
        MAX_KEY_TOKEN_LIMIT,
        false,
    )?
    .unwrap_or(0);
    let monthly_token_limit = key_quota_limit_from(
        body.get("monthlyTokenLimit"),
        "monthlyTokenLimit",
        MAX_KEY_TOKEN_LIMIT,
        false,
    )?
    .unwrap_or(0);
    let created = state
        .repo
        .create_api_key(
            &name,
            &ApiKeyLimitsInput {
                rate_limit_rpm: Some(rate_limit_rpm),
                allowed_models: Some(allowed_models),
                expires_at: Some(expires_at),
                daily_request_limit: Some(daily_request_limit),
                daily_token_limit: Some(daily_token_limit),
                monthly_token_limit: Some(monthly_token_limit),
                allowed_cidrs: Some(allowed_cidrs),
                allowed_surfaces: Some(allowed_surfaces),
            },
        )
        .or500()?;
    audit(
        &state,
        "key.create",
        Some(&created.row.id),
        Some(&format!("name={name} prefix={}", created.row.key_prefix)),
        Some(&info),
        None,
    );
    Ok(json_response(json!({
        "key": api_key_view(&created.row),
        "plaintext": created.plaintext,
    })))
}

pub async fn patch_key(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let existing = load_key(&state, &id)?;
    let mut patch = ApiKeyPatch::default();
    let mut fields: Vec<&'static str> = Vec::new();
    if body.contains_key("name") {
        patch.name = Some(key_name_from(body.get("name"), "name")?);
        fields.push("name");
    }
    if body.contains_key("enabled") {
        let Some(enabled) = as_bool(body.get("enabled")) else {
            return fail(400, "invalid_request", "enabled must be true or false");
        };
        patch.enabled = Some(enabled);
        fields.push("enabled");
    }
    if let Some(rate_limit_rpm) = key_rate_limit_from(body.get("rateLimitRpm"), "rateLimitRpm")? {
        patch.rate_limit_rpm = Some(rate_limit_rpm);
        fields.push("rateLimitRpm");
    }
    if let Some(allowed_models) =
        key_allowed_models_from(body.get("allowedModels"), "allowedModels")?
    {
        patch.allowed_models = Some(allowed_models);
        fields.push("allowedModels");
    }
    if let Some(allowed_cidrs) = key_allowed_cidrs_from(body.get("allowedCidrs"), "allowedCidrs")? {
        patch.allowed_cidrs = Some(allowed_cidrs);
        fields.push("allowedCidrs");
    }
    if let Some(allowed_surfaces) =
        key_allowed_surfaces_from(body.get("allowedSurfaces"), "allowedSurfaces")?
    {
        patch.allowed_surfaces = Some(allowed_surfaces);
        fields.push("allowedSurfaces");
    }
    if let Some(expires_at) = key_expires_at_from(body.get("expiresAt"), "expiresAt")? {
        patch.expires_at = Some(expires_at);
        fields.push("expiresAt");
    }
    if let Some(limit) = key_quota_limit_from(
        body.get("dailyRequestLimit"),
        "dailyRequestLimit",
        MAX_KEY_DAILY_REQUEST_LIMIT,
        false,
    )? {
        patch.daily_request_limit = Some(limit);
        fields.push("dailyRequestLimit");
    }
    if let Some(limit) = key_quota_limit_from(
        body.get("dailyTokenLimit"),
        "dailyTokenLimit",
        MAX_KEY_TOKEN_LIMIT,
        false,
    )? {
        patch.daily_token_limit = Some(limit);
        fields.push("dailyTokenLimit");
    }
    if let Some(limit) = key_quota_limit_from(
        body.get("monthlyTokenLimit"),
        "monthlyTokenLimit",
        MAX_KEY_TOKEN_LIMIT,
        false,
    )? {
        patch.monthly_token_limit = Some(limit);
        fields.push("monthlyTokenLimit");
    }
    if fields.is_empty() {
        return fail(400, "invalid_request", "No supported fields to update");
    }
    if existing.revoked_at.is_some() && patch.enabled == Some(true) {
        return fail(
            409,
            "key_revoked",
            "Revoked API keys cannot be re-enabled; create a new key instead",
        );
    }
    let updated = match state.repo.update_api_key(&id, &patch).or500()? {
        Some(updated) => updated,
        None => return fail(404, "key_not_found", format!("API key \"{id}\" not found")),
    };
    audit(
        &state,
        "key.update",
        Some(&id),
        Some(&format!("fields={}", fields.join(","))),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "key": api_key_view(&updated) })))
}

pub async fn revoke_key(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    load_key(&state, &id)?;
    let revoked = state
        .repo
        .update_api_key(
            &id,
            &ApiKeyPatch {
                revoked: Some(true),
                enabled: Some(false),
                ..Default::default()
            },
        )
        .or500()?;
    let Some(revoked) = revoked else {
        return fail(404, "key_not_found", format!("API key \"{id}\" not found"));
    };
    audit(
        &state,
        "key.revoke",
        Some(&id),
        Some(&format!("name={}", revoked.name)),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "key": api_key_view(&revoked) })))
}

pub async fn rotate_key(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let existing = load_key(&state, &id)?;
    if existing.revoked_at.is_some() {
        return fail(
            409,
            "key_revoked",
            "Revoked API keys cannot be rotated; create a new key instead",
        );
    }
    let plaintext = generate_api_key();
    let rotated = state.repo.rotate_api_key(&id, &plaintext).or500()?;
    let Some(rotated) = rotated else {
        return fail(404, "key_not_found", format!("API key \"{id}\" not found"));
    };
    audit(
        &state,
        "key.rotate",
        Some(&id),
        Some(&format!(
            "name={} prefix={}",
            existing.name, rotated.key_prefix
        )),
        Some(&info),
        None,
    );
    Ok(json_response(json!({
        "key": api_key_view(&rotated),
        "plaintext": plaintext,
    })))
}

pub async fn delete_key(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
) -> AdminResult<Response> {
    let removed = state.repo.delete_api_key(&id).or500()?;
    if !removed {
        return fail(404, "key_not_found", format!("API key \"{id}\" not found"));
    }
    state.gateway_hooks.forget_key(&id);
    audit(
        &state,
        "key.delete",
        Some(&id),
        Some(&format!("removed={removed}")),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "ok": true })))
}
