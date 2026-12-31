//! /admin/api/settings/export and /admin/api/settings/import: full configuration backup
//! and restore (ported from src/admin/transfer.ts).
//! Settings (including the dashboard password hash), providers, models and gateway keys.
//! Request logs, audit rows and sessions are never part of a snapshot.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use axum::body::Body;
use axum::extract::State;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::Extension;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use okr_core::crypto::is_valid_scrypt_hash;
use okr_core::settings::known_setting_keys;
use okr_core::types::*;
use okr_db::SnapshotData;
use rand::RngCore;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};

use crate::auth::AttemptRecord;
use crate::config_gen::bump_config_generation;
use crate::util::*;
use crate::{AdminState, DbExt};

pub const SNAPSHOT_KIND: &str = "opencode-router.settings";
pub const SNAPSHOT_VERSION: i64 = 1;
const MAX_SNAPSHOT_PROVIDERS: usize = 500;
const MAX_SNAPSHOT_MODELS: usize = 20_000;
const MAX_SNAPSHOT_KEYS: usize = 1_000;
const ENCRYPTED_KIND: &str = "opencode-router.settings.encrypted";
const ENCRYPTED_VERSION: i64 = 1;
const BACKUP_N: u32 = 16_384;
const BACKUP_R: u32 = 8;
const BACKUP_P: u32 = 1;
const BACKUP_AAD: &[u8] = b"opencode-router.settings.encrypted:1";

/* ---------------------------------------------------------------- encryption */

fn scrypt_key(password: &str, salt: &[u8]) -> AdminResult<Vec<u8>> {
    let params = scrypt::Params::new(14, BACKUP_R, BACKUP_P, 32).map_err(|_| {
        HttpError::new(
            400,
            "invalid_request",
            "Encrypted backup could not be decrypted with this password",
        )
    })?;
    let mut key = vec![0u8; 32];
    scrypt::scrypt(password.as_bytes(), salt, &params, &mut key).map_err(|_| {
        HttpError::new(
            400,
            "invalid_request",
            "Encrypted backup could not be decrypted with this password",
        )
    })?;
    Ok(key)
}

pub fn encrypt_snapshot_json(snapshot: &Value, password: &str) -> AdminResult<Value> {
    let mut salt = [0u8; 16];
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut salt);
    rand::thread_rng().fill_bytes(&mut iv);
    let key = scrypt_key(password, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(&key)
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
    let plaintext = serde_json::to_vec(snapshot)
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
    let mut encrypted = cipher
        .encrypt(
            &Nonce::from(iv),
            Payload {
                msg: &plaintext,
                aad: BACKUP_AAD,
            },
        )
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
    if encrypted.len() < 16 {
        return Err(HttpError::new(
            500,
            "internal_error",
            "Internal server error",
        ));
    }
    let tag = encrypted.split_off(encrypted.len() - 16);
    Ok(json!({
        "kind": ENCRYPTED_KIND,
        "version": ENCRYPTED_VERSION,
        "kdf": {
            "name": "scrypt",
            "N": BACKUP_N,
            "r": BACKUP_R,
            "p": BACKUP_P,
            "salt": URL_SAFE_NO_PAD.encode(salt),
        },
        "cipher": "aes-256-gcm",
        "iv": URL_SAFE_NO_PAD.encode(iv),
        "tag": URL_SAFE_NO_PAD.encode(tag),
        "data": URL_SAFE_NO_PAD.encode(encrypted),
    }))
}

fn number_is(value: Option<&Value>, expected: i64) -> bool {
    match value {
        Some(Value::Number(n)) => {
            n.as_i64() == Some(expected) || n.as_f64() == Some(expected as f64)
        }
        _ => false,
    }
}

