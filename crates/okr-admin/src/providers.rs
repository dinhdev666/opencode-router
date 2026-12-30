//! /admin/api/providers: CRUD, connection tests (saved and draft) and per-provider model
//! sync (ported from src/admin/providers.ts). Raw provider keys never leave this module.

use axum::body::Body;
use axum::extract::{Path, State};
use axum::response::Response;
use axum::Extension;
use okr_core::errors::upstream_error_from;
use okr_core::settings::SETTING_MODELS_SYNC_PROVIDER_ID;
use okr_core::types::*;
use okr_db::{NewProvider, ProviderPatch};
use serde_json::{json, Value};

use crate::config_gen::bump_config_generation;
use crate::sync::{
    probe_and_record, probe_max_bytes, probe_provider, read_json_body_capped, read_truncated_text,
    record_probe_success, run_provider_sync_route, upstream_fetch_raw, ProviderCredentials,
    ERROR_BODY_MAX_BYTES,
};
use crate::util::*;
use crate::{AdminState, DbExt};

pub fn provider_view(provider: &ProviderRow) -> Value {
    json!({
        "id": provider.id,
        "name": provider.name,
        "baseUrl": provider.base_url,
        "apiKeyMasked": mask_api_key(&provider.api_key),
        "hasApiKey": !provider.api_key.is_empty(),
        "enabled": provider.enabled,
        "priority": provider.priority,
        "status": provider.status.as_str(),
        "cooldownUntil": provider.cooldown_until,
        "lastError": provider.last_error,
        "lastCheckedAt": provider.last_checked_at,
        "lastLatencyMs": provider.last_latency_ms,
        "successCount": provider.success_count,
        "failureCount": provider.failure_count,
        "createdAt": provider.created_at,
        "updatedAt": provider.updated_at,
        "headerNames": provider.headers.keys().collect::<Vec<_>>(),
        "modelAliases": provider.model_aliases,
        "maxConcurrency": provider.max_concurrency,
        "weight": provider.weight,
    })
}

fn load_provider(state: &AdminState, id: &str) -> AdminResult<ProviderRow> {
    match state.repo.get_provider(id).or500()? {
        Some(provider) => Ok(provider),
        None => fail(
            404,
            "provider_not_found",
            format!("Provider \"{id}\" not found"),
        ),
    }
}

fn cooldown_ms(state: &AdminState) -> i64 {
    state
        .repo
        .get_int("provider_cooldown_ms", 60_000)
        .unwrap_or(60_000)
        .max(0)
}

fn test_generation_json(
    ok: bool,
    status: i64,
    latency_ms: i64,
    error: Option<&str>,
    kind: &str,
) -> Value {
    json!({
        "ok": ok,
        "status": status,
        "latencyMs": latency_ms,
        "error": error,
        "kind": kind,
    })
}

/**
 * Sends one minimal non-streaming chat completion request. Model-level 4xx does not cool
 * the provider; other failures persist counters/cooldown when persist is true.
 */
async fn test_generation(
    state: &AdminState,
    provider_id: Option<&str>,
    provider_name: &str,
    base_url: &str,
    api_key: &str,
    model: &str,
    persist: bool,
) -> Value {
    let started = now_ms();
    let body = json!({
        "model": model,
        "messages": [{ "role": "user", "content": "ping" }],
        "max_tokens": 1,
        "stream": false,
    });
    let user_agent = state
        .repo
        .get_setting("upstream_user_agent")
        .ok()
        .flatten()
        .filter(|v| !v.is_empty());
    let raw = upstream_fetch_raw(
        base_url,
        api_key,
        "/chat/completions",
        reqwest::Method::POST,
        Some(&body),
        20_000,
        user_agent.as_deref(),
    )
    .await;
    match raw {
        Ok(raw) => {
            let latency_ms = now_ms() - started;
            if raw.ok {
                let payload = read_json_body_capped(raw.response, probe_max_bytes(state))
                    .await
                    .unwrap_or(Value::Null);
                let valid = payload.is_object() || payload.is_array();
                if !valid {
                    if persist {
                        if let Some(id) = provider_id {
                            let _ = state.repo.record_provider_failure(
                                id,
                                Some(raw.status),
                                "invalid model-test response",
                                cooldown_ms(state),
                            );
                        }
                    }
                    return test_generation_json(
                        false,
                        raw.status,
                        latency_ms,
                        Some("Invalid model-test response"),
                        "provider_error",
                    );
                }
                if persist {
                    if let Some(id) = provider_id {
                        if let Err(error) = record_probe_success(state, id, latency_ms, raw.status)
                        {
                            tracing::warn!(error = %error.message, "failed to record provider test success");
                        }
                    }
                }
                test_generation_json(true, raw.status, latency_ms, None, "ok")
            } else {
                let text = read_truncated_text(raw.response, ERROR_BODY_MAX_BYTES).await;
                let mapped = upstream_error_from(
                    raw.status as u16,
                    &text,
                    provider_name,
                    &[api_key.to_string()],
                );
                let model_level = (400..500).contains(&raw.status) && raw.status != 429;
                if !model_level && persist {
                    if let Some(id) = provider_id {
                        let _ = state.repo.record_provider_failure(
                            id,
                            Some(raw.status),
                            &mapped.message,
                            cooldown_ms(state),
                        );
                    }
                }
                test_generation_json(
                    false,
                    raw.status,
                    latency_ms,
                    Some(&mapped.message),
                    if model_level {
                        "model_error"
                    } else {
                        "provider_error"
                    },
                )
            }
        }
        Err(message) => {
            let latency_ms = now_ms() - started;
            if persist {
                if let Some(id) = provider_id {
                    let _ =
                        state
                            .repo
                            .record_provider_failure(id, None, &message, cooldown_ms(state));
                }
            }
            test_generation_json(false, 0, latency_ms, Some(&message), "provider_error")
        }
    }
}

