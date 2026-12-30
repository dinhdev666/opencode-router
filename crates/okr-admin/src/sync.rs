//! Provider model discovery/synchronisation shared by admin routes and the scheduler
//! (ported from src/admin/sync.ts).

use okr_core::errors::{sanitize_error_message, scrub_secrets, upstream_error_from};
use okr_core::models::{extract_models, NormalizedModel};
use okr_core::types::*;
use okr_db::{ModelUpsert, ProviderRow};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::config_gen::current_config_generation;
use crate::events::ProviderEvent;
use crate::util::*;
use crate::AdminState;

pub const SYNC_TIMEOUT_MS: i64 = 20_000;
pub const DEFAULT_PROBE_MAX_BYTES: usize = 8 * 1024 * 1024;
pub const ERROR_BODY_MAX_BYTES: usize = 256 * 1024;
const UNRECOGNIZED_CATALOG_WARNING: &str =
    "Upstream returned no recognizable model list; the synced catalog was left unchanged";

#[derive(Debug, Clone)]
pub struct ProviderCredentials {
    pub base_url: String,
    pub api_key: String,
}

#[derive(Debug, Clone)]
pub struct ProviderProbe {
    pub ok: bool,
    pub status: i64,
    pub latency_ms: i64,
    pub models: Vec<NormalizedModel>,
    pub catalog_located: bool,
    pub error: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncResult {
    pub added: i64,
    pub updated: i64,
    pub removed: i64,
    pub total: i64,
    pub provider_id: String,
    pub synced_at: i64,
    pub latency_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderSyncOutcome {
    pub provider_id: String,
    pub provider_name: String,
    pub ok: bool,
    pub warning: Option<String>,
    pub error: Option<String>,
    pub added: i64,
    pub updated: i64,
    pub removed: i64,
    pub total: i64,
    pub latency_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncAllResult {
    #[serde(flatten)]
    pub base: SyncResult,
    pub providers: Vec<ProviderSyncOutcome>,
}

fn probe_body_max_bytes(configured: i64) -> usize {
    if configured > 0 {
        configured as usize
    } else {
        DEFAULT_PROBE_MAX_BYTES
    }
}

pub fn probe_max_bytes(state: &AdminState) -> usize {
    probe_body_max_bytes(
        state
            .repo
            .get_int("upstream_response_max_bytes", 0)
            .unwrap_or(0),
    )
}

/** Joins a provider base URL with an upstream path, preserving an existing query string. */
pub fn join_url(base_url: &str, path: &str) -> String {
    let suffix = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    let without_hash = base_url.split('#').next().unwrap_or(base_url);
    let (base_path, base_query) = match without_hash.split_once('?') {
        Some((p, q)) => (p, q),
        None => (without_hash, ""),
    };
    let base = base_path.trim_end_matches('/');
    let joined = format!("{base}{suffix}");
    if base_query.is_empty() {
        joined
    } else if joined.contains('?') {
        format!("{joined}&{base_query}")
    } else {
        format!("{joined}?{base_query}")
    }
}

fn usable_header_value(value: &str) -> bool {
    value
        .chars()
        .all(|c| c == '\t' || (' '..='~').contains(&c) || ((0x80..=0xff).contains(&(c as u32))))
}

fn sanitized_network_message(
    url: &str,
    error: &reqwest::Error,
    api_key: &str,
    timeout: bool,
) -> String {
    let raw = if error.is_timeout() {
        "operation timed out".to_string()
    } else {
        // Walk the source chain a little for a useful cause (connection refused, dns).
        let mut parts = vec![error.to_string()];
        let mut source: Option<&(dyn std::error::Error + 'static)> =
            std::error::Error::source(error);
        while let Some(cause) = source {
            let text = cause.to_string();
            if !parts.iter().any(|p| p == &text) {
                parts.push(text);
            }
            source = cause.source();
            if parts.len() >= 4 {
                break;
            }
        }
        parts.join(": ")
    };
    let safe_url = redact_url(url);
    let message = scrub_secrets(&raw, &[api_key.to_string()]);
    let message = sanitize_error_message(&message, &[api_key.to_string()]);
    if timeout {
        sanitize_error_message(
            &format!("Upstream request to {safe_url} timed out: {message}"),
            &[api_key.to_string()],
        )
    } else {
        sanitize_error_message(
            &format!("Cannot reach upstream provider at {safe_url}: {message}"),
            &[api_key.to_string()],
        )
    }
}

pub struct RawUpstream {
    pub status: i64,
    pub ok: bool,
    pub response: reqwest::Response,
    pub url: String,
}

#[allow(clippy::too_many_arguments)]
pub async fn upstream_fetch_raw(
    base_url: &str,
    api_key: &str,
    path: &str,
    method: reqwest::Method,
    body: Option<&Value>,
    timeout_ms: i64,
    user_agent: Option<&str>,
) -> Result<RawUpstream, String> {
    let url = join_url(base_url, path);
    let sanitized_key: String = api_key
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
        .collect();
    let authorization = format!("Bearer {sanitized_key}");
    if !usable_header_value(&authorization) || !usable_header_value(&sanitized_key) {
        return Err("Provider credentials are invalid".to_string());
    }
    let ua = match user_agent {
        Some(ua) if usable_header_value(ua) => ua.to_string(),
        _ => "opencode-router/1.0".to_string(),
    };
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| sanitize_error_message(&e.to_string(), &[api_key.to_string()]))?;
    let mut request = client
        .request(method, &url)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .header("authorization", authorization)
        .header("x-api-key", sanitized_key)
        .header("user-agent", ua)
        .timeout(Duration::from_millis(timeout_ms.max(1) as u64));
    if let Some(body) = body {
        let serialized = serde_json::to_string(body)
            .map_err(|e| sanitize_error_message(&e.to_string(), &[api_key.to_string()]))?;
        request = request.body(serialized);
    }
    match request.send().await {
        Ok(response) => {
            let status = response.status().as_u16() as i64;
            let ok = (200..300).contains(&status);
            Ok(RawUpstream {
                status,
                ok,
                response,
                url,
            })
        }
        Err(error) => {
            let timeout = error.is_timeout();
            Err(sanitized_network_message(&url, &error, api_key, timeout))
        }
    }
}

/** Reads at most max_bytes of a body (prefix mode); never errors, returns what arrived. */
pub async fn read_truncated_text(mut response: reqwest::Response, max_bytes: usize) -> String {
    let cap = if max_bytes > 0 { max_bytes } else { usize::MAX };
    let mut collected = Vec::new();
    while collected.len() < cap {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = cap - collected.len();
                if chunk.len() > remaining {
                    collected.extend_from_slice(&chunk[..remaining]);
                    break;
                }
                collected.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&collected).into_owned()
}

/** Reads a JSON body, optionally capped; mirrors readJsonBody. */
pub async fn read_json_body_capped(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Value, String> {
    let cap = if max_bytes > 0 { max_bytes } else { 0 };
    if cap > 0 {
        if let Some(length) = response
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<usize>().ok())
        {
            if length > cap {
                return Err(format!("Upstream response exceeds the {cap}-byte limit."));
            }
        }
    }
    let mut collected = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if cap > 0 && collected.len() + chunk.len() > cap {
                    return Err(format!("Upstream response exceeds the {cap}-byte limit."));
                }
                collected.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(error) => {
                return Err(sanitize_error_message(&error.to_string(), &[]));
            }
        }
    }
    let text = String::from_utf8_lossy(&collected);
    let clean = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if clean.trim().is_empty() {
        return Ok(Value::Null);
    }
    match serde_json::from_str::<Value>(clean) {
        Ok(value) => Ok(value),
        Err(_) => Ok(Value::String(clean.to_string())),
    }
}

fn locate_models(payload: &Value) -> (Vec<NormalizedModel>, bool) {
    let from_list = |list: &[Value]| -> (Vec<NormalizedModel>, bool) {
        let models = extract_models(&Value::Array(list.to_vec()));
        let located = list.is_empty() || !models.is_empty();
        (models, located)
    };
    if let Some(list) = payload.as_array() {
        return from_list(list);
    }
    if let Some(obj) = payload.as_object() {
        let data = obj.get("data").and_then(|v| v.as_array());
        let models = obj.get("models").and_then(|v| v.as_array());
        if let Some(list) = data.or(models) {
            return from_list(list);
        }
    }
    (extract_models(payload), false)
}

fn probe_failure_message(status: i64) -> String {
    if status > 0 {
        format!("Upstream request failed (HTTP {status})")
    } else {
        "Upstream request failed".to_string()
    }
}

fn sync_failure_message(provider_name: &str) -> String {
    format!("Upstream request failed while syncing models for provider \"{provider_name}\"")
}

fn error_message_from(status: i64, body: &str, base_url: &str, secrets: &[String]) -> String {
    upstream_error_from(status as u16, body, &redact_url(base_url), secrets).message
}

/** GETs the provider model catalog and reports success, latency and parsed models. */
pub async fn probe_provider(
    credentials: &ProviderCredentials,
    timeout_ms: Option<i64>,
    max_bytes: usize,
) -> ProviderProbe {
    let started = now_ms();
    match upstream_fetch_raw(
        &credentials.base_url,
        &credentials.api_key,
        "/models",
        reqwest::Method::GET,
        None,
        timeout_ms.unwrap_or(SYNC_TIMEOUT_MS),
        None,
    )
    .await
    {
        Ok(raw) => {
            let latency_ms = now_ms() - started;
            if !raw.ok {
                let body = read_truncated_text(
                    raw.response,
                    probe_body_max_bytes(max_bytes as i64).min(ERROR_BODY_MAX_BYTES),
                )
                .await;
                return ProviderProbe {
                    ok: false,
                    status: raw.status,
                    latency_ms,
                    models: Vec::new(),
                    catalog_located: false,
                    error: probe_failure_message(raw.status),
                    detail: Some(error_message_from(
                        raw.status,
                        &body,
                        &credentials.base_url,
                        std::slice::from_ref(&credentials.api_key),
                    )),
                };
            }
            match read_json_body_capped(raw.response, max_bytes).await {
                Ok(payload) => {
                    let (models, located) = locate_models(&payload);
                    ProviderProbe {
                        ok: true,
                        status: raw.status,
                        latency_ms,
                        models,
                        catalog_located: located,
                        error: String::new(),
                        detail: None,
                    }
                }
                Err(detail) => ProviderProbe {
                    ok: false,
                    status: 0,
                    latency_ms: now_ms() - started,
                    models: Vec::new(),
                    catalog_located: false,
                    error: probe_failure_message(0),
                    detail: Some(detail),
                },
            }
        }
        Err(detail) => ProviderProbe {
            ok: false,
            status: 0,
            latency_ms: now_ms() - started,
            models: Vec::new(),
            catalog_located: false,
            error: probe_failure_message(0),
            detail: Some(detail),
        },
    }
}

fn failure_state(status: i64) -> &'static str {
    if status == 429 || status == 503 || status == 529 || (500..600).contains(&status) {
        "cooldown"
    } else {
        "error"
    }
}