pub fn decrypt_snapshot_envelope(envelope: &Value, password: &str) -> AdminResult<Value> {
    let Some(obj) = envelope.as_object() else {
        return fail(400, "invalid_request", "Malformed encrypted backup");
    };
    if !number_is(obj.get("version"), ENCRYPTED_VERSION)
        || obj.get("cipher").and_then(|v| v.as_str()) != Some("aes-256-gcm")
    {
        return fail(
            400,
            "invalid_request",
            "Unsupported encrypted backup format",
        );
    }
    let kdf = obj.get("kdf").and_then(|v| v.as_object());
    let malformed = || HttpError::new(400, "invalid_request", "Malformed encrypted backup");
    let Some(kdf) = kdf else {
        return Err(malformed());
    };
    if kdf.get("name").and_then(|v| v.as_str()) != Some("scrypt")
        || !number_is(kdf.get("N"), BACKUP_N as i64)
        || !number_is(kdf.get("r"), BACKUP_R as i64)
        || !number_is(kdf.get("p"), BACKUP_P as i64)
    {
        return Err(malformed());
    }
    let salt = kdf.get("salt").and_then(|v| v.as_str());
    let iv = obj.get("iv").and_then(|v| v.as_str());
    let tag = obj.get("tag").and_then(|v| v.as_str());
    let data = obj.get("data").and_then(|v| v.as_str());
    let (Some(salt), Some(iv), Some(tag), Some(data)) = (salt, iv, tag, data) else {
        return Err(malformed());
    };
    let decrypt_error = || {
        HttpError::new(
            400,
            "invalid_request",
            "Encrypted backup could not be decrypted with this password",
        )
    };
    let salt = URL_SAFE_NO_PAD.decode(salt).map_err(|_| decrypt_error())?;
    let iv = URL_SAFE_NO_PAD.decode(iv).map_err(|_| decrypt_error())?;
    let tag = URL_SAFE_NO_PAD.decode(tag).map_err(|_| decrypt_error())?;
    let data = URL_SAFE_NO_PAD.decode(data).map_err(|_| decrypt_error())?;
    if iv.len() != 12 || tag.len() != 16 {
        return Err(decrypt_error());
    }
    let key = scrypt_key(password, &salt).map_err(|_| decrypt_error())?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| decrypt_error())?;
    let mut combined = data;
    combined.extend_from_slice(&tag);
    let plaintext = cipher
        .decrypt(
            &Nonce::try_from(iv.as_slice()).map_err(|_| decrypt_error())?,
            Payload {
                msg: &combined,
                aad: BACKUP_AAD,
            },
        )
        .map_err(|_| decrypt_error())?;
    serde_json::from_slice::<Value>(&plaintext).map_err(|_| decrypt_error())
}

/* ---------------------------------------------------------------- transfer password limiter */

pub const TRANSFER_MAX_ATTEMPTS: i64 = 10;
pub const TRANSFER_WINDOW_MS: i64 = 5 * 60 * 1000;

#[derive(Default)]
pub struct TransferLimiter {
    pub attempts: HashMap<String, AttemptRecord>,
    pub in_flight: HashMap<String, i64>,
}

pub fn reset_transfer_attempts(state: &AdminState) {
    let mut limiter = state.transfer.lock().unwrap_or_else(|e| e.into_inner());
    limiter.attempts.clear();
    limiter.in_flight.clear();
}

pub fn transfer_attempt_count(state: &AdminState) -> usize {
    state
        .transfer
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .attempts
        .len()
}

fn prune_transfer_attempts(limiter: &mut TransferLimiter, now: i64) {
    limiter
        .attempts
        .retain(|_, record| now - record.first_at < TRANSFER_WINDOW_MS);
}

fn transfer_rate_limit(limiter: &TransferLimiter, session_id: Option<&str>, now: i64) -> i64 {
    let Some(session_id) = session_id else {
        return 0;
    };
    let record = limiter.attempts.get(session_id).copied();
    let active = match record {
        Some(r) if now - r.first_at >= TRANSFER_WINDOW_MS => None,
        other => other,
    };
    let pending = limiter.in_flight.get(session_id).copied().unwrap_or(0);
    let count = active.map(|r| r.count).unwrap_or(0) + pending;
    if count < TRANSFER_MAX_ATTEMPTS {
        return 0;
    }
    let first_at = active.map(|r| r.first_at).unwrap_or(now);
    let remaining = first_at + TRANSFER_WINDOW_MS - now;
    ((remaining + 999) / 1000).max(1)
}

pub fn record_transfer_failure(state: &AdminState, session_id: Option<&str>, now: i64) {
    let Some(session_id) = session_id else {
        return;
    };
    let mut limiter = state.transfer.lock().unwrap_or_else(|e| e.into_inner());
    prune_transfer_attempts(&mut limiter, now);
    match limiter.attempts.get(session_id).copied() {
        Some(record) if now - record.first_at < TRANSFER_WINDOW_MS => {
            limiter.attempts.insert(
                session_id.to_string(),
                AttemptRecord {
                    count: record.count + 1,
                    first_at: record.first_at,
                },
            );
        }
        _ => {
            limiter.attempts.insert(
                session_id.to_string(),
                AttemptRecord {
                    count: 1,
                    first_at: now,
                },
            );
        }
    }
}

