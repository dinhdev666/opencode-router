use chrono::{DateTime, Utc};
use rusqlite::Connection;
use sha2::{Digest, Sha256};
use std::fs;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct BackupResult {
    pub path: String,
    pub size_bytes: u64,
    pub sha256: String,
}

/// Consistent online SQLite backup: `VACUUM INTO` a temp file, `integrity_check` +
/// streaming sha256, then an atomic rename, retaining the newest `keep` files under
/// `<data_dir>/backups`.
pub fn backup_database(
    db_path: &Path,
    data_dir: &Path,
    now: DateTime<Utc>,
    keep: usize,
) -> Result<BackupResult, String> {
    if !db_path.exists() {
        return Err(format!("Database not found: {}", db_path.display()));
    }
    let dir = data_dir.join("backups");
    fs::create_dir_all(&dir).map_err(|err| format!("cannot create {}: {err}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
    }
    let stamp = now
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
        .replace([':', '.'], "-");
    let target = dir.join(format!("opencode-router-{stamp}.db"));
    let temp = dir.join(format!("opencode-router-{stamp}.db.tmp"));

    let prepared = write_temp_backup(db_path, &temp).and_then(|()| stream_sha256(&temp));
    let (size_bytes, sha256) = match prepared {
        Ok(value) => value,
        Err(err) => {
            let _ = fs::remove_file(&temp);
            return Err(err);
        }
    };
    if let Err(err) = fs::rename(&temp, &target) {
        let _ = fs::remove_file(&temp);
        return Err(format!(
            "cannot finalize backup {}: {err}",
            target.display()
        ));
    }

    let mut names: Vec<String> = fs::read_dir(&dir)
        .map_err(|err| format!("cannot list {}: {err}", dir.display()))?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| {
            name.starts_with("opencode-router-") && name.ends_with(".db") && !name.ends_with(".tmp")
        })
        .collect();
    names.sort();
    names.reverse();
    for name in names.into_iter().skip(keep.max(1)) {
        let _ = fs::remove_file(dir.join(name));
    }

    Ok(BackupResult {
        path: target.to_string_lossy().to_string(),
        size_bytes,
        sha256,
    })
}

/// Writes the backup to `temp` and verifies its integrity before it gets a final name.
fn write_temp_backup(db_path: &Path, temp: &Path) -> Result<(), String> {
    {
        let source =
            Connection::open(db_path).map_err(|err| format!("cannot open database: {err}"))?;
        source
            .execute_batch("PRAGMA busy_timeout = 5000")
            .map_err(|err| format!("cannot set busy_timeout: {err}"))?;
        let escaped = temp.to_string_lossy().replace('\'', "''");
        source
            .execute_batch(&format!("VACUUM INTO '{escaped}'"))
            .map_err(|err| format!("VACUUM INTO failed: {err}"))?;
    }

    {
        let verify = Connection::open(temp).map_err(|err| format!("cannot open backup: {err}"))?;
        let result: Result<String, _> =
            verify.query_row("PRAGMA integrity_check", [], |row| row.get(0));
        match result {
            Ok(value) if value == "ok" => {}
            Ok(_) => return Err("Backup integrity_check failed".to_string()),
            Err(err) => return Err(format!("Backup integrity_check failed: {err}")),
        }
    }
    Ok(())
}

