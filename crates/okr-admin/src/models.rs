//! /admin/api/models: manual CRUD, bulk operations and model sync
//! (ported from src/admin/models.ts).

use axum::body::Body;
use axum::extract::{Path, State};
use axum::response::Response;
use axum::Extension;
use okr_core::settings::{SETTING_MODELS_SYNCED_AT, SETTING_MODELS_SYNC_PROVIDER_ID};
use okr_core::types::*;
use okr_db::{ModelPatch, ModelUpsert};
use serde_json::{json, Value};

use crate::sync::{run_provider_sync_route, sync_all_enabled_providers};
use crate::util::*;
use crate::{AdminState, DbExt};

const MAX_BULK_MODEL_IDS: usize = 1_000;

fn load_model(state: &AdminState, id: &str) -> AdminResult<ModelRow> {
    match state.repo.get_model(id).or500()? {
        Some(model) => Ok(model),
        None => fail(404, "model_not_found", format!("Model \"{id}\" not found")),
    }
}

fn string_list(value: Option<&Value>) -> Option<Vec<String>> {
    let arr = value?.as_array()?;
    let mut out = Vec::new();
    for item in arr {
        let s = item.as_str()?;
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            out.push(trimmed.to_string());
        }
    }
    Some(out)
}

pub async fn list_models(State(state): State<AdminState>) -> AdminResult<Response> {
    let models = state.repo.list_models().or500()?;
    let providers = state.repo.list_providers().or500()?;
    let sync_provider = state
        .repo
        .get_setting(SETTING_MODELS_SYNC_PROVIDER_ID)
        .or500()?
        .filter(|v| !v.is_empty());
    Ok(json_response(json!({
        "models": models,
        "syncedAt": setting_timestamp(&state, SETTING_MODELS_SYNCED_AT),
        "syncProviderId": sync_provider,
        "providers": providers
            .iter()
            .map(|p| json!({ "id": p.id, "name": p.name }))
            .collect::<Vec<_>>(),
    })))
}

pub async fn create_model(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let id = model_id_from(body.get("id"), "id")?;
    if state.repo.get_model(&id).or500()?.is_some() {
        return fail(
            409,
            "model_exists",
            format!("Model \"{id}\" already exists"),
        );
    }
    let name = match as_string(body.get("name")) {
        Some(raw_name) => model_name_from(Some(&Value::String(raw_name)), "name")?,
        None => id.clone(),
    };
    let context_length = optional_int(body.get("contextLength"), "contextLength")?;
    let max_output_tokens = optional_int(body.get("maxOutputTokens"), "maxOutputTokens")?;
    let capabilities = capabilities_from(body.get("capabilities"), "capabilities")?;
    let reasoning = reasoning_from(body.get("reasoning"), "reasoning")?;
    let enabled = match body.get("enabled") {
        None => true,
        Some(v) => match as_bool(Some(v)) {
            Some(b) => b,
            None => return fail(400, "invalid_request", "enabled must be true or false"),
        },
    };
    let mut upsert = ModelUpsert::new(id.clone());
    upsert.name = Some(name.clone());
    upsert.context_length = Some(context_length);
    upsert.max_output_tokens = Some(max_output_tokens);
    upsert.capabilities = capabilities;
    upsert.reasoning = reasoning;
    upsert.enabled = Some(enabled);
    upsert.source = Some(ModelSource::Manual);
    let created = state.repo.upsert_model(&upsert, None).or500()?;
    audit(
        &state,
        "model.create",
        Some(&id),
        Some(&format!("source=manual name={name}")),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "model": created.row })))
}

