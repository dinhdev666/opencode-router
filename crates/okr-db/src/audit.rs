//! Audit log repository methods and table counts.

use crate::error::DbError;
use crate::repos::Repo;
use crate::rows::{col_i64, col_opt_string, col_string, escape_like};
use crate::types::{AuditPage, AuditQuery, TableCounts};
use okr_core::crypto::uuid;
use okr_core::types::{now_ms, AuditRow};
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Row};

fn map_audit(row: &Row<'_>) -> AuditRow {
    AuditRow {
        id: col_string(row, "id"),
        ts: col_i64(row, "ts"),
        actor: col_string(row, "actor"),
        action: col_string(row, "action"),
        target: col_opt_string(row, "target"),
        detail: col_opt_string(row, "detail"),
    }
}

impl Repo {
    pub fn delete_audit_before(&self, ts: i64) -> Result<i64, DbError> {
        let conn = self.lock();
        let changed = conn.execute("DELETE FROM audit_logs WHERE ts < ?", params![ts])?;
        Ok(changed as i64)
    }

    pub fn audit(
        &self,
        actor: &str,
        action: &str,
        target: Option<&str>,
        detail: Option<&str>,
    ) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO audit_logs (id, ts, actor, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)",
            params![uuid(), now_ms(), actor, action, target, detail],
        )?;
        Ok(())
    }

    pub fn list_audit(&self, limit: i64) -> Result<Vec<AuditRow>, DbError> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("SELECT * FROM audit_logs ORDER BY ts DESC LIMIT ?")?;
        let mapped = stmt.query_map(params![limit.clamp(1, 500)], |row| Ok(map_audit(row)))?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    }

    /// Filtered/paginated audit reads: `action` is a literal prefix, `actor` exact.
    pub fn list_audit_page(&self, query: &AuditQuery) -> Result<AuditPage, DbError> {
        self.read_transaction(|repo| repo.list_audit_page_inner(query, 500))
    }

    pub fn list_audit_page_max(
        &self,
        query: &AuditQuery,
        max_limit: i64,
    ) -> Result<AuditPage, DbError> {
        self.read_transaction(|repo| repo.list_audit_page_inner(query, max_limit))
    }

    fn list_audit_page_inner(
        &self,
        query: &AuditQuery,
        max_limit: i64,
    ) -> Result<AuditPage, DbError> {
        let mut where_clauses: Vec<&str> = Vec::new();
        let mut values: Vec<Value> = Vec::new();
        if let Some(action) = query.action.as_deref().filter(|value| !value.is_empty()) {
            where_clauses.push("action LIKE ? ESCAPE '\\'");
            values.push(Value::Text(format!("{}%", escape_like(action))));
        }
        if let Some(actor) = query.actor.as_deref().filter(|value| !value.is_empty()) {
            where_clauses.push("actor = ?");
            values.push(Value::Text(actor.to_string()));
        }
        if let Some(since) = query.since {
            where_clauses.push("ts >= ?");
            values.push(Value::Integer(since));
        }
        if let Some(until) = query.until {
            where_clauses.push("ts <= ?");
            values.push(Value::Integer(until));
        }
        let clause = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };
        let conn = self.lock();
        let total: i64 = conn.query_row(
            &format!("SELECT COUNT(*) AS c FROM audit_logs {clause}"),
            params_from_iter(values.iter().cloned()),
            |row| Ok(col_i64(row, "c")),
        )?;
        let upper = max_limit.clamp(1, 5_000);
        let limit = query.limit.unwrap_or(100).max(1).min(upper);
        let offset = query.offset.unwrap_or(0).clamp(0, 1_000_000);
        values.push(Value::Integer(limit));
        values.push(Value::Integer(offset));
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT * FROM audit_logs {clause} ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?"
        ))?;
        let mapped = stmt.query_map(params_from_iter(values), |row| Ok(map_audit(row)))?;
        let mut rows = Vec::new();
        for row in mapped {
            rows.push(row?);
        }
        Ok(AuditPage { rows, total })
    }

    /// One action family (prefix stays literal, LIKE metacharacters escaped).
    pub fn list_audit_by_action_prefix(
        &self,
        prefix: &str,
        limit: i64,
    ) -> Result<Vec<AuditRow>, DbError> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT * FROM audit_logs WHERE action LIKE ? ESCAPE '\\' ORDER BY ts DESC LIMIT ?",
        )?;
        let pattern = format!("{}.%", escape_like(prefix));
        let mapped = stmt.query_map(params![pattern, limit.clamp(1, 500)], |row| {
            Ok(map_audit(row))
        })?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn table_counts(&self) -> Result<TableCounts, DbError> {
        let conn = self.lock();
        let count = |table: &str| -> Result<i64, DbError> {
            let value =
                conn.query_row(&format!("SELECT COUNT(*) AS c FROM {table}"), [], |row| {
                    Ok(col_i64(row, "c"))
                })?;
            Ok(value)
        };
        Ok(TableCounts {
            providers: count("providers")?,
            models: count("models")?,
            api_keys: count("api_keys")?,
            request_logs: count("request_logs")?,
            sessions: count("sessions")?,
            audit_logs: count("audit_logs")?,
        })
    }
}
