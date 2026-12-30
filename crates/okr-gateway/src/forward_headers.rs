//! Client header allowlist forwarded to upstream providers.

use http::HeaderMap;

const FORWARDED_HEADERS: &[&str] = &[
    "anthropic-beta",
    "anthropic-version",
    "anthropic-dangerous-direct-browser-access",
    "openai-beta",
    "accept",
    "accept-language",
    "openai-organization",
    "openai-project",
    "http-referer",
    "x-title",
    "x-request-id",
    "traceparent",
    "tracestate",
];

fn first_value(headers: &HeaderMap, name: &str) -> Option<String> {
    for value in headers.get_all(name).iter() {
        if let Ok(text) = value.to_str() {
            if !text.is_empty() {
                return Some(text.to_string());
            }
        }
    }
    None
}

/// Builds the upstream header allowlist. `accept_json` defaults a missing `accept`.
pub fn forward_headers(headers: &HeaderMap, accept_json: bool) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut push = |name: String, value: String| {
        if let Some(existing) = out.iter_mut().find(|(n, _)| n == &name) {
            existing.1 = value;
        } else {
            out.push((name, value));
        }
    };
    for name in FORWARDED_HEADERS {
        let Some(value) = first_value(headers, name) else {
            continue;
        };
        if *name == "accept" && value.trim() == "*/*" {
            continue;
        }
        push((*name).to_string(), value);
    }
    let mut prefixed: Vec<(String, String)> = Vec::new();
    for name in headers.keys() {
        let lower = name.as_str().to_ascii_lowercase();
        if !lower.starts_with("x-stainless-") {
            continue;
        }
        if let Some(value) = first_value(headers, &lower) {
            prefixed.push((lower, value));
        }
    }
    for (name, value) in prefixed {
        push(name, value);
    }
    if accept_json && !out.iter().any(|(name, _)| name == "accept") {
        out.push(("accept".to_string(), "application/json".to_string()));
    }
    out
}