pub fn clear_transfer_attempts(state: &AdminState, session_id: Option<&str>) {
    if let Some(session_id) = session_id {
        state
            .transfer
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .attempts
            .remove(session_id);
    }
}

/** Shared gate for every endpoint that verifies the dashboard password. */
pub fn assert_password_attempt_allowed(
    state: &AdminState,
    session_id: Option<&str>,
    action: &str,
    req: Option<&RequestInfo>,
) -> AdminResult<()> {
    let retry_after = {
        let limiter = state.transfer.lock().unwrap_or_else(|e| e.into_inner());
        transfer_rate_limit(&limiter, session_id, now_ms())
    };
    if retry_after <= 0 {
        return Ok(());
    }
    audit(
        state,
        &format!("{action}.throttled"),
        None,
        Some(&format!("retryAfter={retry_after}s")),
        req,
        None,
    );
    Err(HttpError::new(
        429,
        "too_many_attempts",
        format!("Too many failed password attempts. Try again in {retry_after}s."),
    )
    .with_retry_after(retry_after))
}

/** Prunes, checks both limits and reserves one slot under a single mutex acquisition. */
pub fn reserve_password_attempt(
    state: &AdminState,
    session_id: Option<&str>,
    action: &str,
    req: Option<&RequestInfo>,
) -> AdminResult<()> {
    let now = now_ms();
    let retry_after = {
        let mut limiter = state.transfer.lock().unwrap_or_else(|e| e.into_inner());
        prune_transfer_attempts(&mut limiter, now);
        let retry_after = transfer_rate_limit(&limiter, session_id, now);
        if retry_after <= 0 {
            if let Some(session_id) = session_id {
                *limiter.in_flight.entry(session_id.to_string()).or_insert(0) += 1;
            }
        }
        retry_after
    };
    if retry_after <= 0 {
        return Ok(());
    }
    audit(
        state,
        &format!("{action}.throttled"),
        None,
        Some(&format!("retryAfter={retry_after}s")),
        req,
        None,
    );
    Err(HttpError::new(
        429,
        "too_many_attempts",
        format!("Too many failed password attempts. Try again in {retry_after}s."),
    )
    .with_retry_after(retry_after))
}

/** Releases the reservation and records the failure only when verification failed. */
pub fn finish_password_attempt(
    state: &AdminState,
    session_id: Option<&str>,
    failed: bool,
    now: i64,
) {
    let Some(session_id) = session_id else {
        return;
    };
    {
        let mut limiter = state.transfer.lock().unwrap_or_else(|e| e.into_inner());
        let pending = limiter.in_flight.get(session_id).copied().unwrap_or(0);
        if pending <= 1 {
            limiter.in_flight.remove(session_id);
        } else {
            limiter
                .in_flight
                .insert(session_id.to_string(), pending - 1);
        }
    }
    if failed {
        record_transfer_failure(state, Some(session_id), now);
    }
}

async fn confirm_password(
    state: &AdminState,
    info: &RequestInfo,
    body: &Map<String, Value>,
    action: &str,
) -> AdminResult<String> {
    let session_id = info.session.as_ref().map(|s| s.id.clone());
    let now = now_ms();
    reserve_password_attempt(state, session_id.as_deref(), action, Some(info))?;
    let password = match as_string(body.get("password")) {
        Some(password) => password,
        None => {
            finish_password_attempt(state, session_id.as_deref(), false, now);
            return fail(400, "invalid_request", "password is required");
        }
    };
    if let Err(error) = assert_password_length(&password, "password") {
        finish_password_attempt(state, session_id.as_deref(), false, now);
        return Err(error);
    }
    let verified = crate::seed::verify_dashboard_password_async(state, &password).await;
    if !verified {
        finish_password_attempt(state, session_id.as_deref(), true, now);
        audit(
            state,
            &format!("{action}.denied"),
            None,
            Some("invalid password"),
            Some(info),
            None,
        );
        return fail(401, "invalid_password", "Invalid password");
    }
    finish_password_attempt(state, session_id.as_deref(), false, now);
    clear_transfer_attempts(state, session_id.as_deref());
    Ok(password)
}

/* ---------------------------------------------------------------- snapshot parsing */

fn is_record(value: &Value) -> bool {
    value.is_object()
}