/** Persists a successful provider probe and announces it. */
pub fn record_probe_success(
    state: &AdminState,
    provider_id: &str,
    latency_ms: i64,
    status: i64,
) -> AdminResult<()> {
    if state
        .repo
        .record_provider_success(provider_id, latency_ms)
        .or500()?
    {
        state.events.emit_provider(&ProviderEvent {
            provider_id: provider_id.to_string(),
            state: "ok".to_string(),
            status: Some(status),
            message: None,
            ts: now_ms(),
        });
    }
    Ok(())
}

pub fn record_probe_failure(
    state: &AdminState,
    provider_id: &str,
    probe: &ProviderProbe,
    cooldown_ms: i64,
) {
    let _ = state.repo.record_provider_failure(
        provider_id,
        if probe.status > 0 {
            Some(probe.status)
        } else {
            None
        },
        &probe.error,
        cooldown_ms,
    );
    state.events.emit_provider(&ProviderEvent {
        provider_id: provider_id.to_string(),
        state: failure_state(probe.status).to_string(),
        status: if probe.status > 0 {
            Some(probe.status)
        } else {
            None
        },
        message: Some(probe.error.clone()),
        ts: now_ms(),
    });
}

fn config_changed_error() -> HttpError {
    HttpError::new(
        409,
        "config_changed",
        "Provider configuration changed while syncing models; nothing was written",
    )
}

