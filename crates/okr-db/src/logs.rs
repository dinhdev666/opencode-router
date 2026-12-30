//! Request logs, attempts, archive retention and stats.

use crate::error::DbError;
use crate::repos::Repo;
use crate::rows::{
    col_f64, col_i64, col_opt_i64, col_opt_string, col_string, escape_like, fts_term,
};
use crate::types::{
    LogPage, LogQuery, RecentCounts, StatsByKey, StatsByModel, StatsByProvider, StatsByStatus,
    StatsBySurface, StatsOverview, StatsRecentError, StatsSeriesPoint, StatsTotals,
};
use chrono::{Datelike, TimeZone, Utc};
use okr_core::types::{now_ms, AttemptRow, RequestLogRow, Surface};
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, OptionalExtension, Row};
use std::str::FromStr;

const MAX_LOG_SEARCH_CHARS: usize = 200;

fn map_log(row: &Row<'_>) -> RequestLogRow {
    RequestLogRow {
        id: col_string(row, "id"),
        ts: col_i64(row, "ts"),
        key_id: col_opt_string(row, "key_id"),
        key_name: col_opt_string(row, "key_name"),
        provider_id: col_opt_string(row, "provider_id"),
        provider_name: col_opt_string(row, "provider_name"),
        model: col_opt_string(row, "model"),
        surface: Surface::from_str(&col_string(row, "surface")).unwrap_or(Surface::Chat),
        stream: col_i64(row, "stream") == 1,
        status: col_i64(row, "status"),
        ok: col_i64(row, "ok") == 1,
        error_code: col_opt_string(row, "error_code"),
        error_message: col_opt_string(row, "error_message"),
        latency_ms: col_opt_i64(row, "latency_ms"),
        ttfb_ms: col_opt_i64(row, "ttfb_ms"),
        input_tokens: col_i64(row, "input_tokens"),
        output_tokens: col_i64(row, "output_tokens"),
        total_tokens: col_i64(row, "total_tokens"),
        reasoning_tokens: col_i64(row, "reasoning_tokens"),
        cached_tokens: col_i64(row, "cached_tokens"),
        attempts: col_i64(row, "attempts"),
        client_ip: col_opt_string(row, "client_ip"),
        user_agent: col_opt_string(row, "user_agent"),
        upstream_request_id: col_opt_string(row, "upstream_request_id"),
    }
}

fn usage_periods(ts_ms: i64) -> (String, String) {
    let dt = Utc
        .timestamp_millis_opt(ts_ms)
        .single()
        .unwrap_or_else(|| Utc.timestamp_millis_opt(0).single().expect("epoch"));
    let year = dt.year();
    let month = dt.month();
    let day = dt.day();
    (
        format!("day:{year:04}-{month:02}-{day:02}"),
        format!("month:{year:04}-{month:02}"),
    )
}

