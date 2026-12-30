//! Rust acceptance harness for OpenCode Router.
//!
//! `okr-e2e` boots the built `okr` binary against throw-away data directories and
//! deterministic in-process mock upstreams, then exercises the full HTTP/SSE/Admin
//! contract from `docs/SPEC.md` sections 2 and 3.

pub mod config;
pub mod harness;
pub mod http;
pub mod mock;
pub mod recorder;
pub mod report;
pub mod scenarios;

pub use report::{
    completeness_failures, CheckResult, Reporter, MIN_E2E_CHECKS, REQUIRED_E2E_CHECK_NAMES,
};
