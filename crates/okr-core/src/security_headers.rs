//! Shared security response headers and CSP inline-script hashing.

use base64::Engine;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::sync::{OnceLock, RwLock};

fn hashes() -> &'static RwLock<Vec<String>> {
    static HASHES: OnceLock<RwLock<Vec<String>>> = OnceLock::new();
    HASHES.get_or_init(|| RwLock::new(Vec::new()))
}

/// Recomputes CSP inline-script hashes from the served dashboard shell.
pub fn remember_inline_script_hashes(html: &str) {
    let re = Regex::new(r"(?is)<script([^>]*)>(.*?)</script>").expect("valid script regex");
    let mut found = Vec::new();
    for caps in re.captures_iter(html) {
        let attrs = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let lower = attrs.to_ascii_lowercase();
        let has_src = lower
            .split_whitespace()
            .any(|part| part.starts_with("src=") || part == "src");
        if has_src {
            continue;
        }
        let body = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if body.trim().is_empty() {
            continue;
        }
        let digest = Sha256::digest(body.as_bytes());
        let hash = format!(
            "'sha256-{}'",
            base64::engine::general_purpose::STANDARD.encode(digest)
        );
        if !found.contains(&hash) {
            found.push(hash);
        }
    }
    if let Ok(mut guard) = hashes().write() {
        *guard = found;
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
    let mut script_sources = vec!["'self'".to_string(), "'wasm-unsafe-eval'".to_string()];
    script_sources.extend(inline);
    format!(
        "default-src 'self'; script-src {}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
        script_sources.join(" ")
    )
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