pub async fn list_providers(State(state): State<AdminState>) -> AdminResult<Response> {
    let providers = state.repo.list_providers().or500()?;
    Ok(json_response(json!({
        "providers": providers.iter().map(provider_view).collect::<Vec<_>>(),
    })))
}

pub async fn create_provider(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let name = provider_name_from(body.get("name"), "name")?;
    let base_url = http_base_url(body.get("baseUrl"))?;
    assert_public_provider_url_resolved(&base_url, state.config.provider_allow_private_hosts)
        .await?;
    let api_key = match as_string(body.get("apiKey")) {
        Some(key) => key,
        None => return fail(400, "invalid_request", "apiKey is required"),
    };
    assert_api_key(&api_key, "apiKey")?;
    let enabled = match body.get("enabled") {
        None => true,
        Some(v) => match as_bool(Some(v)) {
            Some(b) => b,
            None => return fail(400, "invalid_request", "enabled must be true or false"),
        },
    };
    let priority = match body.get("priority") {
        None => 100,
        Some(v) => priority_from(Some(v), "priority")?,
    };
    let headers = provider_headers_from(body.get("headers"))?.unwrap_or_default();
    let model_aliases = model_aliases_from(body.get("modelAliases"))?.unwrap_or_default();
    let max_concurrency = provider_concurrency_from(body.get("maxConcurrency"))?.unwrap_or(0);
    let weight = provider_weight_from(body.get("weight"))?.unwrap_or(1);
    let id = match as_string(body.get("id")) {
        None => None,
        Some(raw_id) => {
            let value = Value::String(raw_id);
            Some(provider_id_from(Some(&value), "id")?)
        }
    };
    if let Some(id) = &id {
        if state.repo.get_provider(id).or500()?.is_some() {
            return fail(
                409,
                "provider_exists",
                format!("Provider \"{id}\" already exists"),
            );
        }
    }
    let created = state
        .repo
        .create_provider(&NewProvider {
            id,
            name: name.clone(),
            base_url: base_url.clone(),
            api_key,
            enabled: Some(enabled),
            priority: Some(priority),
            headers: Some(headers),
            model_aliases: Some(model_aliases),
            max_concurrency: Some(max_concurrency),
            weight: Some(weight),
        })
        .or500()?;
    audit(
        &state,
        "provider.create",
        Some(&created.id),
        Some(&format!(
            "{} {}",
            created.name,
            redact_url(&created.base_url)
        )),
        Some(&info),
        None,
    );
    Ok(json_response(
        json!({ "provider": provider_view(&created) }),
    ))
}