pub async fn patch_model(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    load_model(&state, &id)?;
    let mut patch = ModelPatch::default();
    let mut changed: Vec<&'static str> = Vec::new();
    if body.contains_key("name") {
        patch.name = Some(model_name_from(body.get("name"), "name")?);
        changed.push("name");
    }
    if body.contains_key("enabled") {
        let Some(enabled) = as_bool(body.get("enabled")) else {
            return fail(400, "invalid_request", "enabled must be true or false");
        };
        patch.enabled = Some(enabled);
        changed.push("enabled");
    }
    if body.contains_key("contextLength") {
        patch.context_length = Some(optional_int(body.get("contextLength"), "contextLength")?);
        changed.push("contextLength");
    }
    if body.contains_key("maxOutputTokens") {
        patch.max_output_tokens = Some(optional_int(
            body.get("maxOutputTokens"),
            "maxOutputTokens",
        )?);
        changed.push("maxOutputTokens");
    }
    if body.contains_key("capabilities") {
        patch.capabilities = capabilities_from(body.get("capabilities"), "capabilities")?;
        changed.push("capabilities");
    }
    if body.contains_key("reasoning") {
        patch.reasoning = reasoning_from(body.get("reasoning"), "reasoning")?;
        changed.push("reasoning");
    }
    if changed.is_empty() {
        return fail(400, "invalid_request", "No supported fields to update");
    }
    let updated = match state.repo.update_model(&id, &patch).or500()? {
        Some(updated) => updated,
        None => return fail(404, "model_not_found", format!("Model \"{id}\" not found")),
    };
    audit(
        &state,
        "model.update",
        Some(&id),
        Some(&format!("fields={}", changed.join(","))),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "model": updated })))
}

pub async fn delete_model(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    Path(id): Path<String>,
    body: Body,
) -> AdminResult<Response> {
    let _ = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    load_model(&state, &id)?;
    state.repo.delete_model(&id).or500()?;
    audit(&state, "model.delete", Some(&id), None, Some(&info), None);
    Ok(json_response(json!({ "ok": true })))
}

pub async fn bulk_models(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let action = as_string(body.get("action"));
    let action = match action.as_deref() {
        Some("enable") | Some("disable") | Some("delete") => action.unwrap(),
        _ => {
            return fail(
                400,
                "invalid_request",
                "action must be enable, disable or delete",
            )
        }
    };
    let ids = string_list(body.get("ids"));
    let Some(ids) = ids else {
        return fail(
            400,
            "invalid_request",
            "ids must be a non-empty array of model ids",
        );
    };
    if ids.is_empty() {
        return fail(
            400,
            "invalid_request",
            "ids must be a non-empty array of model ids",
        );
    }
    if ids.len() > MAX_BULK_MODEL_IDS {
        return fail(
            400,
            "invalid_request",
            format!("ids must contain at most {MAX_BULK_MODEL_IDS} entries"),
        );
    }
    let updated = if action == "delete" {
        state.repo.delete_models(&ids).or500()?
    } else {
        state
            .repo
            .set_models_enabled(&ids, action == "enable")
            .or500()?
    };
    audit(
        &state,
        &format!("model.bulk.{action}"),
        None,
        Some(&format!("requested={} updated={updated}", ids.len())),
        Some(&info),
        None,
    );
    Ok(json_response(json!({ "updated": updated })))
}

pub async fn sync_models(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_MUTATION_BODY_LIMIT).await?;
    let mut requested_id: Option<String> = None;
    if body.contains_key("providerId") {
        let Some(raw) = body.get("providerId").and_then(|v| v.as_str()) else {
            return fail(
                400,
                "invalid_request",
                "providerId must be a non-empty string when provided",
            );
        };
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return fail(
                400,
                "invalid_request",
                "providerId must be a non-empty string when provided",
            );
        }
        requested_id = Some(trimmed.to_string());
    }
    match requested_id {
        None => {
            let providers = state.repo.list_providers().or500()?;
            if providers.iter().all(|p| !p.enabled) {
                return fail(
                    400,
                    "no_provider",
                    "No provider configured. Add one in the Providers tab first.",
                );
            }
            let all = sync_all_enabled_providers(&state, None).await?;
            let failed = all.providers.iter().filter(|o| !o.ok).count();
            audit(
                &state,
                "model.sync",
                None,
                Some(&format!(
                    "providers={} failed={failed} added={} updated={} removed={} total={}",
                    all.providers.len(),
                    all.base.added,
                    all.base.updated,
                    all.base.removed,
                    all.base.total
                )),
                Some(&info),
                None,
            );
            Ok(json_response(
                serde_json::to_value(&all).unwrap_or(Value::Null),
            ))
        }
        Some(provider_id) => {
            let Some(provider) = state.repo.get_provider(&provider_id).or500()? else {
                return fail(
                    404,
                    "provider_not_found",
                    format!("Provider \"{provider_id}\" not found"),
                );
            };
            let result = run_provider_sync_route(
                &state,
                &provider,
                &info,
                "model.sync",
                "model sync failed",
            )
            .await?;
            Ok(json_response(
                serde_json::to_value(result).unwrap_or(Value::Null),
            ))
        }
    }
}
