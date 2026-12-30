//! Shared helpers for the admin API: error shape, body/query coercion, masking,
//! validation, SSRF guard, audit and small view builders. Ported from src/admin/util.ts.

use axum::body::Body;
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use okr_core::models::{
    parse_model_capabilities_strict, parse_model_reasoning_strict, MAX_MODEL_ID_CHARS,
};
use okr_core::settings::SHIPPED_DEFAULT_DASHBOARD_PASSWORD;
use okr_core::types::*;
use okr_db::{LogQuery, Repo};
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashSet};
use std::net::IpAddr;
use url::Url;

use crate::AdminState;

pub const ADMIN_VERSION: &str = env!("CARGO_PKG_VERSION");

/* ---------------------------------------------------------------- errors */

#[derive(Debug, Clone)]
pub struct HttpError {
    pub status: u16,
    pub code: String,
    pub message: String,
    pub retry_after: Option<i64>,
}

impl HttpError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: message.into(),
            retry_after: None,
        }
    }
    pub fn with_retry_after(mut self, seconds: i64) -> Self {
        self.retry_after = Some(seconds);
        self
    }
}

impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for HttpError {}

impl IntoResponse for HttpError {
    fn into_response(self) -> Response {
        let mut err = Map::new();
        err.insert("message".into(), json!(self.message));
        err.insert("code".into(), json!(self.code));
        if let Some(retry_after) = self.retry_after {
            err.insert("retryAfter".into(), json!(retry_after));
        }
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut response = (status, Json(json!({ "error": Value::Object(err) }))).into_response();
        if let Some(retry_after) = self.retry_after {
            if let Ok(value) = header::HeaderValue::from_str(&retry_after.to_string()) {
                response.headers_mut().insert(header::RETRY_AFTER, value);
            }
        }
        response
    }
}

pub type AdminResult<T> = Result<T, HttpError>;

pub fn fail<T>(status: u16, code: &str, message: impl Into<String>) -> AdminResult<T> {
    Err(HttpError::new(status, code, message))
}

pub fn internal_error() -> HttpError {
    HttpError::new(500, "internal_error", "Internal server error")
}

/** Maps a database failure to the masked 500 envelope, logging the driver detail server-side. */
pub trait DbExt<T> {
    fn or500(self) -> AdminResult<T>;
}

impl<T> DbExt<T> for Result<T, okr_db::DbError> {
    fn or500(self) -> AdminResult<T> {
        self.map_err(|error| {
            tracing::error!(error = %error, "admin database operation failed");
            internal_error()
        })
    }
}

pub fn json_response(value: Value) -> Response {
    (StatusCode::OK, Json(value)).into_response()
}

/* ---------------------------------------------------------------- query parsing */

pub fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(hi), Some(lo)) = (hi, lo) {
                    out.push((hi * 16 + lo) as u8);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            byte => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

pub fn parse_query(raw: Option<&str>) -> Vec<(String, String)> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    raw.split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(pair), String::new()),
        })
        .collect()
}

/** Value of a query parameter seen exactly once. Repeated params are treated as absent,
 * matching the TS asString(array) === null behaviour for unguarded fields. */
pub fn query_one<'a>(pairs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    let mut found: Option<&str> = None;
    for (k, v) in pairs {
        if k == key {
            if found.is_some() {
                return None;
            }
            found = Some(v.as_str());
        }
    }
    found
}

pub fn reject_repeated_query(pairs: &[(String, String)], fields: &[&str]) -> AdminResult<()> {
    for field in fields {
        if pairs.iter().filter(|(k, _)| k == field).count() > 1 {
            return fail(
                400,
                "invalid_request",
                format!("Query parameter \"{field}\" must be given at most once"),
            );
        }
    }
    Ok(())
}

pub fn query_int(value: &str, field: &str, min: i64, max: i64) -> AdminResult<i64> {
    let Some(parsed) = as_strict_int_str(value) else {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be an integer"),
        );
    };
    if parsed < min || parsed > max {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be between {min} and {max}"),
        );
    }
    Ok(parsed)
}

/* ---------------------------------------------------------------- value coercers */

pub fn as_string(value: Option<&Value>) -> Option<String> {
    let s = value?.as_str()?;
    let trimmed = s.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn as_bool(value: Option<&Value>) -> Option<bool> {
    match value? {
        Value::Bool(b) => Some(*b),
        Value::Number(n) => {
            let f = n.as_f64()?;
            if f == 1.0 {
                Some(true)
            } else if f == 0.0 {
                Some(false)
            } else {
                None
            }
        }
        Value::String(s) => {
            let normalized = s.trim().to_ascii_lowercase();
            match normalized.as_str() {
                "true" | "1" | "yes" | "on" => Some(true),
                "false" | "0" | "no" | "off" => Some(false),
                _ => None,
            }
        }
        _ => None,
    }
}

const MAX_SAFE_INT: i64 = 9_007_199_254_740_991;

fn as_strict_int_str(text: &str) -> Option<i64> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let bytes = text.as_bytes();
    let start = if bytes[0] == b'+' || bytes[0] == b'-' {
        1
    } else {
        0
    };
    if start == bytes.len() || !bytes[start..].iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed = text.parse::<i64>().ok()?;
    if (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&parsed) {
        Some(parsed)
    } else {
        None
    }
}

pub fn as_strict_int(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if (-MAX_SAFE_INT..=MAX_SAFE_INT).contains(&i) {
                    return Some(i);
                }
            }
            let f = n.as_f64()?;
            if f.fract() == 0.0 && f >= -(MAX_SAFE_INT as f64) && f <= MAX_SAFE_INT as f64 {
                Some(f as i64)
            } else {
                None
            }
        }
        Value::String(s) => as_strict_int_str(s),
        _ => None,
    }
}

