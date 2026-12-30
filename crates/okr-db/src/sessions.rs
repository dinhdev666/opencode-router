//! Session repository methods.

use crate::error::DbError;
use crate::repos::Repo;
use crate::rows::{col_i64, col_opt_string, col_string};
use crate::types::NewSession;
use okr_core::types::{now_ms, SessionRow};
use rusqlite::{params, OptionalExtension, Row};

fn map_session(row: &Row<'_>) -> SessionRow {
    SessionRow {
        id: col_string(row, "id"),
        created_at: col_i64(row, "created_at"),
        expires_at: col_i64(row, "expires_at"),
        last_seen_at: col_i64(row, "last_seen_at"),
        client_ip: col_opt_string(row, "client_ip"),
        user_agent: col_opt_string(row, "user_agent"),
    }
}

impl Repo {
    pub fn create_session(&self, input: &NewSession) -> Result<SessionRow, DbError> {
        let now = now_ms();
        let expires_at = now + input.ttl_ms;
        {
            let conn = self.lock();
            conn.execute(
                "INSERT INTO sessions (id, created_at, expires_at, last_seen_at, client_ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
                params![
                    input.id,
                    now,
                    expires_at,
                    now,
                    input.client_ip,
                    input.user_agent,
                ],
            )?;
        }
        Ok(SessionRow {
            id: input.id.clone(),
            created_at: now,
            expires_at,
            last_seen_at: now,
            client_ip: input.client_ip.clone(),
            user_agent: input.user_agent.clone(),
        })
    }

    pub fn get_session(&self, id: &str) -> Result<Option<SessionRow>, DbError> {
        let conn = self.lock();
        let row = conn
            .query_row("SELECT * FROM sessions WHERE id = ?", params![id], |row| {
                Ok(map_session(row))
            })
            .optional()?;
        Ok(row)
    }

    pub fn touch_session(&self, id: &str) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute(
            "UPDATE sessions SET last_seen_at = ? WHERE id = ?",
            params![now_ms(), id],
        )?;
        Ok(())
    }

    pub fn delete_session(&self, id: &str) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute("DELETE FROM sessions WHERE id = ?", params![id])?;
        Ok(())
    }

    pub fn delete_all_sessions(&self) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute("DELETE FROM sessions", [])?;
        Ok(())
    }

    /// Deletes every session except `keep_id` in one statement (no LIMIT 50 pitfall).
    pub fn delete_other_sessions(&self, keep_id: Option<&str>) -> Result<i64, DbError> {
        let conn = self.lock();
        let changed = match keep_id {
            None => conn.execute("DELETE FROM sessions", [])?,
            Some(id) => conn.execute("DELETE FROM sessions WHERE id <> ?", params![id])?,
        };
        Ok(changed as i64)
    }

    /// Purges sessions whose expiry equals or precedes now (same comparator as resolve).
    pub fn purge_expired_sessions(&self) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute(
            "DELETE FROM sessions WHERE expires_at <= ?",
            params![now_ms()],
        )?;
        Ok(())
    }

    pub fn list_sessions(&self) -> Result<Vec<SessionRow>, DbError> {
        let conn = self.lock();
        let mut stmt =
            conn.prepare_cached("SELECT * FROM sessions ORDER BY last_seen_at DESC LIMIT 50")?;
        let mapped = stmt.query_map([], |row| Ok(map_session(row)))?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    }

    /// Exact count of unexpired sessions (list_sessions is capped at 50 rows).
    pub fn count_active_sessions(&self, now_ms: i64) -> Result<i64, DbError> {
        let conn = self.lock();
        let count = conn.query_row(
            "SELECT COUNT(*) AS c FROM sessions WHERE expires_at > ?",
            params![now_ms],
            |row| Ok(col_i64(row, "c")),
        )?;
        Ok(count)
    }
}
