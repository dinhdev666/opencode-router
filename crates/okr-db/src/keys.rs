//! API key repository methods.

use crate::error::DbError;
use crate::repos::Repo;
use crate::rows::{col_bool, col_i64, col_opt_i64, col_string};
use crate::types::{ApiKeyPatch, ApiKeyUsage, CreatedApiKey};
use okr_core::crypto::{generate_api_key, hash_api_key, uuid};
use okr_core::types::{now_ms, ApiKeyLimitsInput, ApiKeyRow};
use rusqlite::{params, OptionalExtension, Row};

fn parse_string_list(raw: &str) -> Vec<String> {
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(serde_json::Value::Array(items)) => items
            .into_iter()
            .filter_map(|entry| match entry {
                serde_json::Value::String(text) => Some(text),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn map_api_key(row: &Row<'_>) -> ApiKeyRow {
    ApiKeyRow {
        id: col_string(row, "id"),
        name: col_string(row, "name"),
        key_hash: col_string(row, "key_hash"),
        key_prefix: col_string(row, "key_prefix"),
        key_suffix: col_string(row, "key_suffix"),
        enabled: col_bool(row, "enabled"),
        request_count: col_i64(row, "request_count"),
        last_used_at: col_opt_i64(row, "last_used_at"),
        created_at: col_i64(row, "created_at"),
        revoked_at: col_opt_i64(row, "revoked_at"),
        rate_limit_rpm: col_i64(row, "rate_limit_rpm"),
        allowed_models: parse_string_list(&col_string(row, "allowed_models")),
        expires_at: col_opt_i64(row, "expires_at"),
        daily_request_limit: col_i64(row, "daily_request_limit"),
        daily_token_limit: col_i64(row, "daily_token_limit"),
        monthly_token_limit: col_i64(row, "monthly_token_limit"),
        allowed_cidrs: parse_string_list(&col_string(row, "allowed_cidrs")),
        allowed_surfaces: parse_string_list(&col_string(row, "allowed_surfaces")),
    }
}

fn key_prefix(plaintext: &str) -> String {
    plaintext.chars().take(8).collect()
}

fn key_suffix(plaintext: &str) -> String {
    let chars: Vec<char> = plaintext.chars().collect();
    let start = chars.len().saturating_sub(4);
    chars[start..].iter().collect()
}

impl Repo {
    pub fn list_api_keys(&self) -> Result<Vec<ApiKeyRow>, DbError> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("SELECT * FROM api_keys ORDER BY created_at DESC")?;
        let mapped = stmt.query_map([], |row| Ok(map_api_key(row)))?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_api_key(&self, id: &str) -> Result<Option<ApiKeyRow>, DbError> {
        let conn = self.lock();
        let row = conn
            .query_row("SELECT * FROM api_keys WHERE id = ?", params![id], |row| {
                Ok(map_api_key(row))
            })
            .optional()?;
        Ok(row)
    }

    pub fn find_api_key_by_plaintext(&self, plaintext: &str) -> Result<Option<ApiKeyRow>, DbError> {
        let conn = self.lock();
        let row = conn
            .query_row(
                "SELECT * FROM api_keys WHERE key_hash = ?",
                params![hash_api_key(plaintext)],
                |row| Ok(map_api_key(row)),
            )
            .optional()?;
        Ok(row)
    }

    /// Creates a key. Omitted limits default to unlimited / every model.
    pub fn create_api_key(
        &self,
        name: &str,
        limits: &ApiKeyLimitsInput,
    ) -> Result<CreatedApiKey, DbError> {
        let plaintext = generate_api_key();
        let id = uuid();
        let now = now_ms();
        let allowed_models = limits.allowed_models.clone().unwrap_or_default();
        let allowed_json = serde_json::to_string(&allowed_models)?;
        let allowed_cidrs = limits.allowed_cidrs.clone().unwrap_or_default();
        let allowed_cidrs_json = serde_json::to_string(&allowed_cidrs)?;
        let allowed_surfaces = limits.allowed_surfaces.clone().unwrap_or_default();
        let allowed_surfaces_json = serde_json::to_string(&allowed_surfaces)?;
        let expires_at = limits.expires_at.flatten();
        {
            let conn = self.lock();
            conn.execute(
                "INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count, created_at,\n           rate_limit_rpm, allowed_models, expires_at, daily_request_limit, daily_token_limit, monthly_token_limit,\n           allowed_cidrs, allowed_surfaces)\n         VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    id,
                    name,
                    hash_api_key(&plaintext),
                    key_prefix(&plaintext),
                    key_suffix(&plaintext),
                    now,
                    limits.rate_limit_rpm.unwrap_or(0),
                    allowed_json,
                    expires_at,
                    limits.daily_request_limit.unwrap_or(0),
                    limits.daily_token_limit.unwrap_or(0),
                    limits.monthly_token_limit.unwrap_or(0),
                    allowed_cidrs_json,
                    allowed_surfaces_json,
                ],
            )?;
        }
        let row = self
            .get_api_key(&id)?
            .ok_or_else(|| DbError::from(rusqlite::Error::QueryReturnedNoRows))?;
        Ok(CreatedApiKey { row, plaintext })
    }

    pub fn update_api_key(
        &self,
        id: &str,
        patch: &ApiKeyPatch,
    ) -> Result<Option<ApiKeyRow>, DbError> {
        self.transaction(|repo| {
            let Some(existing) = repo.get_api_key(id)? else {
                return Ok(None);
            };
            let name = patch.name.clone().unwrap_or(existing.name);
            let enabled = patch.enabled.unwrap_or(existing.enabled);
            let revoked_at = match patch.revoked {
                Some(true) => Some(now_ms()),
                Some(false) => None,
                None => existing.revoked_at,
            };
            let rate_limit_rpm = patch.rate_limit_rpm.unwrap_or(existing.rate_limit_rpm);
            let allowed_models = patch
                .allowed_models
                .clone()
                .unwrap_or(existing.allowed_models);
            let allowed_json = serde_json::to_string(&allowed_models)?;
            let expires_at = match patch.expires_at {
                Some(value) => value,
                None => existing.expires_at,
            };
            let daily_request_limit = patch
                .daily_request_limit
                .unwrap_or(existing.daily_request_limit);
            let daily_token_limit = patch
                .daily_token_limit
                .unwrap_or(existing.daily_token_limit);
            let monthly_token_limit = patch
                .monthly_token_limit
                .unwrap_or(existing.monthly_token_limit);
            let allowed_cidrs = patch
                .allowed_cidrs
                .clone()
                .unwrap_or(existing.allowed_cidrs);
            let allowed_surfaces = patch
                .allowed_surfaces
                .clone()
                .unwrap_or(existing.allowed_surfaces);
            let allowed_cidrs_json = serde_json::to_string(&allowed_cidrs)?;
            let allowed_surfaces_json = serde_json::to_string(&allowed_surfaces)?;
            let conn = repo.lock();
            conn.execute(
                "UPDATE api_keys SET name = ?, enabled = ?, revoked_at = ?, rate_limit_rpm = ?, allowed_models = ?, expires_at = ?,\n         daily_request_limit = ?, daily_token_limit = ?, monthly_token_limit = ?, allowed_cidrs = ?, allowed_surfaces = ?\n       WHERE id = ?",
                params![
                    name,
                    if enabled { 1 } else { 0 },
                    revoked_at,
                    rate_limit_rpm,
                    allowed_json,
                    expires_at,
                    daily_request_limit,
                    daily_token_limit,
                    monthly_token_limit,
                    allowed_cidrs_json,
                    allowed_surfaces_json,
                    id,
                ],
            )?;
            drop(conn);
            repo.get_api_key(id)
        })
    }

    /// Replaces the plaintext hash of an existing key (rotation); keeps id, counters,
    /// limits and audit trail. Returns null for unknown ids.
    pub fn rotate_api_key(&self, id: &str, plaintext: &str) -> Result<Option<ApiKeyRow>, DbError> {
        if self.get_api_key(id)?.is_none() {
            return Ok(None);
        }
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE api_keys SET key_hash = ?, key_prefix = ?, key_suffix = ? WHERE id = ?",
                params![
                    hash_api_key(plaintext),
                    key_prefix(plaintext),
                    key_suffix(plaintext),
                    id,
                ],
            )?;
        }
        self.get_api_key(id)
    }

    pub fn delete_api_key(&self, id: &str) -> Result<bool, DbError> {
        let conn = self.lock();
        let changed = conn.execute("DELETE FROM api_keys WHERE id = ?", params![id])?;
        conn.execute("DELETE FROM api_key_usage WHERE key_id = ?", params![id])?;
        Ok(changed > 0)
    }

    pub fn has_active_api_key(&self, now_ms: i64) -> Result<bool, DbError> {
        let conn = self.lock();
        let count = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM api_keys\n        WHERE enabled = 1 AND revoked_at IS NULL\n          AND (expires_at IS NULL OR expires_at > ?)) AS c",
            params![now_ms],
            |row| Ok(col_i64(row, "c")),
        )?;
        Ok(count > 0)
    }

    pub fn count_api_keys(&self) -> Result<i64, DbError> {
        let conn = self.lock();
        let count = conn.query_row("SELECT COUNT(*) AS c FROM api_keys", [], |row| {
            Ok(col_i64(row, "c"))
        })?;
        Ok(count)
    }

    pub fn count_active_api_keys(&self, now_ms: i64) -> Result<i64, DbError> {
        let conn = self.lock();
        let count = conn.query_row(
            "SELECT COUNT(*) AS c FROM api_keys\n        WHERE enabled = 1 AND revoked_at IS NULL\n          AND (expires_at IS NULL OR expires_at > ?)",
            params![now_ms],
            |row| Ok(col_i64(row, "c")),
        )?;
        Ok(count)
    }

    pub fn get_api_key_usage(&self, key_id: &str, period: &str) -> Result<ApiKeyUsage, DbError> {
        let conn = self.lock();
        let row = conn
            .query_row(
                "SELECT requests, tokens FROM api_key_usage WHERE key_id = ? AND period = ?",
                params![key_id, period],
                |row| {
                    Ok(ApiKeyUsage {
                        requests: col_i64(row, "requests"),
                        tokens: col_i64(row, "tokens"),
                    })
                },
            )
            .optional()?;
        Ok(row.unwrap_or_default())
    }

    /// Best-effort usage bookkeeping: a write-lock error is swallowed like the TS layer.
    pub fn touch_api_key(&self, id: &str) -> Result<(), DbError> {
        let outcome = (|| -> Result<(), DbError> {
            let conn = self.lock();
            conn.execute(
                "UPDATE api_keys SET last_used_at = ?, request_count = request_count + 1 WHERE id = ?",
                params![now_ms(), id],
            )?;
            Ok(())
        })();
        let _ = outcome;
        Ok(())
    }
}
