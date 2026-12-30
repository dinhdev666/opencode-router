pub mod backup;
pub mod build;
pub mod checks;
pub mod cli;
pub mod harness;
pub mod live;
pub mod screenshots;
pub mod smoke;
pub mod verify;

/// Re-exported so integration tests and the CLI share the same helpers.
pub use harness::{harness_env, parse_port, port_from_env, TempDir};