pub fn optional_strict_int(value: Option<&Value>, field: &str) -> AdminResult<Option<i64>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match as_strict_int(Some(v)) {
            Some(parsed) if parsed >= 0 => Ok(Some(parsed)),
            _ => fail(
                400,
                "invalid_request",
                format!("{field} must be a non-negative integer or null"),
            ),
        },
    }
}

pub fn strict_int(value: Option<&Value>, field: &str, fallback: i64) -> AdminResult<i64> {
    match value {
        None => Ok(fallback),
        Some(v) => match as_strict_int(Some(v)) {
            Some(parsed) if parsed >= 0 => Ok(parsed),
            _ => fail(
                400,
                "invalid_request",
                format!("{field} must be a non-negative integer"),
            ),
        },
    }
}

pub fn optional_int(value: Option<&Value>, field: &str) -> AdminResult<Option<i64>> {
    optional_strict_int(value, field)
}

pub fn assert_no_control_chars(value: &str, field: &str) -> AdminResult<()> {
    if value
        .chars()
        .any(|c| (c as u32) <= 0x1f || (c as u32) == 0x7f)
    {
        return fail(
            400,
            "invalid_request",
            format!("{field} must not contain control characters"),
        );
    }
    Ok(())
}

pub fn assert_max_chars(value: &str, field: &str, max: usize) -> AdminResult<()> {
    if value.chars().count() > max {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be at most {max} characters"),
        );
    }
    Ok(())
}

pub fn assert_password_length(password: &str, field: &str) -> AdminResult<()> {
    if password.chars().count() > 200 {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be at most 200 characters"),
        );
    }
    Ok(())
}

/* ---------------------------------------------------------------- settings validation */

pub const MAX_SETTINGS_PATCH_KEYS: usize = 128;
pub const MAX_IGNORED_SETTING_KEYS: usize = 32;
pub const MAX_IGNORED_SETTING_KEY_CHARS: usize = 1024;

const BOOL_SETTINGS: &[&str] = &[
    "auto_sync_models",
    "model_allow_unknown",
    "response_cache_enabled",
    "auto_backup_enabled",
    "alert_event_quota",
    "alert_event_rate_limit",
];

struct IntSetting {
    min: i64,
    max: i64,
    zero_or_min: Option<i64>,
}

fn int_setting(key: &str) -> Option<IntSetting> {
    let (min, max, zero_or_min) = match key {
        "max_retries" => (1, 10, None),
        "provider_cooldown_ms" => (0, 3_600_000, None),
        "request_timeout_ms" => (1_000, 3_600_000, None),
        "request_total_timeout_ms" => (0, 86_400_000, None),
        "model_sync_interval_ms" => (30_000, 86_400_000, None),
        "log_retention_days" => (1, 3_650, None),
        "log_max_rows" => (0, 100_000_000, None),
        "rollup_retention_days" => (1, 3_650, None),
        "audit_retention_days" => (1, 3_650, None),
        "stream_idle_timeout_ms" => (1_000, 3_600_000, None),
        "upstream_response_max_bytes" => (0, 1_073_741_824, Some(1_024)),
        "response_cache_ttl_ms" => (1_000, 86_400_000, None),
        "response_cache_max_entries" => (1, 10_000, None),
        "backup_interval_ms" => (60_000, 2_592_000_000, None),
        "backup_keep" => (1, 100, None),
        "alert_error_rate_threshold_percent" => (0, 100, None),
        _ => return None,
    };
    Some(IntSetting {
        min,
        max,
        zero_or_min,
    })
}

const ROTATION_STRATEGIES: &[&str] = &["round-robin", "priority", "random", "health"];

/** Validate one setting value; returns the canonical string, or None for an unknown key. */
pub fn validate_setting(
    _state: &AdminState,
    key: &str,
    value: Option<&Value>,
) -> AdminResult<Option<String>> {
    if BOOL_SETTINGS.contains(&key) {
        let Some(parsed) = as_bool(value) else {
            return fail(
                400,
                "invalid_request",
                format!("{key} must be true or false"),
            );
        };
        return Ok(Some(if parsed { "true" } else { "false" }.to_string()));
    }
    if let Some(range) = int_setting(key) {
        let Some(parsed) = as_strict_int(value) else {
            return fail(400, "invalid_request", format!("{key} must be an integer"));
        };
        if let Some(zero_or_min) = range.zero_or_min {
            if parsed != 0 && parsed < zero_or_min {
                return fail(
                    400,
                    "invalid_request",
                    format!(
                        "{key} must be 0 (unlimited) or between {zero_or_min} and {}",
                        range.max
                    ),
                );
            }
        }
        if parsed < range.min || parsed > range.max {
            return fail(
                400,
                "invalid_request",
                format!("{key} must be between {} and {}", range.min, range.max),
            );
        }
        return Ok(Some(parsed.to_string()));
    }
    if key == "rotation_strategy" {
        match as_string(value) {
            Some(p) if ROTATION_STRATEGIES.contains(&p.as_str()) => return Ok(Some(p)),
            _ => {
                return fail(
                    400,
                    "invalid_request",
                    format!(
                        "rotation_strategy must be one of {}",
                        ROTATION_STRATEGIES.join(", ")
                    ),
                )
            }
        }
    }
    if key == "upstream_user_agent" {
        let Some(parsed) = as_string(value) else {
            return fail(
                400,
                "invalid_request",
                "upstream_user_agent must be a string of at most 200 characters",
            );
        };
        if parsed.chars().count() > 200 {
            return fail(
                400,
                "invalid_request",
                "upstream_user_agent must be a string of at most 200 characters",
            );
        }
        assert_no_control_chars(&parsed, "upstream_user_agent")?;
        if !parsed.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
            return fail(
                400,
                "invalid_request",
                "upstream_user_agent must contain printable ASCII characters only",
            );
        }
        return Ok(Some(parsed));
    }
    if key == "alert_webhook_url" {
        let Some(parsed) = as_string(value) else {
            return Ok(Some(String::new()));
        };
        let check = (|| -> Result<(), ()> {
            let url = Url::parse(&parsed).map_err(|_| ())?;
            if url.scheme() != "http" && url.scheme() != "https" {
                return Err(());
            }
            if !url.username().is_empty() || url.password().is_some() {
                return Err(());
            }
            Ok(())
        })();
        if check.is_err() || assert_public_provider_url(&parsed, false).is_err() {
            return fail(
                400,
                "invalid_request",
                "alert_webhook_url must be a public http(s) URL without credentials",
            );
        }
        return Ok(Some(parsed));
    }
    if key == "alert_webhook_secret" {
        let Some(parsed) = as_string(value) else {
            return Ok(Some(String::new()));
        };
        if parsed.chars().count() > 200 {
            return fail(
                400,
                "invalid_request",
                "alert_webhook_secret must be at most 200 characters",
            );
        }
        assert_no_control_chars(&parsed, "alert_webhook_secret")?;
        return Ok(Some(parsed));
    }
    if key == "alert_min_severity" {
        match as_string(value) {
            Some(p) if ["info", "warn", "error"].contains(&p.as_str()) => return Ok(Some(p)),
            _ => {
                return fail(
                    400,
                    "invalid_request",
                    "alert_min_severity must be info, warn or error",
                )
            }
        }
    }
    Ok(None)
}