fn require_field(value: Option<&Value>, field: &str, max_length: usize) -> AdminResult<String> {
    let Some(parsed) = as_string(value) else {
        return fail(400, "invalid_request", format!("{field} is required"));
    };
    if parsed.chars().count() > max_length {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be at most {max_length} characters"),
        );
    }
    assert_no_control_chars(&parsed, field)?;
    Ok(parsed)
}

fn optional_flag(value: Option<&Value>, field: &str, fallback: bool) -> AdminResult<bool> {
    match value {
        None => Ok(fallback),
        Some(v) => match as_bool(Some(v)) {
            Some(b) => Ok(b),
            None => fail(
                400,
                "invalid_request",
                format!("{field} must be true or false"),
            ),
        },
    }
}

fn require_timestamp(value: Option<&Value>, field: &str, fallback: i64) -> AdminResult<i64> {
    match value {
        None | Some(Value::Null) => Ok(fallback),
        Some(v) => strict_int(Some(v), field, fallback),
    }
}

fn require_array<'a>(
    value: Option<&'a Value>,
    field: &str,
    max: usize,
) -> AdminResult<&'a Vec<Value>> {
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return fail(400, "invalid_request", format!("{field} must be an array"));
    };
    if arr.len() > max {
        return fail(
            400,
            "invalid_request",
            format!("{field} must contain at most {max} entries"),
        );
    }
    Ok(arr)
}

fn parse_providers(value: Option<&Value>, state: &AdminState) -> AdminResult<Vec<ProviderRow>> {
    let entries = require_array(value, "data.providers", MAX_SNAPSHOT_PROVIDERS)?;
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let field = format!("data.providers[{index}]");
        if !is_record(entry) {
            return fail(400, "invalid_request", format!("{field} must be an object"));
        }
        let id = provider_id_from(entry.get("id"), &format!("{field}.id"))?;
        if !seen.insert(id.clone()) {
            return fail(
                400,
                "invalid_request",
                format!("{field}.id \"{id}\" is duplicated"),
            );
        }
        let base_url_raw = require_field(
            entry.get("baseUrl"),
            &format!("{field}.baseUrl"),
            MAX_PROVIDER_BASE_URL_CHARS,
        )?;
        let base_url = http_base_url(Some(&Value::String(base_url_raw)))?;
        assert_public_provider_url(&base_url, state.config.provider_allow_private_hosts)?;
        let api_key = require_field(entry.get("apiKey"), &format!("{field}.apiKey"), 4096)?;
        assert_api_key(&api_key, &format!("{field}.apiKey"))?;
        let status_raw = as_string(entry.get("status")).unwrap_or_else(|| "unknown".to_string());
        let status: ProviderStatus = status_raw.parse().map_err(|_| {
            HttpError::new(
                400,
                "invalid_request",
                format!("{field}.status must be one of unknown, ok, error, cooldown"),
            )
        })?;
        let now = now_ms();
        let name = provider_name_from(entry.get("name"), &format!("{field}.name"))?;
        let enabled = optional_flag(entry.get("enabled"), &format!("{field}.enabled"), true)?;
        let priority = match entry.get("priority") {
            None => 100,
            Some(v) => priority_from(Some(v), &format!("{field}.priority"))?,
        };
        let cooldown_until = optional_strict_int(
            entry.get("cooldownUntil"),
            &format!("{field}.cooldownUntil"),
        )?;
        let last_error = match entry.get("lastError") {
            None | Some(Value::Null) => None,
            Some(v) => Some(require_field(Some(v), &format!("{field}.lastError"), 500)?),
        };
        let last_checked_at = optional_strict_int(
            entry.get("lastCheckedAt"),
            &format!("{field}.lastCheckedAt"),
        )?;
        let last_latency_ms = optional_strict_int(
            entry.get("lastLatencyMs"),
            &format!("{field}.lastLatencyMs"),
        )?;
        let success_count = strict_int(
            entry.get("successCount"),
            &format!("{field}.successCount"),
            0,
        )?;
        let failure_count = strict_int(
            entry.get("failureCount"),
            &format!("{field}.failureCount"),
            0,
        )?;
        let created_at =
            require_timestamp(entry.get("createdAt"), &format!("{field}.createdAt"), now)?;
        let updated_at =
            require_timestamp(entry.get("updatedAt"), &format!("{field}.updatedAt"), now)?;
        let headers = provider_headers_from(entry.get("headers"))?.unwrap_or_default();
        let model_aliases = model_aliases_from(entry.get("modelAliases"))?.unwrap_or_default();
        let max_concurrency = provider_concurrency_from(entry.get("maxConcurrency"))?.unwrap_or(0);
        let weight = provider_weight_from(entry.get("weight"))?.unwrap_or(1);
        out.push(ProviderRow {
            id,
            name,
            base_url,
            api_key,
            enabled,
            priority,
            status,
            cooldown_until,
            last_error,
            last_checked_at,
            last_latency_ms,
            success_count,
            failure_count,
            created_at,
            updated_at,
            headers,
            model_aliases,
            max_concurrency,
            weight,
        });
    }
    Ok(out)
}

