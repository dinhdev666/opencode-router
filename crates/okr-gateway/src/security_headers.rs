//! App-wide response security headers, including the CSP with inline shell script hashes.

use base64::Engine;
use http::HeaderMap;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::sync::{OnceLock, RwLock};

fn hashes() -> &'static RwLock<Vec<String>> {
    static HASHES: OnceLock<RwLock<Vec<String>>> = OnceLock::new();
    HASHES.get_or_init(|| RwLock::new(Vec::new()))
}

/// Recomputes the CSP inline-script hashes from the served dashboard shell.
pub fn remember_inline_script_hashes(html: &str) {
    let re = Regex::new(r"(?is)<script([^>]*)>([\s\S]*?)</script>").unwrap();
    let mut next: Vec<String> = Vec::new();
    for caps in re.captures_iter(html) {
        let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        if attrs.to_ascii_lowercase().contains("src=") {
            continue;
        }
        let body = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if body.trim().is_empty() {
            continue;
        }
        let mut hasher = Sha256::new();
        hasher.update(body.as_bytes());
        let digest = base64::engine::general_purpose::STANDARD.encode(hasher.finalize());
        let hash = format!("'sha256-{digest}'");
        if !next.contains(&hash) {
            next.push(hash);
        }
    }
    if let Ok(mut guard) = hashes().write() {
        *guard = next;
    }
}

/// Clears remembered inline hashes (test seam).
pub fn clear_inline_script_hashes() {
    if let Ok(mut guard) = hashes().write() {
        guard.clear();
    }
}

pub fn content_security_policy() -> String {
    let inline = hashes().read().map(|g| g.clone()).unwrap_or_default();
    let mut script = vec!["'self'".to_string(), "'wasm-unsafe-eval'".to_string()];
    script.extend(inline);
    [
        "default-src 'self'".to_string(),
        format!("script-src {}", script.join(" ")),
        "style-src 'self' 'unsafe-inline'".to_string(),
        "img-src 'self' data:".to_string(),
        "font-src 'self'".to_string(),
        "connect-src 'self'".to_string(),
        "frame-ancestors 'none'".to_string(),
        "base-uri 'self'".to_string(),
        "form-action 'self'".to_string(),
        "object-src 'none'".to_string(),
    ]
    .join("; ")
}

pub fn security_headers() -> Vec<(&'static str, String)> {
    vec![
        ("x-content-type-options", "nosniff".to_string()),
        ("x-frame-options", "DENY".to_string()),
        ("referrer-policy", "same-origin".to_string()),
        (
            "permissions-policy",
            "camera=(), microphone=(), geolocation=(), payment=(), usb=()".to_string(),
        ),
        ("cross-origin-opener-policy", "same-origin".to_string()),
        (
            "strict-transport-security",
            "max-age=31536000; includeSubDomains".to_string(),
        ),
        ("content-security-policy", content_security_policy()),
    ]
}

pub fn apply_security_headers(headers: &mut HeaderMap) {
    for (name, value) in security_headers() {
        if let Ok(value) = http::HeaderValue::from_str(&value) {
            if let Ok(name) = http::HeaderName::from_bytes(name.as_bytes()) {
                headers.insert(name, value);
            }
        }
    }
}