/* ---------------------------------------------------------------- shared field validators */

pub const MAX_PROVIDER_ID_CHARS: usize = 64;
const MAX_PROVIDER_NAME_CHARS: usize = 120;
const MAX_PROVIDER_PRIORITY: i64 = 10_000;
pub const MAX_PROVIDER_BASE_URL_CHARS: usize = 2_000;
const MAX_MODEL_NAME_CHARS: usize = 200;
const MAX_KEY_NAME_CHARS: usize = 120;

fn require_string(value: Option<&Value>, field: &str) -> AdminResult<String> {
    match as_string(value) {
        Some(v) => Ok(v),
        None => fail(400, "invalid_request", format!("{field} is required")),
    }
}

pub fn provider_id_from(value: Option<&Value>, field: &str) -> AdminResult<String> {
    let id = require_string(value, field)?;
    assert_no_control_chars(&id, field)?;
    assert_max_chars(&id, field, MAX_PROVIDER_ID_CHARS)?;
    Ok(id)
}

pub fn provider_name_from(value: Option<&Value>, field: &str) -> AdminResult<String> {
    let name = require_string(value, field)?;
    assert_no_control_chars(&name, field)?;
    assert_max_chars(&name, field, MAX_PROVIDER_NAME_CHARS)?;
    Ok(name)
}

pub fn priority_from(value: Option<&Value>, field: &str) -> AdminResult<i64> {
    let Some(parsed) = as_strict_int(value) else {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be an integer"),
        );
    };
    if !(0..=MAX_PROVIDER_PRIORITY).contains(&parsed) {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be between 0 and {MAX_PROVIDER_PRIORITY}"),
        );
    }
    Ok(parsed)
}

const RESERVED_PROVIDER_HEADERS: &[&str] = &[
    "authorization",
    "x-api-key",
    "host",
    "content-length",
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "cookie",
];

fn valid_header_name(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'\x60'
                        | b'|'
                        | b'~'
                        | b'-'
                )
        })
}

pub fn provider_headers_from(
    value: Option<&Value>,
) -> AdminResult<Option<BTreeMap<String, String>>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(obj) = value.as_object() else {
        return fail(
            400,
            "invalid_request",
            "headers must be an object of header names to values",
        );
    };
    if obj.len() > 32 {
        return fail(
            400,
            "invalid_request",
            "headers must contain at most 32 entries",
        );
    }
    let mut out = BTreeMap::new();
    for (name, raw) in obj {
        let lower = name.to_ascii_lowercase();
        let preview: String = name.chars().take(40).collect();
        if !valid_header_name(name) || RESERVED_PROVIDER_HEADERS.contains(&lower.as_str()) {
            return fail(
                400,
                "invalid_request",
                format!("headers contains an invalid or reserved name at \"{preview}\""),
            );
        }
        let valid_value = match raw.as_str() {
            Some(s) => s.chars().count() <= 200 && s.bytes().all(|b| (0x20..=0x7e).contains(&b)),
            None => false,
        };
        if !valid_value {
            return fail(
                400,
                "invalid_request",
                format!("headers[\"{preview}\"] must be printable ASCII text"),
            );
        }
        out.insert(lower, raw.as_str().unwrap_or_default().to_string());
    }
    Ok(Some(out))
}

pub fn model_aliases_from(value: Option<&Value>) -> AdminResult<Option<BTreeMap<String, String>>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        return Ok(None);
    }
    let Some(obj) = value.as_object() else {
        return fail(
            400,
            "invalid_request",
            "modelAliases must be an object of model ids to provider model ids",
        );
    };
    if obj.len() > 200 {
        return fail(
            400,
            "invalid_request",
            "modelAliases must contain at most 200 entries",
        );
    }
    let mut out = BTreeMap::new();
    for (from, to) in obj {
        let preview: String = from.chars().take(40).collect();
        match to.as_str() {
            Some(s) if !s.trim().is_empty() && s.chars().count() <= MAX_MODEL_ID_CHARS => {
                out.insert(from.clone(), s.trim().to_string());
            }
            _ => {
                return fail(
                    400,
                    "invalid_request",
                    format!("modelAliases[\"{preview}\"] must be a model id"),
                )
            }
        }
    }
    Ok(Some(out))
}

pub fn provider_concurrency_from(value: Option<&Value>) -> AdminResult<Option<i64>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match as_strict_int(Some(v)) {
            Some(parsed) if (0..=1_000).contains(&parsed) => Ok(Some(parsed)),
            _ => fail(
                400,
                "invalid_request",
                "maxConcurrency must be an integer between 0 and 1000",
            ),
        },
    }
}