fn parse_models(
    value: Option<&Value>,
    provider_ids: &HashSet<String>,
) -> AdminResult<Vec<ModelRow>> {
    let entries = require_array(value, "data.models", MAX_SNAPSHOT_MODELS)?;
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let field = format!("data.models[{index}]");
        if !is_record(entry) {
            return fail(400, "invalid_request", format!("{field} must be an object"));
        }
        let id = model_id_from(entry.get("id"), &format!("{field}.id"))?;
        if !seen.insert(id.clone()) {
            return fail(
                400,
                "invalid_request",
                format!("{field}.id \"{id}\" is duplicated"),
            );
        }
        let source_raw = match entry.get("source") {
            None => "manual".to_string(),
            Some(_) => require_field(entry.get("source"), &format!("{field}.source"), 16)?,
        };
        let source: ModelSource = source_raw.parse().map_err(|_| {
            HttpError::new(
                400,
                "invalid_request",
                format!("{field}.source must be sync or manual"),
            )
        })?;
        let now = now_ms();
        let raw_name = match entry.get("name") {
            None | Some(Value::Null) => None,
            Some(v) => Some(model_name_from(Some(v), &format!("{field}.name"))?),
        };
        let provider_id = match entry.get("providerId") {
            None | Some(Value::Null) => None,
            Some(v) => Some(require_field(
                Some(v),
                &format!("{field}.providerId"),
                MAX_PROVIDER_ID_CHARS,
            )?),
        };
        if let Some(pid) = &provider_id {
            if !provider_ids.contains(pid) {
                return fail(
                    400,
                    "invalid_request",
                    format!("{field}.providerId references an unknown provider"),
                );
            }
        }
        if source == ModelSource::Sync && provider_id.is_none() {
            return fail(
                400,
                "invalid_request",
                format!("{field}.providerId is required for synced models"),
            );
        }
        let context_length = optional_strict_int(
            entry.get("contextLength"),
            &format!("{field}.contextLength"),
        )?;
        let max_output_tokens = optional_strict_int(
            entry.get("maxOutputTokens"),
            &format!("{field}.maxOutputTokens"),
        )?;
        let capabilities =
            capabilities_from(entry.get("capabilities"), &format!("{field}.capabilities"))?
                .unwrap_or_default();
        let reasoning = reasoning_from(entry.get("reasoning"), &format!("{field}.reasoning"))?
            .unwrap_or_default();
        let enabled = optional_flag(entry.get("enabled"), &format!("{field}.enabled"), true)?;
        let created_at =
            require_timestamp(entry.get("createdAt"), &format!("{field}.createdAt"), now)?;
        let updated_at =
            require_timestamp(entry.get("updatedAt"), &format!("{field}.updatedAt"), now)?;
        out.push(ModelRow {
            id: id.clone(),
            name: raw_name.unwrap_or(id),
            provider_id,
            context_length,
            max_output_tokens,
            capabilities,
            reasoning,
            enabled,
            source,
            created_at,
            updated_at,
        });
    }
    Ok(out)
}

