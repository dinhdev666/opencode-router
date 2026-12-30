//! Provider repository methods.

use crate::error::DbError;
use crate::repos::Repo;
use crate::rows::{col_bool, col_i64, col_opt_i64, col_opt_string, col_string};
use crate::types::{DeleteProviderResult, NewProvider, ProviderPatch};
use okr_core::crypto::uuid;
use okr_core::types::{now_ms, ProviderRow, ProviderStatus};
use okr_core::validation::truncate_chars;
use rusqlite::{params, OptionalExtension, Row};
use std::collections::BTreeMap;
use std::str::FromStr;

fn parse_string_map(raw: &str) -> BTreeMap<String, String> {
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(raw) else {
        return BTreeMap::new();
    };
    map.into_iter()
        .filter_map(|(key, value)| match value {
            serde_json::Value::String(text) => Some((key, text)),
            _ => None,
        })
        .collect()
}

pub(crate) fn map_provider(row: &Row<'_>) -> ProviderRow {
    ProviderRow {
        id: col_string(row, "id"),
        name: col_string(row, "name"),
        base_url: col_string(row, "base_url"),
        api_key: col_string(row, "api_key"),
        enabled: col_bool(row, "enabled"),
        priority: col_i64(row, "priority"),
        status: ProviderStatus::from_str(&col_string(row, "status"))
            .unwrap_or(ProviderStatus::Unknown),
        cooldown_until: col_opt_i64(row, "cooldown_until"),
        last_error: col_opt_string(row, "last_error"),
        last_checked_at: col_opt_i64(row, "last_checked_at"),
        last_latency_ms: col_opt_i64(row, "last_latency_ms"),
        success_count: col_i64(row, "success_count"),
        failure_count: col_i64(row, "failure_count"),
        created_at: col_i64(row, "created_at"),
        updated_at: col_i64(row, "updated_at"),
        headers: parse_string_map(&col_string(row, "headers")),
        model_aliases: parse_string_map(&col_string(row, "model_aliases")),
        max_concurrency: col_i64(row, "max_concurrency"),
        weight: col_i64(row, "weight"),
    }
}

impl Repo {
    pub fn list_providers(&self) -> Result<Vec<ProviderRow>, DbError> {
        let conn = self.lock();
        let mut stmt =
            conn.prepare_cached("SELECT * FROM providers ORDER BY priority ASC, created_at ASC")?;
        let mapped = stmt.query_map([], |row| Ok(map_provider(row)))?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_provider(&self, id: &str) -> Result<Option<ProviderRow>, DbError> {
        let conn = self.lock();
        let row = conn
            .query_row("SELECT * FROM providers WHERE id = ?", params![id], |row| {
                Ok(map_provider(row))
            })
            .optional()?;
        Ok(row)
    }

    pub fn create_provider(&self, input: &NewProvider) -> Result<ProviderRow, DbError> {
        let now = now_ms();
        let id = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .unwrap_or_else(uuid);
        let headers = serde_json::to_string(&input.headers.clone().unwrap_or_default())?;
        let aliases = serde_json::to_string(&input.model_aliases.clone().unwrap_or_default())?;
        {
            let conn = self.lock();
            conn.execute(
                "INSERT INTO providers (id, name, base_url, api_key, enabled, priority, status, created_at, updated_at,\n           headers, model_aliases, max_concurrency, weight)\n         VALUES (?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    input.name,
                    input.base_url,
                    input.api_key,
                    if input.enabled == Some(false) { 0 } else { 1 },
                    input.priority.unwrap_or(100),
                    now,
                    now,
                    headers,
                    aliases,
                    input.max_concurrency.unwrap_or(0),
                    input.weight.unwrap_or(1),
                ],
            )?;
        }
        self.get_provider(&id)?
            .ok_or_else(|| rusqlite::Error::QueryReturnedNoRows.into())
    }

    pub fn update_provider(
        &self,
        id: &str,
        patch: &ProviderPatch,
    ) -> Result<Option<ProviderRow>, DbError> {
        self.transaction(|repo| {
            let Some(current) = repo.get_provider(id)? else {
                return Ok(None);
            };
            let name = patch.name.clone().unwrap_or(current.name);
            let base_url = patch.base_url.clone().unwrap_or(current.base_url);
            let api_key = patch.api_key.clone().unwrap_or(current.api_key);
            let enabled = patch.enabled.unwrap_or(current.enabled);
            let priority = patch.priority.unwrap_or(current.priority);
            let status = patch.status.unwrap_or(current.status);
            let cooldown_until = match patch.cooldown_until {
                Some(value) => value,
                None => current.cooldown_until,
            };
            let last_error = match &patch.last_error {
                Some(value) => value.clone(),
                None => current.last_error,
            };
            let headers = serde_json::to_string(&patch.headers.clone().unwrap_or(current.headers))?;
            let aliases = serde_json::to_string(
                &patch.model_aliases.clone().unwrap_or(current.model_aliases),
            )?;
            let max_concurrency = patch.max_concurrency.unwrap_or(current.max_concurrency);
            let weight = patch.weight.unwrap_or(current.weight);
            let updated_at = now_ms();
            let conn = repo.lock();
            conn.execute(
                "UPDATE providers SET name=?, base_url=?, api_key=?, enabled=?, priority=?, status=?,\n           cooldown_until=?, last_error=?, updated_at=?, headers=?, model_aliases=?, max_concurrency=?, weight=?\n         WHERE id=?",
                params![
                    name,
                    base_url,
                    api_key,
                    if enabled { 1 } else { 0 },
                    priority,
                    status.as_str(),
                    cooldown_until,
                    last_error,
                    updated_at,
                    headers,
                    aliases,
                    max_concurrency,
                    weight,
                    id,
                ],
            )?;
            drop(conn);
            repo.get_provider(id)
        })
    }