pub fn provider_weight_from(value: Option<&Value>) -> AdminResult<Option<i64>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match as_strict_int(Some(v)) {
            Some(parsed) if (1..=100).contains(&parsed) => Ok(Some(parsed)),
            _ => fail(
                400,
                "invalid_request",
                "weight must be an integer between 1 and 100",
            ),
        },
    }
}

pub fn model_id_from(value: Option<&Value>, field: &str) -> AdminResult<String> {
    let id = require_string(value, field)?;
    assert_no_control_chars(&id, field)?;
    assert_max_chars(&id, field, MAX_MODEL_ID_CHARS)?;
    Ok(id)
}

pub fn model_name_from(value: Option<&Value>, field: &str) -> AdminResult<String> {
    let name = require_string(value, field)?;
    assert_no_control_chars(&name, field)?;
    assert_max_chars(&name, field, MAX_MODEL_NAME_CHARS)?;
    Ok(name)
}

pub fn key_name_from(value: Option<&Value>, field: &str) -> AdminResult<String> {
    let name = require_string(value, field)?;
    assert_no_control_chars(&name, field)?;
    assert_max_chars(&name, field, MAX_KEY_NAME_CHARS)?;
    Ok(name)
}

/* ---------------------------------------------------------------- key limits */

const MAX_KEY_RATE_LIMIT_RPM: i64 = 100_000;
const MAX_KEY_ALLOWED_MODELS: usize = 200;
const MAX_KEY_ALLOWED_MODEL_CHARS: usize = 200;
pub const MAX_KEY_DAILY_REQUEST_LIMIT: i64 = 10_000_000;
pub const MAX_KEY_TOKEN_LIMIT: i64 = 1_000_000_000;

fn parse_key_rate_limit(
    value: Option<&Value>,
    field: &str,
    allow_null: bool,
) -> AdminResult<Option<i64>> {
    match value {
        None => return Ok(None),
        Some(Value::Null) if allow_null => return Ok(None),
        _ => {}
    }
    let Some(parsed) = as_strict_int(value) else {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be an integer"),
        );
    };
    if !(0..=MAX_KEY_RATE_LIMIT_RPM).contains(&parsed) {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be between 0 and {MAX_KEY_RATE_LIMIT_RPM}"),
        );
    }
    Ok(Some(parsed))
}

pub fn key_rate_limit_from(value: Option<&Value>, field: &str) -> AdminResult<Option<i64>> {
    parse_key_rate_limit(value, field, false)
}

pub fn key_rate_limit_create_from(value: Option<&Value>, field: &str) -> AdminResult<i64> {
    Ok(parse_key_rate_limit(value, field, false)?.unwrap_or(0))
}

pub fn key_rate_limit_import_from(
    value: Option<&Value>,
    field: &str,
    fallback: i64,
) -> AdminResult<i64> {
    Ok(parse_key_rate_limit(value, field, true)?.unwrap_or(fallback))
}

pub fn key_quota_limit_from(
    value: Option<&Value>,
    field: &str,
    max: i64,
    allow_null: bool,
) -> AdminResult<Option<i64>> {
    match value {
        None => return Ok(None),
        Some(Value::Null) if allow_null => return Ok(None),
        _ => {}
    }
    let Some(parsed) = as_strict_int(value) else {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be an integer"),
        );
    };
    if !(0..=max).contains(&parsed) {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be between 0 and {max}"),
        );
    }
    Ok(Some(parsed))
}

fn parse_key_allowed_models(
    value: Option<&Value>,
    field: &str,
    allow_null: bool,
) -> AdminResult<Option<Vec<String>>> {
    match value {
        None => return Ok(None),
        Some(Value::Null) if allow_null => return Ok(None),
        _ => {}
    }
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return fail(400, "invalid_request", format!("{field} must be an array"));
    };
    if arr.len() > MAX_KEY_ALLOWED_MODELS {
        return fail(
            400,
            "invalid_request",
            format!("{field} must contain at most {MAX_KEY_ALLOWED_MODELS} model ids"),
        );
    }
    let mut seen = HashSet::new();
    let mut models = Vec::new();
    for (index, entry) in arr.iter().enumerate() {
        let at = format!("{field}[{index}]");
        let Some(s) = entry.as_str() else {
            return fail(400, "invalid_request", format!("{at} must be a string"));
        };
        if s.trim().is_empty() {
            return fail(400, "invalid_request", format!("{at} must not be empty"));
        }
        assert_no_control_chars(s, &at)?;
        assert_max_chars(s, &at, MAX_KEY_ALLOWED_MODEL_CHARS)?;
        if seen.insert(s.to_string()) {
            models.push(s.to_string());
        }
    }
    Ok(Some(models))
}

pub fn key_allowed_models_from(
    value: Option<&Value>,
    field: &str,
) -> AdminResult<Option<Vec<String>>> {
    parse_key_allowed_models(value, field, false)
}

pub fn key_allowed_models_create_from(
    value: Option<&Value>,
    field: &str,
) -> AdminResult<Vec<String>> {
    Ok(parse_key_allowed_models(value, field, false)?.unwrap_or_default())
}

pub fn key_allowed_models_import_from(
    value: Option<&Value>,
    field: &str,
    fallback: Vec<String>,
) -> AdminResult<Vec<String>> {
    Ok(parse_key_allowed_models(value, field, true)?.unwrap_or(fallback))
}

const MAX_KEY_ALLOWED_CIDRS: usize = 64;
const MAX_KEY_ALLOWED_CIDR_CHARS: usize = 64;
const MAX_KEY_ALLOWED_SURFACES: usize = 8;
pub const KEY_SURFACES: &[&str] = &["chat", "responses", "messages", "embeddings", "models"];