fn parse_api_keys(value: Option<&Value>) -> AdminResult<Vec<ApiKeyRow>> {
    let entries = require_array(value, "data.apiKeys", MAX_SNAPSHOT_KEYS)?;
    let mut seen_ids = HashSet::new();
    let mut seen_hashes = HashSet::new();
    let mut out = Vec::with_capacity(entries.len());
    for (index, entry) in entries.iter().enumerate() {
        let field = format!("data.apiKeys[{index}]");
        if !is_record(entry) {
            return fail(400, "invalid_request", format!("{field} must be an object"));
        }
        let id = require_field(entry.get("id"), &format!("{field}.id"), 64)?;
        let key_hash = require_field(entry.get("keyHash"), &format!("{field}.keyHash"), 64)?;
        let valid_hash = key_hash.len() == 64
            && key_hash
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        if !valid_hash {
            return fail(
                400,
                "invalid_request",
                format!("{field}.keyHash must be a 64-character hex SHA-256 hash"),
            );
        }
        if !seen_ids.insert(id.clone()) {
            return fail(
                400,
                "invalid_request",
                format!("{field}.id \"{id}\" is duplicated"),
            );
        }
        if !seen_hashes.insert(key_hash.clone()) {
            return fail(
                400,
                "invalid_request",
                format!("{field}.keyHash is duplicated"),
            );
        }
        let now = now_ms();
        let revoked_at =
            optional_strict_int(entry.get("revokedAt"), &format!("{field}.revokedAt"))?;
        let enabled = optional_flag(entry.get("enabled"), &format!("{field}.enabled"), true)?;
        if enabled && revoked_at.is_some() {
            return fail(
                400,
                "invalid_request",
                format!("{field} cannot be enabled after it was revoked"),
            );
        }
        let name = key_name_from(entry.get("name"), &format!("{field}.name"))?;
        let key_prefix = require_field(entry.get("keyPrefix"), &format!("{field}.keyPrefix"), 16)?;
        let key_suffix = require_field(entry.get("keySuffix"), &format!("{field}.keySuffix"), 16)?;
        let request_count = strict_int(
            entry.get("requestCount"),
            &format!("{field}.requestCount"),
            0,
        )?;
        let last_used_at =
            optional_strict_int(entry.get("lastUsedAt"), &format!("{field}.lastUsedAt"))?;
        let created_at =
            require_timestamp(entry.get("createdAt"), &format!("{field}.createdAt"), now)?;
        let rate_limit_rpm = key_rate_limit_import_from(
            entry.get("rateLimitRpm"),
            &format!("{field}.rateLimitRpm"),
            0,
        )?;
        let allowed_models = key_allowed_models_import_from(
            entry.get("allowedModels"),
            &format!("{field}.allowedModels"),
            Vec::new(),
        )?;
        let allowed_cidrs = key_allowed_cidrs_import_from(
            entry.get("allowedCidrs"),
            &format!("{field}.allowedCidrs"),
            Vec::new(),
        )?;
        let allowed_surfaces = key_allowed_surfaces_import_from(
            entry.get("allowedSurfaces"),
            &format!("{field}.allowedSurfaces"),
            Vec::new(),
        )?;
        let expires_at =
            key_expires_at_import_from(entry.get("expiresAt"), &format!("{field}.expiresAt"))?;
        let daily_request_limit = key_quota_limit_from(
            entry.get("dailyRequestLimit"),
            &format!("{field}.dailyRequestLimit"),
            MAX_KEY_DAILY_REQUEST_LIMIT,
            true,
        )?
        .unwrap_or(0);
        let daily_token_limit = key_quota_limit_from(
            entry.get("dailyTokenLimit"),
            &format!("{field}.dailyTokenLimit"),
            MAX_KEY_TOKEN_LIMIT,
            true,
        )?
        .unwrap_or(0);
        let monthly_token_limit = key_quota_limit_from(
            entry.get("monthlyTokenLimit"),
            &format!("{field}.monthlyTokenLimit"),
            MAX_KEY_TOKEN_LIMIT,
            true,
        )?
        .unwrap_or(0);
        out.push(ApiKeyRow {
            id,
            name,
            key_hash,
            key_prefix,
            key_suffix,
            enabled,
            request_count,
            last_used_at,
            created_at,
            revoked_at,
            rate_limit_rpm,
            allowed_models,
            expires_at,
            daily_request_limit,
            daily_token_limit,
            monthly_token_limit,
            allowed_cidrs,
            allowed_surfaces,
        });
    }
    Ok(out)
}