/** Probes a stored provider and persists the outcome (counters, cooldown, SSE event). */
pub async fn probe_and_record(
    state: &AdminState,
    provider: &ProviderRow,
    cooldown_ms: i64,
    timeout_ms: Option<i64>,
    max_bytes: Option<usize>,
    log: &(dyn Fn(&str, &ProviderProbe) + Sync),
) -> AdminResult<ProviderProbe> {
    assert_public_provider_url_resolved(
        &provider.base_url,
        state.config.provider_allow_private_hosts,
    )
    .await?;
    let probe = probe_provider(
        &ProviderCredentials {
            base_url: provider.base_url.clone(),
            api_key: provider.api_key.clone(),
        },
        timeout_ms,
        max_bytes.unwrap_or_else(|| probe_max_bytes(state)),
    )
    .await;
    if probe.ok {
        return Ok(probe);
    }
    let current = state.repo.get_provider(&provider.id).or500()?;
    let current_matches = match &current {
        Some(current) => {
            current.base_url == provider.base_url
                && current.api_key == provider.api_key
                && current.enabled == provider.enabled
        }
        None => false,
    };
    if !current_matches {
        return Ok(probe);
    }
    let detail = probe.detail.clone().unwrap_or_else(|| {
        if probe.error.is_empty() {
            "unknown error".to_string()
        } else {
            probe.error.clone()
        }
    });
    log(&detail, &probe);
    record_probe_failure(state, &provider.id, &probe, cooldown_ms);
    Ok(probe)
}