pub async fn update_provider(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let current = load_provider(&state, &id)?;
    let mut patch = ProviderPatch::default();
    let mut changed: Vec<&'static str> = Vec::new();

    if body.contains_key("name") {
        patch.name = Some(provider_name_from(body.get("name"), "name")?);
        changed.push("name");
    }
    if body.contains_key("baseUrl") {
        let base_url = http_base_url(body.get("baseUrl"))?;
        assert_public_provider_url_resolved(&base_url, state.config.provider_allow_private_hosts)
            .await?;
        patch.base_url = Some(base_url);
        changed.push("baseUrl");
    }
    if body.contains_key("apiKey") {
        let Some(api_key) = as_string(body.get("apiKey")) else {
            return fail(400, "invalid_request", "apiKey must be a non-empty string");
        };
        assert_api_key(&api_key, "apiKey")?;
        patch.api_key = Some(api_key);
        changed.push("apiKey");
    }
    if body.contains_key("enabled") {
        let Some(enabled) = as_bool(body.get("enabled")) else {
            return fail(400, "invalid_request", "enabled must be true or false");
        };
        patch.enabled = Some(enabled);
        changed.push("enabled");
    }
    if body.contains_key("priority") {
        patch.priority = Some(priority_from(body.get("priority"), "priority")?);
        changed.push("priority");
    }
    if body.contains_key("headers") {
        patch.headers = Some(provider_headers_from(body.get("headers"))?.unwrap_or_default());
        changed.push("headers");
    }
    if body.contains_key("modelAliases") {
        patch.model_aliases =
            Some(model_aliases_from(body.get("modelAliases"))?.unwrap_or_default());
        changed.push("modelAliases");
    }
    if body.contains_key("maxConcurrency") {
        patch.max_concurrency =
            Some(provider_concurrency_from(body.get("maxConcurrency"))?.unwrap_or(0));
        changed.push("maxConcurrency");
    }
    if body.contains_key("weight") {
        patch.weight = Some(provider_weight_from(body.get("weight"))?.unwrap_or(1));
        changed.push("weight");
    }
    if changed.is_empty() {
        return fail(400, "invalid_request", "No supported fields to update");
    }
    if changed.iter().any(|f| {
        matches!(
            *f,
            "baseUrl" | "apiKey" | "enabled" | "headers" | "modelAliases"
        )
    }) {
        patch.status = Some(ProviderStatus::Unknown);
        patch.cooldown_until = Some(None);
        bump_config_generation();
    }
    let updated = match state.repo.update_provider(&id, &patch).or500()? {
        Some(updated) => updated,
        None => {
            return fail(
                404,
                "provider_not_found",
                format!("Provider \"{id}\" not found"),
            )
        }
    };
    let base_url_audit = if changed.contains(&"baseUrl") {
        match &patch.base_url {
            Some(url) => format!(" baseUrl={}", redact_url(url)),
            None => String::new(),
        }
    } else {
        String::new()
    };
    audit(
        &state,
        "provider.update",
        Some(&id),
        Some(&format!(
            "fields={} previous={}{}",
            changed.join(","),
            current.name,
            base_url_audit
        )),
        Some(&info),
        None,
    );
    Ok(json_response(
        json!({ "provider": provider_view(&updated) }),
    ))
}

pub async fn delete_provider(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let current = load_provider(&state, &id)?;
    bump_config_generation();
    let models_removed = state
        .repo
        .transaction(|repo| {
            let removed = repo.delete_provider_with_models(&id)?;
            if repo
                .get_setting(SETTING_MODELS_SYNC_PROVIDER_ID)?
                .as_deref()
                == Some(id.as_str())
            {
                repo.set_setting(SETTING_MODELS_SYNC_PROVIDER_ID, "")?;
            }
            Ok(removed.models_removed)
        })
        .or500()?;
    audit(
        &state,
        "provider.delete",
        Some(&id),
        Some(&format!("{} modelsRemoved={models_removed}", current.name)),
        Some(&info),
        None,
    );
    Ok(json_response(
        json!({ "ok": true, "modelsRemoved": models_removed }),
    ))
}

pub async fn test_provider_draft(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let _ = &info;
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let base_url = http_base_url(body.get("baseUrl"))?;
    assert_public_provider_url_resolved(&base_url, state.config.provider_allow_private_hosts)
        .await?;
    let mut api_key = as_string(body.get("apiKey"));
    if let Some(key) = &api_key {
        assert_api_key(key, "apiKey")?;
    }
    if api_key.is_none() {
        let Some(id) = as_string(body.get("id")) else {
            return fail(400, "invalid_request", "apiKey is required");
        };
        let Some(stored) = state.repo.get_provider(&id).or500()? else {
            return fail(
                404,
                "provider_not_found",
                format!("Provider \"{id}\" not found"),
            );
        };
        let draft_origin = origin_of(&base_url);
        if draft_origin.is_none() || draft_origin != origin_of(&stored.base_url) {
            return fail(
                400,
                "api_key_required",
                "apiKey is required when the baseUrl origin differs from the stored provider",
            );
        }
        api_key = as_string(Some(&Value::String(stored.api_key)));
        if api_key.is_none() {
            return fail(400, "invalid_request", "apiKey is required");
        }
    }
    let probe = probe_provider(
        &ProviderCredentials {
            base_url: base_url.clone(),
            api_key: api_key.unwrap_or_default(),
        },
        None,
        probe_max_bytes(&state),
    )
    .await;
    if let Some(detail) = &probe.detail {
        tracing::warn!(base_url = %redact_url(&base_url), detail, "provider draft test failed");
    }
    Ok(json_response(json!({
        "ok": probe.ok,
        "status": probe.status,
        "latencyMs": probe.latency_ms,
        "models": probe.models.len(),
        "error": if probe.error.is_empty() { Value::Null } else { json!(probe.error) },
    })))
}

