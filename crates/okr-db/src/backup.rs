//! Verified online SQLite backups shared by the CLI tool and scheduler.

use crate::error::DbError;
use okr_core::crypto::random_hex;
use rusqlite::Connection;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct BackupInfo {
    pub path: String,
    pub size_bytes: u64,
}

pub fn backup_database(
    db_path: &Path,
    data_dir: &Path,
    now_ms: i64,
    keep: usize,
) -> Result<BackupInfo, DbError> {
    if !db_path.exists() {
        return Err(DbError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            format!("Database not found: {}", db_path.display()),
        )));
    }
    let dir = data_dir.join("backups");
    fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    let stamp = chrono::DateTime::<chrono::Utc>::from_timestamp_millis(now_ms)
        .map(|dt| dt.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
        .unwrap_or_else(|| now_ms.to_string())
        .replace([':', '.'], "-");
    let target = dir.join(format!("opencode-router-{stamp}.db"));
    let temp = dir.join(format!(".opencode-router-{stamp}.{}.tmp", random_hex(4)));
    let cleanup = |temp: &Path| {
        let _ = fs::remove_file(temp);
    };

    let backup_result = (|| -> Result<(), DbError> {
        {
            let source = Connection::open(db_path)?;
            source.execute_batch("PRAGMA busy_timeout = 5000")?;
            let escaped = temp.to_string_lossy().replace('\'', "''");
            source.execute_batch(&format!("VACUUM INTO '{escaped}'"))?;
        }
        let verify = Connection::open(&temp)?;
        let result: Result<String, _> =
            verify.query_row("PRAGMA integrity_check", [], |row| row.get(0));
        match result {
            Ok(value) if value == "ok" => {}
            Ok(_) => {
                return Err(DbError::Io(std::io::Error::other(
                    "Backup integrity_check failed",
                )))
            }
            Err(err) => return Err(err.into()),
        }
        drop(verify);
        fs::rename(&temp, &target)?;
        Ok(())
    })();
    if let Err(err) = backup_result {
        cleanup(&temp);
        return Err(err);
    }

    let size_bytes = fs::metadata(&target).map(|m| m.len()).unwrap_or(0);
    let mut names: Vec<String> = fs::read_dir(&dir)?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| {
            name.starts_with("opencode-router-") && name.ends_with(".db") && !name.starts_with('.')
        })
        .collect();
    names.sort();
    names.reverse();
    for name in names.into_iter().skip(keep.max(1)) {
        let _ = fs::remove_file(dir.join(name));
    }
    Ok(BackupInfo {
        path: target.to_string_lossy().to_string(),
        size_bytes,
    })
}

pub fn backup_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("backups")
}