fn parse_key_allowed_cidrs(
    value: Option<&Value>,
    field: &str,
    allow_null: bool,
) -> AdminResult<Option<Vec<String>>> {
    match value {
        None => return Ok(None),
        Some(Value::Null) if allow_null => return Ok(None),
        _ => {}
    }
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return fail(400, "invalid_request", format!("{field} must be an array"));
    };
    if arr.len() > MAX_KEY_ALLOWED_CIDRS {
        return fail(
            400,
            "invalid_request",
            format!("{field} must contain at most {MAX_KEY_ALLOWED_CIDRS} CIDRs"),
        );
    }
    let mut seen = HashSet::new();
    let mut cidrs = Vec::new();
    for (index, entry) in arr.iter().enumerate() {
        let at = format!("{field}[{index}]");
        let Some(s) = entry.as_str() else {
            return fail(400, "invalid_request", format!("{at} must be a string"));
        };
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return fail(400, "invalid_request", format!("{at} must not be empty"));
        }
        assert_no_control_chars(trimmed, &at)?;
        assert_max_chars(trimmed, &at, MAX_KEY_ALLOWED_CIDR_CHARS)?;
        let network = match trimmed.parse::<ipnet::IpNet>() {
            Ok(net) => net.trunc(),
            Err(_) => match trimmed.parse::<IpAddr>() {
                Ok(addr) => ipnet::IpNet::from(addr),
                Err(_) => {
                    return fail(
                        400,
                        "invalid_request",
                        format!("{at} must be an IP address or CIDR"),
                    )
                }
            },
        };
        let canonical = network.to_string();
        if seen.insert(canonical.clone()) {
            cidrs.push(canonical);
        }
    }
    Ok(Some(cidrs))
}

pub fn key_allowed_cidrs_from(
    value: Option<&Value>,
    field: &str,
) -> AdminResult<Option<Vec<String>>> {
    parse_key_allowed_cidrs(value, field, false)
}

pub fn key_allowed_cidrs_create_from(
    value: Option<&Value>,
    field: &str,
) -> AdminResult<Vec<String>> {
    Ok(parse_key_allowed_cidrs(value, field, false)?.unwrap_or_default())
}

pub fn key_allowed_cidrs_import_from(
    value: Option<&Value>,
    field: &str,
    fallback: Vec<String>,
) -> AdminResult<Vec<String>> {
    Ok(parse_key_allowed_cidrs(value, field, true)?.unwrap_or(fallback))
}

fn parse_key_allowed_surfaces(
    value: Option<&Value>,
    field: &str,
    allow_null: bool,
) -> AdminResult<Option<Vec<String>>> {
    match value {
        None => return Ok(None),
        Some(Value::Null) if allow_null => return Ok(None),
        _ => {}
    }
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return fail(400, "invalid_request", format!("{field} must be an array"));
    };
    if arr.len() > MAX_KEY_ALLOWED_SURFACES {
        return fail(
            400,
            "invalid_request",
            format!("{field} must contain at most {MAX_KEY_ALLOWED_SURFACES} surfaces"),
        );
    }
    let mut seen = HashSet::new();
    let mut surfaces = Vec::new();
    for (index, entry) in arr.iter().enumerate() {
        let at = format!("{field}[{index}]");
        let Some(s) = entry.as_str() else {
            return fail(400, "invalid_request", format!("{at} must be a string"));
        };
        let trimmed = s.trim();
        if !KEY_SURFACES.contains(&trimmed) {
            return fail(
                400,
                "invalid_request",
                format!("{at} must be one of {}", KEY_SURFACES.join(", ")),
            );
        }
        if seen.insert(trimmed.to_string()) {
            surfaces.push(trimmed.to_string());
        }
    }
    Ok(Some(surfaces))
}

pub fn key_allowed_surfaces_from(
    value: Option<&Value>,
    field: &str,
) -> AdminResult<Option<Vec<String>>> {
    parse_key_allowed_surfaces(value, field, false)
}

pub fn key_allowed_surfaces_create_from(
    value: Option<&Value>,
    field: &str,
) -> AdminResult<Vec<String>> {
    Ok(parse_key_allowed_surfaces(value, field, false)?.unwrap_or_default())
}

pub fn key_allowed_surfaces_import_from(
    value: Option<&Value>,
    field: &str,
    fallback: Vec<String>,
) -> AdminResult<Vec<String>> {
    Ok(parse_key_allowed_surfaces(value, field, true)?.unwrap_or(fallback))
}

pub const MAX_TIMESTAMP_MS: i64 = 253_402_300_799_999;

fn parse_iso_ms(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(trimmed) {
        let ms = dt.timestamp_millis();
        return if (0..=MAX_TIMESTAMP_MS).contains(&ms) {
            Some(ms)
        } else {
            None
        };
    }
    if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(trimmed, "%Y-%m-%dT%H:%M:%S%.f") {
        let ms = naive.and_utc().timestamp_millis();
        return if (0..=MAX_TIMESTAMP_MS).contains(&ms) {
            Some(ms)
        } else {
            None
        };
    }
    if let Ok(date) = chrono::NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        let ms = date.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis();
        return if (0..=MAX_TIMESTAMP_MS).contains(&ms) {
            Some(ms)
        } else {
            None
        };
    }
    None
}

fn parse_key_timestamp(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => {
            let i = n.as_i64()?;
            let f = n.as_f64()?;
            if f != i as f64 || !(0..=MAX_TIMESTAMP_MS).contains(&i) || i > MAX_SAFE_INT {
                return None;
            }
            Some(i)
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            if trimmed.bytes().all(|b| b.is_ascii_digit()) {
                let parsed = trimmed.parse::<i64>().ok()?;
                if parsed > MAX_TIMESTAMP_MS || parsed > MAX_SAFE_INT {
                    return None;
                }
                return Some(parsed);
            }
            parse_iso_ms(trimmed)
        }
        _ => None,
    }
}

fn parse_key_expires_at(
    value: Option<&Value>,
    field: &str,
    allow_past: bool,
    allow_null: bool,
) -> AdminResult<Option<Option<i64>>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_null() {
        if allow_null {
            return Ok(Some(None));
        }
        return fail(
            400,
            "invalid_request",
            format!("{field} must be a unix/ISO timestamp"),
        );
    }
    let Some(parsed) = parse_key_timestamp(value) else {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be a unix/ISO timestamp or null"),
        );
    };
    if !allow_past && parsed <= now_ms() {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be in the future"),
        );
    }
    Ok(Some(Some(parsed)))
}