    pub fn delete_provider(&self, id: &str) -> Result<bool, DbError> {
        let conn = self.lock();
        let changed = conn.execute("DELETE FROM providers WHERE id = ?", params![id])?;
        Ok(changed > 0)
    }

    /// Deletes a provider and its synced models; manual models keep existing with a
    /// cleared `provider_id`.
    pub fn delete_provider_with_models(&self, id: &str) -> Result<DeleteProviderResult, DbError> {
        self.transaction(|repo| {
            let models_removed = repo.delete_models_by_provider(id)?;
            let deleted = repo.delete_provider(id)?;
            Ok(DeleteProviderResult {
                deleted,
                models_removed,
            })
        })
    }

    /// Records an upstream success. Never erases a newer active cooldown. Returns true
    /// when the provider became healthy (a state transition).
    pub fn record_provider_success(&self, id: &str, latency_ms: i64) -> Result<bool, DbError> {
        let now = now_ms();
        let Some(before) = self.get_provider(id)? else {
            return Ok(false);
        };
        let was_healthy = before.status == ProviderStatus::Ok
            && before.cooldown_until.is_none_or(|until| until <= now);
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE providers SET\n           success_count = success_count + 1,\n           last_latency_ms = ?,\n           last_checked_at = ?,\n           updated_at = ?,\n           status = CASE WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN status ELSE 'ok' END,\n           cooldown_until = CASE WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN cooldown_until ELSE NULL END,\n           last_error = CASE WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN last_error ELSE NULL END\n         WHERE id=?",
                params![latency_ms, now, now, now, now, now, id],
            )?;
        }
        let row = self.get_provider(id)?;
        Ok(!was_healthy
            && row.is_some_and(|row| row.cooldown_until.is_none_or(|until| until <= now)))
    }

    /// Clears a lapsed cooldown only while the stored deadline is still lapsed.
    pub fn clear_lapsed_provider_cooldown(&self, id: &str, now_ms: i64) -> Result<bool, DbError> {
        let conn = self.lock();
        let changed = conn.execute(
            "UPDATE providers SET status='ok', cooldown_until=NULL, last_error=NULL, updated_at=?\n         WHERE id=? AND cooldown_until IS NOT NULL AND cooldown_until <= ?",
            params![now_ms, id, now_ms],
        )?;
        Ok(changed > 0)
    }

    /// Records an upstream failure with monotonic cooldown semantics.
    pub fn record_provider_failure(
        &self,
        id: &str,
        status: Option<i64>,
        error: &str,
        cooldown_ms: i64,
    ) -> Result<(), DbError> {
        let now = now_ms();
        let rate_limited = status == Some(429) || status.is_some_and(|code| code >= 500);
        let cool_down = match status {
            None => true,
            Some(code) => {
                matches!(code, 408 | 409 | 425 | 429 | 503 | 529)
                    || code >= 500
                    || (300..400).contains(&code)
            }
        };
        let next_cooldown = if cool_down {
            Some(now + cooldown_ms)
        } else {
            None
        };
        let status_text = if rate_limited { "cooldown" } else { "error" };
        let error_text = truncate_chars(error, 500);
        let conn = self.lock();
        if cool_down {
            conn.execute(
                "UPDATE providers SET status=?,\n             cooldown_until=CASE\n               WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN cooldown_until\n               ELSE ? END,\n             last_error=?, last_checked_at=?, failure_count=failure_count+1, updated_at=? WHERE id=?",
                params![status_text, now, next_cooldown, error_text, now, now, id],
            )?;
        } else {
            conn.execute(
                "UPDATE providers SET status=?,\n             cooldown_until=CASE\n               WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN cooldown_until\n               ELSE NULL END,\n             last_error=?, last_checked_at=?, failure_count=failure_count+1, updated_at=? WHERE id=?",
                params![status_text, now, error_text, now, now, id],
            )?;
        }
        Ok(())
    }
}
