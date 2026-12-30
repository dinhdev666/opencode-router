//! SQLite schema, migrations and repositories ported from `src/db/`.
//!
//! See `API.md` for the full public surface.

pub mod backup;
pub mod error;
pub mod migrations;
pub mod schema;
pub mod types;

mod audit;
mod keys;
mod logs;
mod models;
mod providers;
mod repos;
mod rows;
mod sessions;

pub use backup::{backup_database, backup_dir, BackupInfo};
pub use error::DbError;
pub use okr_core::types::*;
pub use repos::Repo;
pub use rusqlite;
pub use schema::{LOG_FTS_SQL, SCHEMA_SQL, SCHEMA_VERSION};
pub use types::*;
