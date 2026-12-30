//! Security response headers and CSP hashing (shared core implementation).

pub use okr_core::security_headers::{
    clear_inline_script_hashes, content_security_policy, remember_inline_script_hashes,
    security_headers,
};