pub async fn test_provider_saved(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let provider = load_provider(&state, &id)?;
    assert_public_provider_url_resolved(
        &provider.base_url,
        state.config.provider_allow_private_hosts,
    )
    .await?;
    let cooldown = cooldown_ms(&state);
    let probe = probe_and_record(
        &state,
        &provider,
        cooldown,
        None,
        None,
        &|detail, probe| {
            tracing::warn!(provider_id = %provider.id, status = probe.status, detail, "provider probe failed");
        },
    )
    .await?;
    if probe.ok {
        record_probe_success(&state, &provider.id, probe.latency_ms, probe.status)?;
    }
    let detail = if probe.ok {
        format!(
            "ok models={} latencyMs={}",
            probe.models.len(),
            probe.latency_ms
        )
    } else {
        format!("failed status={} error={}", probe.status, probe.error)
    };
    audit(
        &state,
        "provider.test",
        Some(&provider.id),
        Some(&detail),
        Some(&info),
        None,
    );
    Ok(json_response(json!({
        "ok": probe.ok,
        "status": probe.status,
        "latencyMs": probe.latency_ms,
        "models": probe.models.len(),
        "error": probe.error,
    })))
}

pub async fn test_model_saved(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let Some(model) = as_string(body.get("model")) else {
        return fail(400, "invalid_request", "model is required");
    };
    let provider = load_provider(&state, &id)?;
    assert_public_provider_url_resolved(
        &provider.base_url,
        state.config.provider_allow_private_hosts,
    )
    .await?;
    let result = test_generation(
        &state,
        Some(&provider.id),
        &provider.name,
        &provider.base_url,
        &provider.api_key,
        &model,
        true,
    )
    .await;
    let ok = result["ok"].as_bool().unwrap_or(false);
    let status = result["status"].as_i64().unwrap_or(0);
    audit(
        &state,
        "provider.test_model",
        Some(&provider.id),
        Some(&format!("model={model} ok={ok} status={status}")),
        Some(&info),
        None,
    );
    Ok(json_response(result))
}

pub async fn test_model_draft(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let _ = &info;
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let Some(model) = as_string(body.get("model")) else {
        return fail(400, "invalid_request", "model is required");
    };
    let base_url = http_base_url(body.get("baseUrl"))?;
    assert_public_provider_url_resolved(&base_url, state.config.provider_allow_private_hosts)
        .await?;
    let mut api_key = as_string(body.get("apiKey"));
    if let Some(key) = &api_key {
        assert_api_key(key, "apiKey")?;
    }
    if api_key.is_none() {
        let Some(id) = as_string(body.get("id")) else {
            return fail(400, "invalid_request", "apiKey is required");
        };
        let Some(stored) = state.repo.get_provider(&id).or500()? else {
            return fail(
                404,
                "provider_not_found",
                format!("Provider \"{id}\" not found"),
            );
        };
        if origin_of(&base_url) != origin_of(&stored.base_url) {
            return fail(
                400,
                "api_key_required",
                "apiKey is required when the baseUrl origin differs from the stored provider",
            );
        }
        api_key = as_string(Some(&Value::String(stored.api_key)));
        if api_key.is_none() {
            return fail(400, "invalid_request", "apiKey is required");
        }
    }
    let result = test_generation(
        &state,
        None,
        "draft",
        &base_url,
        &api_key.unwrap_or_default(),
        &model,
        false,
    )
    .await;
    Ok(json_response(result))
}

pub async fn sync_models(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let provider = load_provider(&state, &id)?;
    let result = run_provider_sync_route(
        &state,
        &provider,
        &info,
        "provider.sync",
        "provider model sync failed",
    )
    .await?;
    Ok(json_response(
        serde_json::to_value(result).unwrap_or(Value::Null),
    ))
}
