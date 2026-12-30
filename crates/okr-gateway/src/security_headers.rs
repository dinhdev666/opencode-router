//! App-wide response security headers, backed by the shared core implementation.

use http::HeaderMap;

pub use okr_core::security_headers::{
    clear_inline_script_hashes, content_security_policy, remember_inline_script_hashes,
    security_headers,
};

pub fn apply_security_headers(headers: &mut HeaderMap) {
    for (name, value) in security_headers() {
        if let Ok(value) = http::HeaderValue::from_str(&value) {
            if let Ok(name) = http::HeaderName::from_bytes(name.as_bytes()) {
                headers.insert(name, value);
            }
        }
    }
}
