//! Model repository methods.

use crate::error::DbError;
use crate::repos::Repo;
use crate::rows::{col_bool, col_i64, col_opt_i64, col_opt_string, col_string};
use crate::types::{ModelPatch, ModelUpsert, UpsertResult};
use okr_core::models::{parse_model_capabilities_strict, parse_model_reasoning_strict};
use okr_core::types::{now_ms, ModelRow, ModelSource};
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, OptionalExtension, Row};
use serde_json::Value as JsonValue;

fn parse_json_value(raw: Option<String>) -> Option<JsonValue> {
    let raw = raw?;
    if raw.is_empty() {
        return None;
    }
    serde_json::from_str(&raw).ok()
}

fn map_model(row: &Row<'_>) -> ModelRow {
    let capabilities_value = parse_json_value(col_opt_string(row, "capabilities"));
    let reasoning_value = parse_json_value(col_opt_string(row, "reasoning"));
    let capabilities =
        parse_model_capabilities_strict(capabilities_value.as_ref()).unwrap_or_default();
    let reasoning = parse_model_reasoning_strict(reasoning_value.as_ref()).unwrap_or_default();
    let source = if col_string(row, "source") == "sync" {
        ModelSource::Sync
    } else {
        ModelSource::Manual
    };
    ModelRow {
        id: col_string(row, "id"),
        name: col_string(row, "name"),
        provider_id: col_opt_string(row, "provider_id"),
        context_length: col_opt_i64(row, "context_length"),
        max_output_tokens: col_opt_i64(row, "max_output_tokens"),
        capabilities,
        reasoning,
        enabled: col_bool(row, "enabled"),
        source,
        created_at: col_i64(row, "created_at"),
        updated_at: col_i64(row, "updated_at"),
    }
}

impl Repo {
    pub fn list_models(&self) -> Result<Vec<ModelRow>, DbError> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("SELECT * FROM models ORDER BY id ASC")?;
        let mapped = stmt.query_map([], |row| Ok(map_model(row)))?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_model(&self, id: &str) -> Result<Option<ModelRow>, DbError> {
        let conn = self.lock();
        let row = conn
            .query_row("SELECT * FROM models WHERE id = ?", params![id], |row| {
                Ok(map_model(row))
            })
            .optional()?;
        Ok(row)
    }