impl Repo {
    pub fn insert_log(&self, entry: &RequestLogRow) -> Result<(), DbError> {
        self.transaction(|repo| {
            let conn = repo.lock();
            conn.execute(
                "INSERT INTO request_logs (id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream,\n           status, ok, error_code, error_message, latency_ms, ttfb_ms, input_tokens, output_tokens, total_tokens,\n           reasoning_tokens, cached_tokens, attempts, client_ip, user_agent, upstream_request_id)\n         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    entry.id.as_str(),
                    entry.ts,
                    entry.key_id.as_deref(),
                    entry.key_name.as_deref(),
                    entry.provider_id.as_deref(),
                    entry.provider_name.as_deref(),
                    entry.model.as_deref(),
                    entry.surface.as_str(),
                    if entry.stream { 1 } else { 0 },
                    entry.status,
                    if entry.ok { 1 } else { 0 },
                    entry.error_code.as_deref(),
                    entry.error_message.as_deref(),
                    entry.latency_ms,
                    entry.ttfb_ms,
                    entry.input_tokens,
                    entry.output_tokens,
                    entry.total_tokens,
                    entry.reasoning_tokens,
                    entry.cached_tokens,
                    entry.attempts,
                    entry.client_ip.as_deref(),
                    entry.user_agent.as_deref(),
                    entry.upstream_request_id.as_deref(),
                ],
            )?;
            if let Some(key_id) = entry.key_id.as_deref() {
                let (day, month) = usage_periods(entry.ts);
                for period in [day, month] {
                    conn.execute(
                        "INSERT INTO api_key_usage (key_id, period, requests, tokens) VALUES (?, ?, 1, ?)\n           ON CONFLICT(key_id, period) DO UPDATE SET requests = requests + 1, tokens = tokens + excluded.tokens",
                        params![key_id, period, entry.total_tokens],
                    )?;
                }
            }
            Ok(())
        })
    }

    pub fn insert_attempt(&self, entry: &AttemptRow) -> Result<(), DbError> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO request_attempts (id, request_id, ts, provider_id, provider_name, attempt, status, ok, error_code, error_message, latency_ms, upstream_request_id)\n         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            params![
                entry.id.as_str(),
                entry.request_id.as_str(),
                entry.ts,
                entry.provider_id.as_str(),
                entry.provider_name.as_deref(),
                entry.attempt,
                entry.status,
                if entry.ok { 1 } else { 0 },
                entry.error_code.as_deref(),
                entry.error_message.as_deref(),
                entry.latency_ms,
                entry.upstream_request_id.as_deref(),
            ],
        )?;
        Ok(())
    }

    pub fn list_attempts(&self, request_id: &str) -> Result<Vec<AttemptRow>, DbError> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached(
            "SELECT * FROM request_attempts WHERE request_id = ? ORDER BY attempt ASC",
        )?;
        let mapped = stmt.query_map(params![request_id], |row| {
            Ok(AttemptRow {
                id: col_string(row, "id"),
                request_id: col_string(row, "request_id"),
                ts: col_i64(row, "ts"),
                provider_id: col_string(row, "provider_id"),
                provider_name: col_opt_string(row, "provider_name"),
                attempt: col_i64(row, "attempt"),
                status: col_opt_i64(row, "status"),
                ok: col_i64(row, "ok") == 1,
                error_code: col_opt_string(row, "error_code"),
                error_message: col_opt_string(row, "error_message"),
                latency_ms: col_opt_i64(row, "latency_ms"),
                upstream_request_id: col_opt_string(row, "upstream_request_id"),
            })
        })?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_logs(&self, query: &LogQuery) -> Result<LogPage, DbError> {
        self.read_transaction(|repo| repo.list_logs_inner(query))
    }

    fn list_logs_inner(&self, query: &LogQuery) -> Result<LogPage, DbError> {
        let mut where_clauses: Vec<&str> = Vec::new();
        let mut values: Vec<Value> = Vec::new();
        if let Some(surface) = query.surface {
            where_clauses.push("surface = ?");
            values.push(Value::Text(surface.as_str().to_string()));
        }
        if let Some(model) = query.model.as_deref().filter(|value| !value.is_empty()) {
            where_clauses.push("model LIKE '%' || ? || '%' ESCAPE '\\'");
            values.push(Value::Text(escape_like(model)));
        }
        if let Some(provider_id) = query
            .provider_id
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            where_clauses.push("provider_id = ?");
            values.push(Value::Text(provider_id.to_string()));
        }
        if let Some(key_id) = query.key_id.as_deref().filter(|value| !value.is_empty()) {
            where_clauses.push("key_id = ?");
            values.push(Value::Text(key_id.to_string()));
        }
        if let Some(ok) = query.ok {
            where_clauses.push("ok = ?");
            values.push(Value::Integer(if ok { 1 } else { 0 }));
        }
        if let Some(stream) = query.stream {
            where_clauses.push("stream = ?");
            values.push(Value::Integer(if stream { 1 } else { 0 }));
        }
        if let Some(since) = query.since {
            where_clauses.push("ts >= ?");
            values.push(Value::Integer(since));
        }
        if let Some(until) = query.until {
            where_clauses.push("ts <= ?");
            values.push(Value::Integer(until));
        }
        let search: String = query
            .search
            .as_deref()
            .filter(|value| !value.is_empty())
            .map(|value| value.chars().take(MAX_LOG_SEARCH_CHARS).collect())
            .unwrap_or_default();
        if !search.is_empty() {
            let term = fts_term(&search);
            if self.log_fts() && !term.is_empty() && search.chars().any(|ch| ch.is_alphanumeric()) {
                where_clauses
                    .push("id IN (SELECT id FROM request_logs_fts WHERE request_logs_fts MATCH ?)");
                values.push(Value::Text(term));
            } else {
                where_clauses.push("(model LIKE ? ESCAPE '\\' OR key_name LIKE ? ESCAPE '\\' OR provider_name LIKE ? ESCAPE '\\' OR error_message LIKE ? ESCAPE '\\')");
                let like = format!("%{}%", escape_like(&search));
                for _ in 0..4 {
                    values.push(Value::Text(like.clone()));
                }
            }
        }
        let clause = if where_clauses.is_empty() {
            String::new()
        } else {
            format!("WHERE {}", where_clauses.join(" AND "))
        };
        let conn = self.lock();
        let total: i64 = conn.query_row(
            &format!("SELECT COUNT(*) AS c FROM request_logs {clause}"),
            params_from_iter(values.iter().cloned()),
            |row| Ok(col_i64(row, "c")),
        )?;
        let limit = query.limit.unwrap_or(50).clamp(1, 500);
        let offset = query.offset.unwrap_or(0).max(0);
        values.push(Value::Integer(limit));
        values.push(Value::Integer(offset));
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT * FROM request_logs {clause} ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?"
        ))?;
        let mapped = stmt.query_map(params_from_iter(values), |row| Ok(map_log(row)))?;
        let mut rows = Vec::new();
        for row in mapped {
            rows.push(row?);
        }
        Ok(LogPage { rows, total })
    }

    pub fn get_log(&self, id: &str) -> Result<Option<RequestLogRow>, DbError> {
        let conn = self.lock();
        let row = conn
            .query_row(
                "SELECT * FROM request_logs WHERE id = ?",
                params![id],
                |row| Ok(map_log(row)),
            )
            .optional()?;
        Ok(row)
    }

    /// Both deletes share one transaction so a crash cannot orphan attempts.
    pub fn delete_logs_before(&self, ts: i64) -> Result<i64, DbError> {
        self.transaction(|repo| {
            let conn = repo.lock();
            conn.execute(
                "DELETE FROM request_attempts WHERE request_id IN (SELECT id FROM request_logs WHERE ts < ?)",
                params![ts],
            )?;
            let changed = conn.execute("DELETE FROM request_logs WHERE ts < ?", params![ts])?;
            conn.execute(
                "DELETE FROM request_attempts WHERE ts < ? AND request_id NOT IN (SELECT id FROM request_logs)",
                params![ts],
            )?;
            Ok(changed as i64)
        })
    }

    /// Moves old raw logs into the compact archive before retention deletes them.
    pub fn archive_logs_before(&self, ts: i64) -> Result<i64, DbError> {
        let conn = self.lock();
        let changed = conn.execute(
            "INSERT OR IGNORE INTO request_logs_archive\n         (id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream, status, ok,\n          error_code, error_message, latency_ms, ttfb_ms, input_tokens, output_tokens, total_tokens,\n          reasoning_tokens, cached_tokens, attempts, client_ip, user_agent, upstream_request_id)\n       SELECT id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream, status, ok,\n          error_code, error_message, latency_ms, ttfb_ms, input_tokens, output_tokens, total_tokens,\n          reasoning_tokens, cached_tokens, attempts, client_ip, user_agent, upstream_request_id\n       FROM request_logs WHERE ts < ?",
            params![ts],
        )?;
        Ok(changed as i64)
    }

    pub fn delete_archived_before(&self, ts: i64) -> Result<i64, DbError> {
        let conn = self.lock();
        let changed = conn.execute("DELETE FROM request_logs_archive WHERE ts < ?", params![ts])?;
        Ok(changed as i64)
    }

    /// Size-based retention: keep only the newest `max_rows` request logs (<= 0 disables).
    pub fn trim_logs_to_max_rows(&self, max_rows: i64) -> Result<i64, DbError> {
        if max_rows <= 0 {
            return Ok(0);
        }
        let limit = max_rows;
        let filter = "id NOT IN (SELECT id FROM request_logs ORDER BY ts DESC, id DESC LIMIT ?)";
        self.transaction(|repo| {
            let conn = repo.lock();
            let attempts_sql = format!(
                "DELETE FROM request_attempts WHERE request_id IN (SELECT id FROM request_logs WHERE {filter})"
            );
            conn.execute(&attempts_sql, params![limit])?;
            let changed = conn.execute(
                &format!("DELETE FROM request_logs WHERE {filter}"),
                params![limit],
            )?;
            Ok(changed as i64)
        })
    }

    /// Transactional counterpart of `delete_logs_before`; clears the archive too.
    pub fn clear_logs(&self) -> Result<i64, DbError> {
        self.transaction(|repo| {
            let conn = repo.lock();
            conn.execute(
                "DELETE FROM request_attempts WHERE request_id IN (SELECT id FROM request_logs)",
                [],
            )?;
            let changed = conn.execute("DELETE FROM request_logs", [])?;
            conn.execute("DELETE FROM request_logs_archive", [])?;
            Ok(changed as i64)
        })
    }

    pub fn recent_counts(&self, window_ms: i64) -> Result<RecentCounts, DbError> {
        let conn = self.lock();
        conn.query_row(
            "SELECT COUNT(*) AS requests,\n                COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors\n         FROM request_logs_all WHERE ts >= ?",
            params![now_ms() - window_ms],
            |row| {
                Ok(RecentCounts {
                    requests: col_i64(row, "requests"),
                    errors: col_i64(row, "errors"),
                })
            },
        )
        .map_err(DbError::from)
    }

    pub fn stats_overview(
        &self,
        window_ms: i64,
        bucket_ms: i64,
        active_requests: i64,
    ) -> Result<StatsOverview, DbError> {
        self.read_transaction(|repo| {
            repo.stats_overview_inner(window_ms, bucket_ms, active_requests)
        })
    }

    fn stats_overview_inner(
        &self,
        window_ms: i64,
        bucket_ms: i64,
        active_requests: i64,
    ) -> Result<StatsOverview, DbError> {
        let bucket = if bucket_ms > 0 { bucket_ms } else { 1 };
        let since = ((((now_ms() - window_ms) as f64) / (bucket as f64)).floor() as i64) * bucket;
        let conn = self.lock();
        let totals_row = conn.query_row(
            "SELECT COUNT(*) AS requests,\n                COALESCE(SUM(ok), 0) AS ok,\n                COALESCE(SUM(CASE WHEN stream = 1 THEN 1 ELSE 0 END), 0) AS streaming,\n                COALESCE(SUM(input_tokens), 0) AS tokens_in,\n                COALESCE(SUM(output_tokens), 0) AS tokens_out,\n                COALESCE(SUM(total_tokens), 0) AS tokens_total,\n                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,\n                COALESCE(SUM(cached_tokens), 0) AS cached_tokens,\n                COALESCE(AVG(latency_ms), 0) AS avg_latency,\n                COALESCE(AVG(ttfb_ms), 0) AS avg_ttfb\n         FROM request_logs_all WHERE ts >= ?",
            params![since],
            |row| {
                Ok((
                    col_i64(row, "requests"),
                    col_i64(row, "ok"),
                    col_i64(row, "streaming"),
                    col_i64(row, "tokens_in"),
                    col_i64(row, "tokens_out"),
                    col_i64(row, "tokens_total"),
                    col_i64(row, "reasoning_tokens"),
                    col_i64(row, "cached_tokens"),
                    col_f64(row, "avg_latency"),
                    col_f64(row, "avg_ttfb"),
                ))
            },
        )?;
        let (
            requests,
            ok,
            streaming,
            tokens_in,
            tokens_out,
            tokens_total,
            reasoning_tokens,
            cached_tokens,
            avg_latency,
            avg_ttfb,
        ) = totals_row;
        let percentile_row = conn.query_row(
            "SELECT\n           COALESCE(MAX(CASE WHEN rn = MIN(total - 1, CAST((total * 50 + 99) / 100 AS INTEGER) - 1) THEN latency_ms END), 0) AS p50,\n           COALESCE(MAX(CASE WHEN rn = MIN(total - 1, CAST((total * 95 + 99) / 100 AS INTEGER) - 1) THEN latency_ms END), 0) AS p95\n         FROM (\n           SELECT latency_ms,\n                  ROW_NUMBER() OVER (ORDER BY latency_ms ASC) - 1 AS rn,\n                  COUNT(*) OVER () AS total\n           FROM request_logs_all WHERE ts >= ? AND latency_ms IS NOT NULL\n         )",
            params![since],
            |row| {
                Ok((
                    col_i64(row, "p50"),
                    col_i64(row, "p95"),
                ))
            },
        )?;
        let (p50, p95) = percentile_row;

        let series = {
            let mut stmt = conn.prepare_cached(
                "SELECT CAST(ts / ? AS INTEGER) * ? AS bucket,\n                COUNT(*) AS requests,\n                COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors,\n                COALESCE(SUM(total_tokens), 0) AS tokens\n         FROM request_logs_all WHERE ts >= ? GROUP BY bucket ORDER BY bucket ASC",
            )?;
            let mapped = stmt.query_map(params![bucket, bucket, since], |row| {
                Ok(StatsSeriesPoint {
                    t: col_i64(row, "bucket"),
                    requests: col_i64(row, "requests"),
                    errors: col_i64(row, "errors"),
                    tokens: col_i64(row, "tokens"),
                })
            })?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            out
        };

        let by_model = {
            let mut stmt = conn.prepare_cached(
                "SELECT COALESCE(model, 'unknown') AS normalized_model, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens,\n                  COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors, COALESCE(AVG(latency_ms),0) AS avg_latency\n           FROM request_logs_all WHERE ts >= ? GROUP BY normalized_model ORDER BY requests DESC, normalized_model ASC LIMIT 12",
            )?;
            let mapped = stmt.query_map(params![since], |row| {
                Ok(StatsByModel {
                    model: col_string(row, "normalized_model"),
                    requests: col_i64(row, "requests"),
                    tokens: col_i64(row, "tokens"),
                    errors: col_i64(row, "errors"),
                    avg_latency_ms: col_f64(row, "avg_latency").round() as i64,
                })
            })?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            out
        };

        let by_provider = {
            let mut stmt = conn.prepare_cached(
                "SELECT COALESCE(provider_id, '') AS provider_id, COALESCE(MAX(provider_name), 'unknown') AS provider_name,\n                  COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors,\n                  COALESCE(AVG(latency_ms),0) AS avg_latency\n           FROM request_logs_all WHERE ts >= ? AND provider_id IS NOT NULL GROUP BY provider_id ORDER BY requests DESC, provider_id ASC LIMIT 12",
            )?;
            let mapped = stmt.query_map(params![since], |row| {
                Ok(StatsByProvider {
                    provider_id: col_string(row, "provider_id"),
                    provider_name: col_string(row, "provider_name"),
                    requests: col_i64(row, "requests"),
                    errors: col_i64(row, "errors"),
                    avg_latency_ms: col_f64(row, "avg_latency").round() as i64,
                })
            })?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            out
        };

        let by_surface = {
            let mut stmt = conn.prepare_cached(
                "SELECT surface, COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors\n           FROM request_logs_all WHERE ts >= ? GROUP BY surface",
            )?;
            let mapped = stmt.query_map(params![since], |row| {
                Ok(StatsBySurface {
                    surface: col_string(row, "surface"),
                    requests: col_i64(row, "requests"),
                    errors: col_i64(row, "errors"),
                })
            })?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            out
        };

        let by_key = {
            let mut stmt = conn.prepare_cached(
                "SELECT COALESCE(key_id, '') AS normalized_key_id, COALESCE(MAX(key_name), 'unknown') AS key_name, COUNT(*) AS requests,\n                  COALESCE(SUM(total_tokens),0) AS tokens\n           FROM request_logs_all WHERE ts >= ? GROUP BY normalized_key_id ORDER BY requests DESC, normalized_key_id ASC LIMIT 12",
            )?;
            let mapped = stmt.query_map(params![since], |row| {
                Ok(StatsByKey {
                    key_id: col_string(row, "normalized_key_id"),
                    key_name: col_string(row, "key_name"),
                    requests: col_i64(row, "requests"),
                    tokens: col_i64(row, "tokens"),
                })
            })?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            out
        };

        let by_status = {
            let mut stmt = conn.prepare_cached(
                "SELECT status, COUNT(*) AS requests FROM request_logs_all WHERE ts >= ? GROUP BY status ORDER BY requests DESC LIMIT 12",
            )?;
            let mapped = stmt.query_map(params![since], |row| {
                Ok(StatsByStatus {
                    status: col_i64(row, "status"),
                    requests: col_i64(row, "requests"),
                })
            })?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            out
        };

        let recent_errors = {
            let mut stmt = conn.prepare_cached(
                "SELECT ts, model, provider_name, status, error_code, error_message FROM request_logs_all\n           WHERE ts >= ? AND ok = 0 ORDER BY ts DESC LIMIT 10",
            )?;
            let mapped = stmt.query_map(params![since], |row| {
                Ok(StatsRecentError {
                    ts: col_i64(row, "ts"),
                    model: col_opt_string(row, "model"),
                    provider_name: col_opt_string(row, "provider_name"),
                    status: col_i64(row, "status"),
                    error_code: col_opt_string(row, "error_code"),
                    error_message: col_opt_string(row, "error_message"),
                })
            })?;
            let mut out = Vec::new();
            for row in mapped {
                out.push(row?);
            }
            out
        };

        let (requests_last_60s, errors_last_60s) = conn.query_row(
            "SELECT COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors\n         FROM request_logs_all WHERE ts >= ?",
            params![now_ms() - 60_000],
            |row| {
                Ok((
                    col_i64(row, "requests"),
                    col_i64(row, "errors"),
                ))
            },
        )?;

        let errors = requests - ok;
        Ok(StatsOverview {
            window_ms,
            totals: StatsTotals {
                requests,
                ok,
                errors,
                success_rate: if requests > 0 {
                    ok as f64 / requests as f64
                } else {
                    1.0
                },
                streaming,
                tokens_in,
                tokens_out,
                tokens_total,
                reasoning_tokens,
                cached_tokens,
                avg_latency_ms: avg_latency.round() as i64,
                p50_latency_ms: p50,
                p95_latency_ms: p95,
                avg_ttfb_ms: avg_ttfb.round() as i64,
            },
            active_requests,
            requests_last_60s,
            errors_last_60s,
            series,
            by_model,
            by_provider,
            by_surface,
            by_key,
            by_status,
            recent_errors,
        })
    }
}
