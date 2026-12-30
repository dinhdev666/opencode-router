//! Gateway API-key extraction and authentication.

use crate::state::GatewayState;
use http::HeaderMap;
use okr_core::errors::ApiError;
use okr_core::types::{now_ms, ApiKeyRow};
use std::collections::HashMap;

const NO_API_KEY_MESSAGE: &str =
    "No gateway API key configured. Create one in the dashboard (API Keys tab).";
const API_KEY_TOUCH_INTERVAL_MS: i64 = 30_000;
const API_KEY_TOUCH_CACHE_MAX: usize = 4_096;

#[derive(Debug, Clone)]
pub enum AuthFailure {
    /// An authored authentication verdict; logged as a gateway rejection.
    Verdict(ApiError),
    /// An unexpected runtime/database failure; logged server-side and masked as 500.
    Internal(String),
}

/// Reads the gateway key from `Authorization: Bearer <key>` or `x-api-key`.
pub fn extract_api_key(headers: &HeaderMap) -> Option<String> {
    for value in headers.get_all("authorization").iter() {
        let Ok(text) = value.to_str() else { continue };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let lower = trimmed.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("bearer") {
            // JS /^bearer\s+(.+)$/i: at least one whitespace after "bearer", then token.
            let after = &trimmed[trimmed.len() - rest.len()..];
            let token = after.trim_start();
            if token.len() < after.len() {
                let token = token.trim();
                if !token.is_empty() {
                    return Some(token.to_string());
                }
            }
        }
    }
    for value in headers.get_all("x-api-key").iter() {
        if let Ok(text) = value.to_str() {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn touch_api_key_throttled(state: &GatewayState, key_id: &str) {
    let now = now_ms();
    let previous = state
        .touch_cache
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(key_id)
        .copied();
    if let Some(previous) = previous {
        if now - previous < API_KEY_TOUCH_INTERVAL_MS {
            return;
        }
    }
    if state.repo.touch_api_key(key_id).is_ok() {
        let mut cache = state.touch_cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(key_id.to_string(), now);
        if cache.len() > API_KEY_TOUCH_CACHE_MAX {
            cache.retain(|_, at| now - *at < API_KEY_TOUCH_INTERVAL_MS);
        }
    }
}

fn no_active_key(state: &GatewayState, now: i64) -> Result<bool, AuthFailure> {
    state
        .repo
        .has_active_api_key(now)
        .map_err(AuthFailure::Internal)
}

/// Mandatory gateway authentication. Mirrors `authenticate()` in the TypeScript oracle.
pub fn authenticate(state: &GatewayState, headers: &HeaderMap) -> Result<ApiKeyRow, AuthFailure> {
    let provided = extract_api_key(headers);
    let Some(provided) = provided else {
        if !no_active_key(state, now_ms())? {
            return Err(AuthFailure::Verdict(ApiError::authentication(
                NO_API_KEY_MESSAGE,
                Some("no_api_key_configured".to_string()),
            )));
        }
        return Err(AuthFailure::Verdict(ApiError::authentication(
            "Missing API key. Send \"Authorization: Bearer <key>\" or \"x-api-key: <key>\".",
            Some("missing_api_key".to_string()),
        )));
    };
    let key = state
        .repo
        .find_api_key_by_plaintext(&provided)
        .map_err(AuthFailure::Internal)?;
    let Some(key) = key else {
        if !no_active_key(state, now_ms())? {
            return Err(AuthFailure::Verdict(ApiError::authentication(
                NO_API_KEY_MESSAGE,
                Some("no_api_key_configured".to_string()),
            )));
        }
        return Err(AuthFailure::Verdict(ApiError::authentication(
            "Invalid, disabled or revoked API key.",
            Some("invalid_api_key".to_string()),
        )));
    };
    if !key.enabled || key.revoked_at.is_some() {
        return Err(AuthFailure::Verdict(ApiError::authentication(
            "Invalid, disabled or revoked API key.",
            Some("invalid_api_key".to_string()),
        )));
    }
    if let Some(expires_at) = key.expires_at {
        if expires_at <= now_ms() {
            return Err(AuthFailure::Verdict(ApiError::authentication(
                "This API key has expired.",
                Some("key_expired".to_string()),
            )));
        }
    }
    touch_api_key_throttled(state, &key.id);
    Ok(key)
}

/// Test/settings-restore seam for the touch throttle.
pub fn reset_api_key_touch_throttle(state: &GatewayState) {
    if let Ok(mut cache) = state.touch_cache.lock() {
        cache.clear();
    }
}

/// Exposed for tests that need to clear the shared cache.
pub fn clear_touch_cache(cache: &mut HashMap<String, i64>) {
    cache.clear();
}
