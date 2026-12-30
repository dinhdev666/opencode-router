//! Optional, exact-origin CORS for the gateway API.

use http::HeaderMap;

pub const CORS_PREFLIGHT_MAX_AGE_SECONDS: i64 = 600;
pub const CORS_ALLOWED_METHODS: &str = "GET, HEAD, POST, OPTIONS";
pub const CORS_DEFAULT_ALLOWED_HEADERS: &str = "authorization, content-type, x-api-key";
pub const CORS_EXPOSED_HEADERS: &str = "x-opencode-router-request-id, x-opencode-router-provider, x-opencode-router-name, x-opencode-router-attempts, x-opencode-router-cooldown-until, retry-after";
const MAX_REQUESTED_HEADERS: usize = 32;

fn is_header_token(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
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
                        | b'`'
                        | b'|'
                        | b'~'
                        | b'-'
                )
        })
}

pub fn is_allowed_origin(origins: &[String], origin: Option<&str>) -> bool {
    if origins.is_empty() {
        return false;
    }
    match origin {
        Some(origin) if !origin.is_empty() => origins.iter().any(|o| o == origin),
        _ => false,
    }
}

pub fn request_origin(headers: &HeaderMap) -> Option<String> {
    for value in headers.get_all("origin").iter() {
        if let Ok(text) = value.to_str() {
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }
    None
}

/// Appends `value` to an existing `Vary` header unless already listed.
pub fn merge_vary(existing: Option<&str>, value: &str) -> String {
    let current = existing.unwrap_or("");
    if current.trim().is_empty() {
        return value.to_string();
    }
    let listed = current
        .split(',')
        .map(|part| part.trim().to_ascii_lowercase())
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>();
    if listed
        .iter()
        .any(|part| part == &value.to_ascii_lowercase())
    {
        current.to_string()
    } else {
        format!("{current}, {value}")
    }
}

/// Headers a CORS-enabled gateway response must carry, or None when disallowed/off.
pub fn cors_response_headers(
    origins: &[String],
    request_headers: &HeaderMap,
) -> Option<Vec<(&'static str, String)>> {
    let origin = request_origin(request_headers);
    if !is_allowed_origin(origins, origin.as_deref()) {
        return None;
    }
    let origin = origin.unwrap();
    Some(vec![
        ("access-control-allow-origin", origin),
        ("vary", "Origin".to_string()),
        (
            "access-control-expose-headers",
            CORS_EXPOSED_HEADERS.to_string(),
        ),
    ])
}

/// Sanitized reflection of `access-control-request-headers`.
pub fn allowed_request_headers(raw: &str) -> String {
    let mut names: Vec<String> = Vec::new();
    for part in raw.split(',') {
        let name = part.trim().to_ascii_lowercase();
        if name.is_empty() || name.len() > 64 || !is_header_token(&name) {
            continue;
        }
        if !names.iter().any(|n| n == &name) {
            names.push(name);
        }
        if names.len() >= MAX_REQUESTED_HEADERS {
            break;
        }
    }
    if names.is_empty() {
        CORS_DEFAULT_ALLOWED_HEADERS.to_string()
    } else {
        names.join(", ")
    }
}

/// Preflight headers for an allowlisted-origin OPTIONS, or None when not a preflight.
pub fn preflight_headers(
    origins: &[String],
    request_headers: &HeaderMap,
) -> Option<Vec<(&'static str, String)>> {
    let origin = request_origin(request_headers);
    if !is_allowed_origin(origins, origin.as_deref()) {
        return None;
    }
    let requested = request_headers
        .get_all("access-control-request-headers")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect::<Vec<_>>()
        .join(",");
    Some(vec![
        ("access-control-allow-origin", origin.unwrap()),
        ("vary", "Origin".to_string()),
        (
            "access-control-allow-methods",
            CORS_ALLOWED_METHODS.to_string(),
        ),
        (
            "access-control-allow-headers",
            allowed_request_headers(&requested),
        ),
        (
            "access-control-max-age",
            CORS_PREFLIGHT_MAX_AGE_SECONDS.to_string(),
        ),
    ])
}

/// Applies the actual-response CORS headers to an existing header map (merging Vary).
pub fn apply_cors_response_headers(
    origins: &[String],
    request_headers: &HeaderMap,
    response_headers: &mut HeaderMap,
) {
    let origin = request_origin(request_headers);
    if !is_allowed_origin(origins, origin.as_deref()) {
        return;
    }
    let origin = origin.unwrap();
    if let Ok(value) = http::HeaderValue::from_str(&origin) {
        response_headers.insert("access-control-allow-origin", value);
    }
    let existing = response_headers.get("vary").and_then(|v| v.to_str().ok());
    let vary = merge_vary(existing, "Origin");
    if let Ok(value) = http::HeaderValue::from_str(&vary) {
        response_headers.insert("vary", value);
    }
    if let Ok(value) = http::HeaderValue::from_str(CORS_EXPOSED_HEADERS) {
        response_headers.insert("access-control-expose-headers", value);
    }
}