pub fn key_expires_at_from(value: Option<&Value>, field: &str) -> AdminResult<Option<Option<i64>>> {
    parse_key_expires_at(value, field, false, true)
}

pub fn key_expires_at_create_from(value: Option<&Value>, field: &str) -> AdminResult<Option<i64>> {
    Ok(parse_key_expires_at(value, field, false, true)?.flatten())
}

pub fn key_expires_at_import_from(value: Option<&Value>, field: &str) -> AdminResult<Option<i64>> {
    Ok(parse_key_expires_at(value, field, true, true)?.flatten())
}

/* ---------------------------------------------------------------- limits */

pub const ADMIN_CREDENTIAL_BODY_LIMIT: usize = 4096;
pub const ADMIN_MUTATION_BODY_LIMIT: usize = 64 * 1024;
pub const ADMIN_LOGOUT_BODY_LIMIT: usize = 1024;
pub const ADMIN_IMPORT_BODY_LIMIT: usize = 16 * 1024 * 1024;
pub const MAX_ADMIN_USER_AGENT_CHARS: usize = 120;

/* ---------------------------------------------------------------- timestamps / query */

pub fn as_timestamp_value(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(n) => {
            let f = n.as_f64()?;
            if !f.is_finite() || f < 0.0 || f > MAX_TIMESTAMP_MS as f64 {
                return None;
            }
            Some(f.trunc() as i64)
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return None;
            }
            if trimmed.bytes().all(|b| b.is_ascii_digit()) {
                let parsed = trimmed.parse::<i64>().ok()?;
                if parsed > MAX_TIMESTAMP_MS {
                    return None;
                }
                return Some(parsed);
            }
            parse_iso_ms(trimmed)
        }
        _ => None,
    }
}

pub fn query_timestamp(value: Option<&str>, field: &str) -> AdminResult<Option<i64>> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_empty() {
        return Ok(None);
    }
    match as_timestamp_value(Some(&Value::String(value.to_string()))) {
        Some(parsed) => Ok(Some(parsed)),
        None => fail(
            400,
            "invalid_request",
            format!("{field} must be a unix timestamp or an ISO date"),
        ),
    }
}

/* ---------------------------------------------------------------- SSRF guard */

pub fn is_blocked_address(host: &str) -> bool {
    okr_core::ssrf::is_blocked_host(host)
}

fn ssrf_fail(error: okr_core::ssrf::SsrfError) -> HttpError {
    HttpError::new(400, "invalid_request", error.message())
}

pub fn assert_public_provider_url(raw_url: &str, allow_private: bool) -> AdminResult<()> {
    okr_core::ssrf::assert_public_provider_url(raw_url, allow_private).map_err(ssrf_fail)
}

/** DNS-aware companion: resolves the host and rejects if any address is blocked. */
pub async fn assert_public_provider_url_resolved(
    raw_url: &str,
    allow_private: bool,
) -> AdminResult<()> {
    okr_core::ssrf::assert_public_provider_url(raw_url, allow_private).map_err(ssrf_fail)?;
    if allow_private {
        return Ok(());
    }
    let Ok(url) = Url::parse(raw_url) else {
        return Ok(());
    };
    let host = url
        .host_str()
        .unwrap_or_default()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if host.parse::<IpAddr>().is_ok() {
        return Ok(());
    }
    let Ok(addrs) = tokio::net::lookup_host((host.as_str(), 0)).await else {
        return Ok(());
    };
    okr_core::ssrf::check_resolved_addresses(addrs.map(|addr| addr.ip()).collect(), false)
        .map_err(ssrf_fail)
}

/* ---------------------------------------------------------------- API keys / URL */

pub const MAX_API_KEY_LENGTH: usize = 4096;

pub fn assert_api_key(value: &str, field: &str) -> AdminResult<()> {
    assert_no_control_chars(value, field)?;
    if !value.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
        return fail(
            400,
            "invalid_request",
            format!("{field} must contain printable ASCII characters only"),
        );
    }
    if value.chars().count() > MAX_API_KEY_LENGTH {
        return fail(
            400,
            "invalid_request",
            format!("{field} must be at most {MAX_API_KEY_LENGTH} characters"),
        );
    }
    Ok(())
}

pub fn http_base_url(value: Option<&Value>) -> AdminResult<String> {
    let url = require_string(value, "baseUrl")?;
    assert_no_control_chars(&url, "baseUrl")?;
    assert_max_chars(&url, "baseUrl", MAX_PROVIDER_BASE_URL_CHARS)?;
    let Ok(parsed) = Url::parse(&url) else {
        return fail(400, "invalid_request", "baseUrl must be a valid URL");
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return fail(
            400,
            "invalid_request",
            "baseUrl must start with http:// or https://",
        );
    }
    if parsed.host_str().unwrap_or_default().is_empty() {
        return fail(400, "invalid_request", "baseUrl must include a host");
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return fail(
            400,
            "invalid_request",
            "baseUrl must not contain credentials",
        );
    }
    if parsed.fragment().is_some() {
        return fail(
            400,
            "invalid_request",
            "baseUrl must not contain a fragment",
        );
    }
    let query_index = url.find('?');
    let (base, query) = match query_index {
        Some(idx) => (&url[..idx], &url[idx..]),
        None => (url.as_str(), ""),
    };
    let base_trimmed = base.trim_end_matches('/');
    Ok(format!("{base_trimmed}{query}"))
}

const MASKED_KEY_MIN_LENGTH: usize = 12;

pub fn mask_api_key(key: &str) -> String {
    if key.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = key.chars().collect();
    if chars.len() < MASKED_KEY_MIN_LENGTH {
        return "****".to_string();
    }
    let first: String = chars[..2].iter().collect();
    let last: String = chars[chars.len() - 2..].iter().collect();
    format!("{first}...{last}")
}

