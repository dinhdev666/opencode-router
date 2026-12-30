//! Gateway proxy pipeline: auth/preauth, rotation/failover, affinity, payload rewrite,
//! streaming proxy, logging/usage, CORS, throttles, models route and SSRF guard.

pub mod affinity;
pub mod auth;
pub mod cache;
pub mod cors;
pub mod db_impl;
pub mod forward_headers;
pub mod limits;
pub mod logging;
pub mod normalize;
pub mod payload;
pub mod proxy;
pub mod rotation;
pub mod router;
pub mod security_headers;
pub mod sse;
pub mod ssrf;
pub mod state;
pub mod throttle;
pub mod upstream;
pub mod usage;