fn parse_settings(
    state: &AdminState,
    value: Option<&Value>,
    current_hash: &str,
) -> AdminResult<BTreeMap<String, String>> {
    let Some(obj) = value.and_then(|v| v.as_object()) else {
        return fail(400, "invalid_request", "data.settings must be an object");
    };
    let defaults = okr_core::settings::default_settings();
    let mut settings: BTreeMap<String, String> = BTreeMap::new();
    for (key, raw) in obj {
        if !defaults.contains_key(key) && !settings_known_internal(key) {
            return fail(
                400,
                "invalid_request",
                format!("data.settings.{key} is not a known setting"),
            );
        }
        let Some(raw_str) = raw.as_str() else {
            return fail(
                400,
                "invalid_request",
                format!("data.settings.{key} must be a string"),
            );
        };
        if raw_str.chars().count() > 500 {
            return fail(
                400,
                "invalid_request",
                format!("data.settings.{key} is too long"),
            );
        }
        if key == "dashboard_password_hash" {
            if !raw_str.is_empty() && !is_valid_scrypt_hash(raw_str) {
                return fail(
                    400,
                    "invalid_request",
                    "data.settings.dashboard_password_hash is not a valid scrypt hash",
                );
            }
            settings.insert(key.clone(), raw_str.to_string());
            continue;
        }
        if settings_known_internal(key) {
            settings.insert(key.clone(), raw_str.to_string());
            continue;
        }
        let validated = validate_setting(state, key, Some(&Value::String(raw_str.to_string())))?;
        settings.insert(
            key.clone(),
            validated.unwrap_or_else(|| raw_str.to_string()),
        );
    }
    let hash = settings
        .get("dashboard_password_hash")
        .cloned()
        .unwrap_or_default();
    if hash.is_empty() {
        settings.insert(
            "dashboard_password_hash".to_string(),
            current_hash.to_string(),
        );
    }
    Ok(settings)
}

pub fn parse_snapshot(state: &AdminState, raw: &Value) -> AdminResult<SnapshotData> {
    let Some(obj) = raw.as_object() else {
        return fail(400, "invalid_request", "data must be an object");
    };
    if obj.get("kind").and_then(|v| v.as_str()) != Some(SNAPSHOT_KIND) {
        return fail(
            400,
            "invalid_request",
            format!("data.kind must be \"{SNAPSHOT_KIND}\""),
        );
    }
    if !number_is(obj.get("version"), SNAPSHOT_VERSION) {
        return fail(
            400,
            "invalid_request",
            format!("data.version must be {SNAPSHOT_VERSION}"),
        );
    }
    let current_hash = state
        .repo
        .get_setting("dashboard_password_hash")
        .or500()?
        .unwrap_or_default();
    let providers = parse_providers(obj.get("providers"), state)?;
    let provider_ids: HashSet<String> = providers.iter().map(|p| p.id.clone()).collect();
    Ok(SnapshotData {
        settings: parse_settings(state, obj.get("settings"), &current_hash)?,
        models: parse_models(obj.get("models"), &provider_ids)?,
        api_keys: parse_api_keys(obj.get("apiKeys"))?,
        providers,
    })
}

pub fn build_snapshot(state: &AdminState) -> AdminResult<Value> {
    let stored = state.repo.all_settings().or500()?;
    let known = known_setting_keys();
    let mut settings = Map::new();
    for (key, value) in stored {
        if known.contains(&key) {
            settings.insert(key, Value::String(value));
        }
    }
    let providers = state.repo.list_providers().or500()?;
    let models = state.repo.list_models().or500()?;
    let api_keys = state.repo.list_api_keys().or500()?;
    Ok(json!({
        "kind": SNAPSHOT_KIND,
        "version": SNAPSHOT_VERSION,
        "exportedAt": now_ms(),
        "app": { "name": "OpenCode Router", "version": ADMIN_VERSION },
        "settings": settings,
        "providers": providers,
        "models": models,
        "apiKeys": api_keys,
    }))
}

fn stamp() -> String {
    chrono::Utc::now()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .replace([':', '.'], "-")
}

/* ---------------------------------------------------------------- routes */