/* ---------------------------------------------------------------- model metadata */

fn prefixed_error(message: String, field: &str) -> String {
    if field == "capabilities" {
        return message;
    }
    message.replacen("capabilities", field, 1)
}

pub fn capabilities_from(
    value: Option<&Value>,
    field: &str,
) -> AdminResult<Option<ModelCapabilities>> {
    let Some(value) = value else {
        return Ok(None);
    };
    match parse_model_capabilities_strict(Some(value)) {
        Ok(v) => Ok(Some(v)),
        Err(e) => fail(400, "invalid_request", prefixed_error(e, field)),
    }
}

pub fn reasoning_from(value: Option<&Value>, field: &str) -> AdminResult<Option<ModelReasoning>> {
    let Some(value) = value else {
        return Ok(None);
    };
    match parse_model_reasoning_strict(Some(value)) {
        Ok(v) => Ok(Some(v)),
        Err(e) => fail(400, "invalid_request", prefixed_error(e, field)),
    }
}

/* ---------------------------------------------------------------- settings view / audit */

pub fn sanitize_settings(settings: &BTreeMap<String, String>) -> (Map<String, Value>, bool) {
    let hash = settings
        .get("dashboard_password_hash")
        .cloned()
        .unwrap_or_default();
    let password_set = !hash.is_empty();
    let alert_secret = settings
        .get("alert_webhook_secret")
        .cloned()
        .unwrap_or_default();
    let mut out = Map::new();
    for (key, value) in settings {
        if key == "dashboard_password_hash" || key == "alert_webhook_secret" {
            continue;
        }
        out.insert(key.clone(), Value::String(value.clone()));
    }
    out.insert("passwordSet".into(), Value::Bool(password_set));
    out.insert(
        "alertWebhookSecretSet".into(),
        Value::Bool(!alert_secret.is_empty()),
    );
    (out, password_set)
}

pub const MAX_AUDIT_TARGET_CHARS: usize = 200;
pub const MAX_AUDIT_DETAIL_CHARS: usize = 1000;

fn bounded_audit_text(value: Option<&str>, max: usize) -> Option<String> {
    let value = value?;
    let cleaned: String = value
        .chars()
        .map(|c| {
            if (c as u32) <= 0x1f || (c as u32) == 0x7f {
                ' '
            } else {
                c
            }
        })
        .collect();
    Some(cleaned.trim().chars().take(max).collect())
}

/** Request metadata attached by the admin middleware (or the server). */
#[derive(Clone, Debug, Default)]
pub struct RequestInfo {
    pub ip: Option<String>,
    pub protocol: String,
    pub user_agent: Option<String>,
    pub session: Option<SessionRow>,
}

pub fn audit(
    state: &AdminState,
    action: &str,
    target: Option<&str>,
    detail: Option<&str>,
    req: Option<&RequestInfo>,
    actor: Option<&str>,
) {
    let ip = req.and_then(|r| r.ip.clone());
    let safe_detail = bounded_audit_text(detail, MAX_AUDIT_DETAIL_CHARS);
    let with_ip = match (&ip, &safe_detail) {
        (Some(ip), Some(detail)) => Some(format!("{detail} ip={ip}")),
        (Some(ip), None) => Some(format!("ip={ip}")),
        (None, Some(detail)) => Some(detail.clone()),
        (None, None) => None,
    };
    let with_ip = bounded_audit_text(with_ip.as_deref(), MAX_AUDIT_DETAIL_CHARS);
    let safe_target = bounded_audit_text(target, MAX_AUDIT_TARGET_CHARS);
    let actor = actor.map(|a| a.to_string()).unwrap_or_else(|| {
        match req.and_then(|r| r.session.as_ref()) {
            Some(session) => format!("session:{}", session.id),
            None => "dashboard".to_string(),
        }
    });
    if let Err(error) = state
        .repo
        .audit(&actor, action, safe_target.as_deref(), with_ip.as_deref())
    {
        tracing::warn!(error = %error, action, "failed to write audit entry");
    }
}