enum SyncError {
    /** Authored error propagated to the client (SSRF 400, config_changed 409). */
    Http(HttpError),
    /** Upstream failure already persisted/logged; carries the measured latency. */
    Upstream {
        latency_ms: i64,
        already_logged: bool,
    },
}

async fn sync_provider_models(
    state: &AdminState,
    provider: &ProviderRow,
) -> Result<SyncResult, SyncError> {
    if let Err(error) = assert_public_provider_url_resolved(
        &provider.base_url,
        state.config.provider_allow_private_hosts,
    )
    .await
    {
        return Err(SyncError::Http(error));
    }
    let generation_at_start = current_config_generation();
    let config_changed = || -> bool {
        current_config_generation() != generation_at_start
            || state
                .repo
                .get_provider(&provider.id)
                .ok()
                .flatten()
                .is_none()
    };
    let probe = probe_provider(
        &ProviderCredentials {
            base_url: provider.base_url.clone(),
            api_key: provider.api_key.clone(),
        },
        Some(SYNC_TIMEOUT_MS),
        probe_max_bytes(state),
    )
    .await;
    if !probe.ok {
        if config_changed() {
            return Err(SyncError::Http(config_changed_error()));
        }
        tracing::warn!(
            provider_id = %provider.id,
            status = probe.status,
            detail = probe.detail.as_deref().unwrap_or(""),
            "provider model sync probe failed"
        );
        let configured = state
            .repo
            .get_int("provider_cooldown_ms", 60_000)
            .unwrap_or(60_000);
        record_probe_failure(state, &provider.id, &probe, configured.max(0));
        return Err(SyncError::Upstream {
            latency_ms: probe.latency_ms,
            already_logged: true,
        });
    }
    if config_changed() {
        return Err(SyncError::Http(config_changed_error()));
    }
    if !probe.catalog_located {
        tracing::warn!(
            provider_id = %provider.id,
            status = probe.status,
            "provider model sync returned an unrecognized catalog"
        );
        return Ok(SyncResult {
            added: 0,
            updated: 0,
            removed: 0,
            total: 0,
            provider_id: provider.id.clone(),
            synced_at: now_ms(),
            latency_ms: probe.latency_ms,
            warning: Some(UNRECOGNIZED_CATALOG_WARNING.to_string()),
        });
    }
    let synced_at = now_ms();
    let provider_id = provider.id.clone();
    let generation_start = generation_at_start;
    let counts: Result<Result<(i64, i64, i64), HttpError>, okr_db::DbError> =
        state.repo.transaction(|repo| {
            let changed = current_config_generation() != generation_start
                || repo.get_provider(&provider_id)?.is_none();
            if changed {
                return Ok(Err(config_changed_error()));
            }
            let existing = repo.list_models()?;
            let mut by_id: HashMap<String, ModelRow> = existing
                .iter()
                .cloned()
                .map(|m| (m.id.clone(), m))
                .collect();
            let mut upstream_ids: HashSet<String> = HashSet::new();
            let mut added = 0i64;
            let mut updated = 0i64;
            let mut removed = 0i64;
            for model in &probe.models {
                upstream_ids.insert(model.id.clone());
                let current = by_id.get(&model.id).cloned();
                if let Some(current) = &current {
                    if current.source == ModelSource::Manual {
                        continue;
                    }
                    if let Some(owner) = &current.provider_id {
                        if owner != &provider_id {
                            continue;
                        }
                    }
                }
                let mut upsert = ModelUpsert::new(model.id.clone());
                upsert.name = Some(model.name.clone());
                upsert.provider_id = Some(Some(provider_id.clone()));
                upsert.context_length = Some(model.context_length);
                upsert.max_output_tokens = Some(model.max_output_tokens);
                upsert.capabilities = Some(model.capabilities.clone());
                upsert.reasoning = Some(model.reasoning.clone());
                upsert.source = Some(ModelSource::Sync);
                let result = repo.upsert_model(&upsert, current.as_ref())?;
                by_id.insert(result.row.id.clone(), result.row.clone());
                if result.created {
                    added += 1;
                } else {
                    updated += 1;
                }
            }
            for row in &existing {
                if row.source != ModelSource::Sync {
                    continue;
                }
                if row.provider_id.as_deref() != Some(provider_id.as_str()) {
                    continue;
                }
                if upstream_ids.contains(&row.id) {
                    continue;
                }
                if repo.delete_model(&row.id)? {
                    removed += 1;
                }
            }
            repo.set_setting(
                okr_core::settings::SETTING_MODELS_SYNCED_AT,
                &synced_at.to_string(),
            )?;
            repo.set_setting(
                okr_core::settings::SETTING_MODELS_SYNC_PROVIDER_ID,
                &provider_id,
            )?;
            Ok(Ok((added, updated, removed)))
        });
    let inner = match counts {
        Ok(inner) => inner,
        Err(error) => {
            tracing::error!(error = %error, "admin database operation failed");
            return Err(SyncError::Http(internal_error()));
        }
    };
    let (added, updated, removed) = match inner {
        Ok(counts) => counts,
        Err(error) => return Err(SyncError::Http(error)),
    };
    Ok(SyncResult {
        added,
        updated,
        removed,
        total: probe.models.len() as i64,
        provider_id: provider.id.clone(),
        synced_at,
        latency_ms: probe.latency_ms,
        warning: None,
    })
}