    /// Inserts or updates a model. `known`: None = look up by id; Some(row) = use that row
    /// as the existing record (skips the read). Returns the row built from inputs.
    pub fn upsert_model(
        &self,
        input: &ModelUpsert,
        known: Option<&ModelRow>,
    ) -> Result<UpsertResult, DbError> {
        self.transaction(|repo| {
            let existing = match known {
                Some(row) => Some(row.clone()),
                None => repo.get_model(&input.id)?,
            };
            let now = now_ms();
            let Some(existing) = existing else {
            let capabilities = input.capabilities.clone().unwrap_or_default();
            let reasoning = input.reasoning.clone().unwrap_or_default();
            let row = ModelRow {
                id: input.id.clone(),
                name: input.name.clone().unwrap_or_else(|| input.id.clone()),
                provider_id: input.provider_id.clone().flatten(),
                context_length: input.context_length.flatten(),
                max_output_tokens: input.max_output_tokens.flatten(),
                capabilities,
                reasoning,
                enabled: input.enabled.unwrap_or(true),
                source: input.source.unwrap_or(ModelSource::Manual),
                created_at: now,
                updated_at: now,
            };
            let capabilities_json = serde_json::to_string(&row.capabilities)?;
            let reasoning_json = serde_json::to_string(&row.reasoning)?;
            let conn = repo.lock();
            conn.execute(
                "INSERT INTO models (id, name, provider_id, context_length, max_output_tokens, capabilities, reasoning, enabled, source, created_at, updated_at)\n           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                params![
                    row.id,
                    row.name,
                    row.provider_id,
                    row.context_length,
                    row.max_output_tokens,
                    capabilities_json,
                    reasoning_json,
                    if row.enabled { 1 } else { 0 },
                    row.source.as_str(),
                    row.created_at,
                    row.updated_at,
                ],
            )?;
            return Ok(UpsertResult { row, created: true });
            };
            let row = ModelRow {
            id: existing.id,
            name: input.name.clone().unwrap_or(existing.name),
            provider_id: match &input.provider_id {
                Some(value) => value.clone(),
                None => existing.provider_id,
            },
            context_length: match input.context_length {
                Some(value) => value,
                None => existing.context_length,
            },
            max_output_tokens: match input.max_output_tokens {
                Some(value) => value,
                None => existing.max_output_tokens,
            },
            capabilities: input.capabilities.clone().unwrap_or(existing.capabilities),
            reasoning: input.reasoning.clone().unwrap_or(existing.reasoning),
            enabled: input.enabled.unwrap_or(existing.enabled),
            source: input.source.unwrap_or(existing.source),
            created_at: existing.created_at,
            updated_at: now,
        };
        let capabilities_json = serde_json::to_string(&row.capabilities)?;
        let reasoning_json = serde_json::to_string(&row.reasoning)?;
            let conn = repo.lock();
            conn.execute(
                "UPDATE models SET name=?, provider_id=?, context_length=?, max_output_tokens=?, capabilities=?, reasoning=?,\n           enabled=?, source=?, updated_at=? WHERE id=?",
                params![
                    row.name,
                    row.provider_id,
                    row.context_length,
                    row.max_output_tokens,
                    capabilities_json,
                    reasoning_json,
                    if row.enabled { 1 } else { 0 },
                    row.source.as_str(),
                    row.updated_at,
                    row.id,
                ],
            )?;
            drop(conn);
            Ok(UpsertResult {
                row,
                created: false,
            })
        })
    }

    pub fn update_model(&self, id: &str, patch: &ModelPatch) -> Result<Option<ModelRow>, DbError> {
        self.transaction(|repo| {
            let Some(existing) = repo.get_model(id)? else {
                return Ok(None);
            };
            let name = patch.name.clone().unwrap_or(existing.name);
            let enabled = patch.enabled.unwrap_or(existing.enabled);
            let context_length = match patch.context_length {
                Some(value) => value,
                None => existing.context_length,
            };
            let max_output_tokens = match patch.max_output_tokens {
                Some(value) => value,
                None => existing.max_output_tokens,
            };
            let capabilities = patch.capabilities.clone().unwrap_or(existing.capabilities);
            let reasoning = patch.reasoning.clone().unwrap_or(existing.reasoning);
            let capabilities_json = serde_json::to_string(&capabilities)?;
            let reasoning_json = serde_json::to_string(&reasoning)?;
            let updated_at = now_ms();
            let conn = repo.lock();
            conn.execute(
                "UPDATE models SET name=?, enabled=?, context_length=?, max_output_tokens=?, capabilities=?, reasoning=?,\n           updated_at=? WHERE id=?",
                params![
                    name,
                    if enabled { 1 } else { 0 },
                    context_length,
                    max_output_tokens,
                    capabilities_json,
                    reasoning_json,
                    updated_at,
                    id,
                ],
            )?;
            drop(conn);
            repo.get_model(id)
        })
    }

    pub fn delete_model(&self, id: &str) -> Result<bool, DbError> {
        let conn = self.lock();
        let changed = conn.execute("DELETE FROM models WHERE id = ?", params![id])?;
        Ok(changed > 0)
    }

    pub fn delete_all_models(&self) -> Result<i64, DbError> {
        let conn = self.lock();
        let changed = conn.execute("DELETE FROM models", [])?;
        Ok(changed as i64)
    }

    pub fn enabled_model_ids(&self) -> Result<Vec<String>, DbError> {
        let conn = self.lock();
        let mut stmt = conn.prepare_cached("SELECT id FROM models WHERE enabled = 1")?;
        let mapped = stmt.query_map([], |row| Ok(col_string(row, "id")))?;
        let mut out = Vec::new();
        for row in mapped {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn has_enabled_model(&self) -> Result<bool, DbError> {
        let conn = self.lock();
        let count = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM models WHERE enabled = 1) AS c",
            [],
            |row| Ok(col_i64(row, "c")),
        )?;
        Ok(count > 0)
    }

    pub fn count_enabled_models(&self) -> Result<i64, DbError> {
        let conn = self.lock();
        let count = conn.query_row(
            "SELECT COUNT(*) AS c FROM models WHERE enabled = 1",
            [],
            |row| Ok(col_i64(row, "c")),
        )?;
        Ok(count)
    }

    pub fn count_models(&self) -> Result<i64, DbError> {
        let conn = self.lock();
        let count = conn.query_row("SELECT COUNT(*) AS c FROM models", [], |row| {
            Ok(col_i64(row, "c"))
        })?;
        Ok(count)
    }

    pub fn set_models_enabled(&self, ids: &[String], enabled: bool) -> Result<i64, DbError> {
        if ids.is_empty() {
            return Ok(0);
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let sql =
            format!("UPDATE models SET enabled = ?, updated_at = ? WHERE id IN ({placeholders})");
        self.transaction(|repo| {
            let conn = repo.lock();
            let mut values: Vec<Value> = vec![
                Value::Integer(if enabled { 1 } else { 0 }),
                Value::Integer(now_ms()),
            ];
            for id in ids {
                values.push(Value::Text(id.clone()));
            }
            let changed = conn.execute(&sql, params_from_iter(values))?;
            Ok(changed as i64)
        })
    }

    pub fn delete_models(&self, ids: &[String]) -> Result<i64, DbError> {
        if ids.is_empty() {
            return Ok(0);
        }
        let placeholders = vec!["?"; ids.len()].join(",");
        let sql = format!("DELETE FROM models WHERE id IN ({placeholders})");
        self.transaction(|repo| {
            let conn = repo.lock();
            let values: Vec<Value> = ids.iter().map(|id| Value::Text(id.clone())).collect();
            let changed = conn.execute(&sql, params_from_iter(values))?;
            Ok(changed as i64)
        })
    }

    /// Removes a provider's synced models; manual rows survive with cleared provider_id.
    pub fn delete_models_by_provider(&self, provider_id: &str) -> Result<i64, DbError> {
        let conn = self.lock();
        let changed = conn.execute(
            "DELETE FROM models WHERE provider_id = ? AND source = 'sync'",
            params![provider_id],
        )?;
        conn.execute(
            "UPDATE models SET provider_id = NULL, updated_at = ? WHERE provider_id = ? AND source = 'manual'",
            params![now_ms(), provider_id],
        )?;
        Ok(changed as i64)
    }
}