/// Streams the file through SHA-256 without loading it into memory.
fn stream_sha256(path: &Path) -> Result<(u64, String), String> {
    use std::io::Read;
    let mut file = fs::File::open(path).map_err(|err| format!("cannot read backup: {err}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut size = 0u64;
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|err| format!("cannot read backup: {err}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
        size += read as u64;
    }
    Ok((size, hex::encode(hasher.finalize())))
}

/// CLI entry point; returns the process exit code.
pub fn run_backup_cli(keep: usize) -> i32 {
    let cwd = std::env::current_dir().unwrap_or_default();
    let dot_env = okr_core::config::load_dot_env(&cwd);
    if let Some(error) = dot_env.error {
        eprintln!("Ignoring {}: {error}", dot_env.path.display());
    }
    let config = match okr_core::config::load_config() {
        Ok(config) => config,
        Err(err) => {
            eprintln!("{err}");
            return 1;
        }
    };
    let result = backup_database(
        Path::new(&config.db_path),
        Path::new(&config.data_dir),
        Utc::now(),
        keep,
    );
    match result {
        Ok(result) => {
            println!("Backup written: {}", result.path);
            println!("Size: {} bytes", result.size_bytes);
            println!("SHA-256: {}", result.sha256);
            println!(
                "Restore: stop the server, replace the database file, then start the server again."
            );
            0
        }
        Err(err) => {
            eprintln!("{err}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn backup_creates_verified_copy_and_rotates() {
        let temp = crate::harness::TempDir::new("okr-backup-test-").unwrap();
        let db_path = temp.path().join("opencode-router.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO t(name) VALUES ('alpha');")
                .unwrap();
        }
        let now = Utc.with_ymd_and_hms(2026, 12, 30, 9, 26, 12).unwrap();
        let first = backup_database(&db_path, temp.path(), now, 14).unwrap();
        assert!(Path::new(&first.path).exists());
        assert!(first.size_bytes > 0);
        assert_eq!(first.sha256.len(), 64);
        assert!(first
            .path
            .contains("opencode-router-2026-12-30T09-26-12-000Z.db"));
        {
            let conn = Connection::open(&first.path).unwrap();
            let name: String = conn
                .query_row("SELECT name FROM t", [], |row| row.get(0))
                .unwrap();
            assert_eq!(name, "alpha");
            // Close the SQLite handle before rotation: Windows refuses to unlink an open
            // file, while Unix would silently unlink it and hide the test gap.
        }

        let second = backup_database(
            &db_path,
            temp.path(),
            Utc.with_ymd_and_hms(2026, 12, 30, 9, 27, 12).unwrap(),
            1,
        )
        .unwrap();
        assert!(Path::new(&second.path).exists());
        assert!(
            !Path::new(&first.path).exists(),
            "older backup should be rotated out"
        );
    }

    #[test]
    fn backup_missing_database_fails() {
        let temp = crate::harness::TempDir::new("okr-backup-missing-").unwrap();
        let err = backup_database(&temp.path().join("missing.db"), temp.path(), Utc::now(), 14)
            .unwrap_err();
        assert!(err.starts_with("Database not found:"));
    }

    #[test]
    fn failed_backup_leaves_no_temp_file() {
        let temp = crate::harness::TempDir::new("okr-backup-bad-").unwrap();
        let db_path = temp.path().join("opencode-router.db");
        fs::write(&db_path, b"not a sqlite database").unwrap();
        let err = backup_database(&db_path, temp.path(), Utc::now(), 14).unwrap_err();
        assert!(!err.is_empty());
        let leftovers: Vec<String> = fs::read_dir(temp.path().join("backups"))
            .map(|entries| {
                entries
                    .filter_map(|entry| entry.ok())
                    .filter_map(|entry| entry.file_name().into_string().ok())
                    .collect()
            })
            .unwrap_or_default();
        assert!(
            !leftovers.iter().any(|name| name.ends_with(".tmp")),
            "temp backup left behind: {leftovers:?}"
        );
    }

    #[test]
    fn rotation_ignores_temp_files() {
        let temp = crate::harness::TempDir::new("okr-backup-rotate-").unwrap();
        let db_path = temp.path().join("opencode-router.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("CREATE TABLE t (id INTEGER PRIMARY KEY);")
                .unwrap();
        }
        let dir = temp.path().join("backups");
        fs::create_dir_all(&dir).unwrap();
        let stale_tmp = dir.join("opencode-router-1999-01-01T00-00-00-000Z.db.tmp");
        fs::write(&stale_tmp, b"stale").unwrap();
        let first = backup_database(
            &db_path,
            temp.path(),
            Utc.with_ymd_and_hms(2026, 12, 30, 9, 26, 12).unwrap(),
            1,
        )
        .unwrap();
        let second = backup_database(
            &db_path,
            temp.path(),
            Utc.with_ymd_and_hms(2026, 12, 30, 9, 27, 12).unwrap(),
            1,
        )
        .unwrap();
        assert!(!Path::new(&first.path).exists());
        assert!(Path::new(&second.path).exists());
        assert!(stale_tmp.exists(), "temp files must not be rotated");
    }
}