/** Shared body of sync-models routes: maps failures, records success and audits. */
pub async fn run_provider_sync_route(
    state: &AdminState,
    provider: &ProviderRow,
    info: &RequestInfo,
    audit_action: &str,
    log_message: &str,
) -> AdminResult<SyncResult> {
    let result = match sync_provider_models(state, provider).await {
        Ok(result) => result,
        Err(SyncError::Http(error)) => return Err(error),
        Err(SyncError::Upstream {
            latency_ms: _,
            already_logged,
        }) => {
            if !already_logged {
                tracing::warn!(provider_id = %provider.id, "{}", log_message);
            }
            return Err(HttpError::new(
                502,
                "sync_failed",
                sync_failure_message(&provider.name),
            ));
        }
    };
    if result.warning.is_none() {
        record_probe_success(state, &provider.id, result.latency_ms, 200)?;
    }
    let detail = match &result.warning {
        Some(warning) => format!("warning={warning}"),
        None => format!(
            "added={} updated={} removed={} total={}",
            result.added, result.updated, result.removed, result.total
        ),
    };
    audit(
        state,
        audit_action,
        Some(&provider.id),
        Some(&detail),
        Some(info),
        None,
    );
    Ok(result)
}

/** Syncs every enabled provider (one transaction each); failures do not abort others. */
pub async fn sync_all_enabled_providers(
    state: &AdminState,
    concurrency: Option<usize>,
) -> AdminResult<SyncAllResult> {
    let generation_at_start = current_config_generation();
    let providers: Vec<ProviderRow> = state
        .repo
        .list_providers()
        .or500()?
        .into_iter()
        .filter(|p| p.enabled)
        .collect();
    let worker_count = concurrency.unwrap_or(2).max(1).min(providers.len().max(1));
    let outcomes: Arc<Mutex<Vec<Option<ProviderSyncOutcome>>>> =
        Arc::new(Mutex::new(vec![None; providers.len()]));
    let cursor = Arc::new(AtomicUsize::new(0));
    let mut handles = Vec::new();
    for _ in 0..worker_count {
        let state = state.clone();
        let providers = providers.clone();
        let outcomes = outcomes.clone();
        let cursor = cursor.clone();
        handles.push(tokio::spawn(async move {
            loop {
                let index = cursor.fetch_add(1, Ordering::SeqCst);
                if index >= providers.len() {
                    break;
                }
                let provider = &providers[index];
                let outcome = match sync_provider_models(&state, provider).await {
                    Ok(result) => {
                        if result.warning.is_none() {
                            let _ =
                                record_probe_success(&state, &provider.id, result.latency_ms, 200);
                        }
                        ProviderSyncOutcome {
                            provider_id: provider.id.clone(),
                            provider_name: provider.name.clone(),
                            ok: result.warning.is_none(),
                            warning: result.warning.clone(),
                            error: None,
                            added: result.added,
                            updated: result.updated,
                            removed: result.removed,
                            total: result.total,
                            latency_ms: result.latency_ms,
                        }
                    }
                    Err(SyncError::Http(error)) => {
                        tracing::warn!(
                            provider_id = %provider.id,
                            detail = %error.message,
                            "provider model sync failed"
                        );
                        ProviderSyncOutcome {
                            provider_id: provider.id.clone(),
                            provider_name: provider.name.clone(),
                            ok: false,
                            warning: None,
                            error: Some(error.message),
                            added: 0,
                            updated: 0,
                            removed: 0,
                            total: 0,
                            latency_ms: 0,
                        }
                    }
                    Err(SyncError::Upstream {
                        latency_ms,
                        already_logged,
                    }) => {
                        if !already_logged {
                            tracing::warn!(
                                provider_id = %provider.id,
                                "provider model sync failed"
                            );
                        }
                        ProviderSyncOutcome {
                            provider_id: provider.id.clone(),
                            provider_name: provider.name.clone(),
                            ok: false,
                            warning: None,
                            error: Some(sync_failure_message(&provider.name)),
                            added: 0,
                            updated: 0,
                            removed: 0,
                            total: 0,
                            latency_ms,
                        }
                    }
                };
                outcomes.lock().unwrap_or_else(|e| e.into_inner())[index] = Some(outcome);
            }
        }));
    }
    for handle in handles {
        let _ = handle.await;
    }
    let outcomes: Vec<ProviderSyncOutcome> = outcomes
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .iter()
        .map(|o| {
            o.clone().unwrap_or_else(|| ProviderSyncOutcome {
                provider_id: String::new(),
                provider_name: String::new(),
                ok: false,
                warning: None,
                error: Some("sync aborted".to_string()),
                added: 0,
                updated: 0,
                removed: 0,
                total: 0,
                latency_ms: 0,
            })
        })
        .collect();
    let succeeded: Vec<&ProviderSyncOutcome> = outcomes.iter().filter(|o| o.ok).collect();
    let added: i64 = outcomes.iter().map(|o| o.added).sum();
    let updated: i64 = outcomes.iter().map(|o| o.updated).sum();
    let removed: i64 = outcomes.iter().map(|o| o.removed).sum();
    let total: i64 = outcomes.iter().map(|o| o.total).sum();
    let synced_at = now_ms();
    if providers.len() > 1
        && !succeeded.is_empty()
        && current_config_generation() == generation_at_start
    {
        let provider_attr = if succeeded.len() == 1 {
            succeeded[0].provider_id.clone()
        } else {
            String::new()
        };
        let _ = state.repo.transaction(|repo| {
            if current_config_generation() != generation_at_start {
                return Ok(());
            }
            repo.set_setting(
                okr_core::settings::SETTING_MODELS_SYNCED_AT,
                &synced_at.to_string(),
            )?;
            repo.set_setting(
                okr_core::settings::SETTING_MODELS_SYNC_PROVIDER_ID,
                &provider_attr,
            )?;
            Ok(())
        });
    }
    let provider_id = if succeeded.len() == 1 {
        succeeded[0].provider_id.clone()
    } else {
        String::new()
    };
    let latency_ms = outcomes.iter().map(|o| o.latency_ms).max().unwrap_or(0);
    Ok(SyncAllResult {
        base: SyncResult {
            added,
            updated,
            removed,
            total,
            provider_id,
            synced_at,
            latency_ms,
            warning: None,
        },
        providers: outcomes,
    })
}

/** Result of POST /providers/:id/test-model or /providers/test-model. */
pub fn test_model_result_json(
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

#[allow(dead_code)]
fn _unused(_: &str) -> String {
    format!("{}{}", "", "")
}