pub async fn export(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> AdminResult<Response> {
    let body = read_json_body(body, ADMIN_CREDENTIAL_BODY_LIMIT).await?;
    let password = confirm_password(&state, &info, &body, "settings.export").await?;
    let snapshot = build_snapshot(&state)?;
    let provider_count = snapshot["providers"]
        .as_array()
        .map(|a| a.len())
        .unwrap_or(0);
    let model_count = snapshot["models"].as_array().map(|a| a.len()).unwrap_or(0);
    let key_count = snapshot["apiKeys"].as_array().map(|a| a.len()).unwrap_or(0);
    if provider_count > MAX_SNAPSHOT_PROVIDERS
        || model_count > MAX_SNAPSHOT_MODELS
        || key_count > MAX_SNAPSHOT_KEYS
    {
        return fail(
            413,
            "payload_too_large",
            "The configuration exceeds the import limits (500 providers, 20000 models, 1000 keys); export was not created",
        );
    }
    // Snapshots carry provider keys and the dashboard password hash: encrypt unless the
    // caller explicitly opts out with encrypt:false (backward-compatible plaintext export).
    let encrypt = body.get("encrypt") != Some(&Value::Bool(false));
    let output = if encrypt {
        encrypt_snapshot_json(&snapshot, &password)?
    } else {
        snapshot
    };
    let serialized = serde_json::to_string_pretty(&output)
        .map_err(|_| HttpError::new(500, "internal_error", "Internal server error"))?;
    if serialized.len() > ADMIN_IMPORT_BODY_LIMIT - 1024 {
        return fail(
            413,
            "payload_too_large",
            "The configuration snapshot exceeds the 16 MiB import-body limit; export was not created",
        );
    }
    audit(
        &state,
        "settings.export",
        None,
        Some(&format!(
            "providers={provider_count} models={model_count} keys={key_count}"
        )),
        Some(&info),
        None,
    );
    let disposition = format!(
        "attachment; filename=\"opencode-router-settings-{}.json\"",
        stamp()
    );
    let mut response = Response::new(Body::from(serialized));
    *response.status_mut() = StatusCode::OK;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        HeaderValue::from_str(&disposition)
            .unwrap_or_else(|_| HeaderValue::from_static("attachment")),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

pub async fn import(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    headers: HeaderMap,
    body: Body,
) -> AdminResult<Response> {
    let _ = &headers;
    let body = read_json_body(body, ADMIN_IMPORT_BODY_LIMIT).await?;
    let raw_data = body.get("data").cloned().unwrap_or(Value::Null);
    let encrypted_input = matches!(
        &raw_data,
        Value::Object(obj) if obj.get("kind").and_then(|v| v.as_str()) == Some(ENCRYPTED_KIND)
    );
    let password = match confirm_password(&state, &info, &body, "settings.import").await {
        Ok(password) => password,
        // An encrypted envelope is opaque: a wrong password is reported as a failed
        // decrypt (400), while a plain snapshot keeps 401 invalid_password for the
        // dashboard-password check. Throttling/audit already ran inside confirm_password.
        Err(error)
            if encrypted_input && error.status == 401 && error.code == "invalid_password" =>
        {
            return fail(
                400,
                "invalid_request",
                "Encrypted backup could not be decrypted with this password",
            );
        }
        Err(error) => return Err(error),
    };
    let imported_data = match &raw_data {
        Value::Object(obj) if obj.get("kind").and_then(|v| v.as_str()) == Some(ENCRYPTED_KIND) => {
            decrypt_snapshot_envelope(&raw_data, &password)?
        }
        other => other.clone(),
    };
    let snapshot = parse_snapshot(&state, &imported_data)?;
    if let Some(url) = snapshot
        .settings
        .get("alert_webhook_url")
        .filter(|url| !url.is_empty())
    {
        assert_public_provider_url_resolved(url, false)
            .await
            .map_err(|_| {
                HttpError::new(
                    400,
                    "invalid_request",
                    "data.settings.alert_webhook_url must be a public http(s) URL without credentials",
                )
            })?;
    }
    for provider in &snapshot.providers {
        assert_public_provider_url_resolved(
            &provider.base_url,
            state.config.provider_allow_private_hosts,
        )
        .await?;
    }
    bump_config_generation();
    let current_session = info.session.as_ref().map(|s| s.id.clone());
    let (counts, sessions_revoked) = state
        .repo
        .transaction(|repo| {
            let restored = repo.restore_snapshot(&snapshot)?;
            let revoked = repo.delete_other_sessions(current_session.as_deref())?;
            Ok((restored, revoked))
        })
        .or500()?;
    // Drop every process-level view of the replaced tables in the same request.
    crate::stats::clear_stats_cache(&state);
    crate::stats::clear_heartbeat_memo(&state);
    reset_transfer_attempts(&state);
    state.reset_gateway_state_after_import();
    *state
        .metrics_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    audit(
        &state,
        "settings.import",
        None,
        Some(&format!(
            "providers={} models={} keys={} settings={} sessionsRevoked={sessions_revoked}",
            counts.providers, counts.models, counts.api_keys, counts.settings
        )),
        Some(&info),
        None,
    );
    Ok(json_response(json!({
        "ok": true,
        "imported": counts,
        "sessionsRevoked": sessions_revoked,
    })))
}