/* ---------------------------------------------------------------- health / views */

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderHealthEntry {
    pub id: String,
    pub name: String,
    pub status: ProviderStatus,
    pub enabled: bool,
    pub cooldown_until: Option<i64>,
    pub last_latency_ms: Option<i64>,
    pub success_count: i64,
    pub failure_count: i64,
    pub last_error: Option<String>,
    pub last_checked_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthSnapshot {
    pub status: String,
    pub active_requests: i64,
    pub providers: Vec<ProviderHealthEntry>,
    pub models_enabled: i64,
    pub keys_active: i64,
}

pub fn effective_provider_status(provider: &ProviderRow, now: i64) -> ProviderStatus {
    if let Some(until) = provider.cooldown_until {
        if until > now {
            return ProviderStatus::Cooldown;
        }
    }
    provider.status
}

pub fn active_key_count(state: &AdminState) -> AdminResult<i64> {
    state.repo.count_active_api_keys(now_ms()).or500()
}

pub fn build_health(state: &AdminState, active_requests: i64) -> AdminResult<HealthSnapshot> {
    let now = now_ms();
    let providers: Vec<ProviderHealthEntry> = state
        .repo
        .list_providers()
        .or500()?
        .into_iter()
        .map(|provider| ProviderHealthEntry {
            status: effective_provider_status(&provider, now),
            id: provider.id,
            name: provider.name,
            enabled: provider.enabled,
            cooldown_until: provider.cooldown_until,
            last_latency_ms: provider.last_latency_ms,
            success_count: provider.success_count,
            failure_count: provider.failure_count,
            last_error: provider.last_error,
            last_checked_at: provider.last_checked_at,
        })
        .collect();
    let enabled: Vec<&ProviderHealthEntry> = providers.iter().filter(|p| p.enabled).collect();
    let status = if enabled.is_empty() {
        "down"
    } else if enabled.iter().any(|p| p.status == ProviderStatus::Ok) {
        "ok"
    } else if enabled
        .iter()
        .all(|p| matches!(p.status, ProviderStatus::Error | ProviderStatus::Cooldown))
    {
        "degraded"
    } else {
        "unknown"
    };
    Ok(HealthSnapshot {
        status: status.to_string(),
        active_requests,
        models_enabled: state.repo.count_enabled_models().or500()?,
        keys_active: active_key_count(state)?,
        providers,
    })
}

pub fn setting_timestamp(state: &AdminState, key: &str) -> Option<i64> {
    let raw = state.repo.get_setting(key).ok()??;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed = trimmed.parse::<f64>().ok()?;
    if parsed.is_finite() {
        Some(parsed as i64)
    } else {
        None
    }
}

/* ---------------------------------------------------------------- logs query */

const MAX_LOG_SEARCH_LENGTH: usize = 200;
const SURFACE_VALUES: &[&str] = &["chat", "responses", "messages", "embeddings"];

fn query_as_string(pairs: &[(String, String)], key: &str) -> Option<String> {
    let raw = query_one(pairs, key)?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

pub fn parse_log_query(pairs: &[(String, String)]) -> AdminResult<LogQuery> {
    reject_repeated_query(
        pairs,
        &[
            "limit",
            "offset",
            "surface",
            "model",
            "providerId",
            "keyId",
            "ok",
            "stream",
            "search",
            "since",
            "until",
            "format",
        ],
    )?;
    let surface = match query_as_string(pairs, "surface") {
        Some(raw) => {
            if !SURFACE_VALUES.contains(&raw.as_str()) {
                return fail(
                    400,
                    "invalid_request",
                    format!("surface must be one of {}", SURFACE_VALUES.join(", ")),
                );
            }
            raw.parse::<Surface>().ok()
        }
        None => None,
    };
    let limit = match query_one(pairs, "limit") {
        None => 50,
        Some(v) => query_int(v, "limit", 1, 500)?,
    };
    let offset = match query_one(pairs, "offset") {
        None => 0,
        Some(v) => query_int(v, "offset", 0, 1_000_000)?,
    };
    let parse_bool_query = |key: &str| -> AdminResult<Option<bool>> {
        match query_one(pairs, key) {
            None => Ok(None),
            Some(v) => match as_bool(Some(&Value::String(v.to_string()))) {
                Some(b) => Ok(Some(b)),
                None => fail(
                    400,
                    "invalid_request",
                    format!("{key} must be true or false"),
                ),
            },
        }
    };
    let ok = parse_bool_query("ok")?;
    let stream = parse_bool_query("stream")?;
    let search = query_as_string(pairs, "search");
    if let Some(s) = &search {
        if s.chars().count() > MAX_LOG_SEARCH_LENGTH {
            return fail(
                400,
                "invalid_request",
                format!("search must be at most {MAX_LOG_SEARCH_LENGTH} characters"),
            );
        }
    }
    Ok(LogQuery {
        limit: Some(limit),
        offset: Some(offset),
        surface,
        model: query_as_string(pairs, "model"),
        provider_id: query_as_string(pairs, "providerId"),
        key_id: query_as_string(pairs, "keyId"),
        ok,
        stream,
        search,
        since: query_timestamp(query_one(pairs, "since"), "since")?,
        until: query_timestamp(query_one(pairs, "until"), "until")?,
    })
}

/* ---------------------------------------------------------------- CSV / UA / IP */

pub fn csv_escape(value: Option<&str>) -> String {
    let Some(text) = value else {
        return String::new();
    };
    let mut out = text.to_string();
    if let Some(first) = out.chars().next() {
        if matches!(first, '=' | '+' | '-' | '@' | '\t' | '\r') {
            out = format!("'{out}");
        }
    }
    if out.contains('"') || out.contains(',') || out.contains('\r') || out.contains('\n') {
        format!("\"{}\"", out.replace('"', "\"\""))
    } else {
        out
    }
}

pub fn bound_user_agent(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if (c as u32) <= 0x1f || (c as u32) == 0x7f {
                ' '
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_ADMIN_USER_AGENT_CHARS).collect())
}

pub fn user_agent_from_headers(headers: &HeaderMap) -> Option<String> {
    let raw = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok());
    bound_user_agent(raw)
}

pub fn origin_of(base_url: &str) -> Option<String> {
    let url = Url::parse(base_url).ok()?;
    Some(url.origin().ascii_serialization())
}

pub fn redact_url(raw: &str) -> String {
    let Ok(mut url) = Url::parse(raw) else {
        return raw.to_string();
    };
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_query(None);
    url.set_fragment(None);
    url.to_string()
}

/** Reads a JSON body with an explicit byte cap. Empty bodies become an empty object. */
pub async fn read_json_body(body: Body, limit: usize) -> AdminResult<Map<String, Value>> {
    let bytes = match axum::body::to_bytes(body, limit).await {
        Ok(bytes) => bytes,
        Err(_) => return fail(413, "payload_too_large", "Request body is too large"),
    };
    if bytes.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(Map::new());
    }
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(map)) => Ok(map),
        Ok(_) => fail(400, "invalid_request", "Request body must be a JSON object"),
        Err(_) => fail(400, "invalid_json", "Request body is not valid JSON"),
    }
}

pub fn shipped_default_password() -> &'static str {
    SHIPPED_DEFAULT_DASHBOARD_PASSWORD
}

pub fn settings_known_internal(key: &str) -> bool {
    key == okr_core::settings::SETTING_MODELS_SYNCED_AT
        || key == okr_core::settings::SETTING_MODELS_SYNC_PROVIDER_ID
}

pub fn get_setting_opt(state: &AdminState, key: &str) -> Option<String> {
    state.repo.get_setting(key).ok().flatten()
}

#[allow(dead_code)]
pub fn _unused_repo(_repo: &Repo) {}
