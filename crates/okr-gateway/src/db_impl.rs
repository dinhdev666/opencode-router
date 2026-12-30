//! `GatewayRepo` implementation backed by the real `okr-db` repository.

use crate::state::{ApiKeyUsage, GatewayRepo};
use okr_core::types::*;
use std::collections::BTreeMap;

fn db_err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

impl GatewayRepo for okr_db::Repo {
    fn all_settings(&self) -> Result<BTreeMap<String, String>, String> {
        okr_db::Repo::all_settings(self).map_err(db_err)
    }
    fn list_providers(&self) -> Result<Vec<ProviderRow>, String> {
        okr_db::Repo::list_providers(self).map_err(db_err)
    }
    fn get_provider(&self, id: &str) -> Result<Option<ProviderRow>, String> {
        okr_db::Repo::get_provider(self, id).map_err(db_err)
    }
    fn record_provider_success(&self, id: &str, latency_ms: i64) -> Result<bool, String> {
        okr_db::Repo::record_provider_success(self, id, latency_ms).map_err(db_err)
    }
    fn record_provider_failure(
        &self,
        id: &str,
        status: Option<i64>,
        error: &str,
        cooldown_ms: i64,
    ) -> Result<(), String> {
        okr_db::Repo::record_provider_failure(self, id, status, error, cooldown_ms).map_err(db_err)
    }
    fn list_models(&self) -> Result<Vec<ModelRow>, String> {
        okr_db::Repo::list_models(self).map_err(db_err)
    }
    fn get_model(&self, id: &str) -> Result<Option<ModelRow>, String> {
        okr_db::Repo::get_model(self, id).map_err(db_err)
    }
    fn has_enabled_model(&self) -> Result<bool, String> {
        okr_db::Repo::has_enabled_model(self).map_err(db_err)
    }
    fn find_api_key_by_plaintext(&self, plaintext: &str) -> Result<Option<ApiKeyRow>, String> {
        okr_db::Repo::find_api_key_by_plaintext(self, plaintext).map_err(db_err)
    }
    fn has_active_api_key(&self, now_ms: i64) -> Result<bool, String> {
        okr_db::Repo::has_active_api_key(self, now_ms).map_err(db_err)
    }
    fn touch_api_key(&self, id: &str) -> Result<(), String> {
        okr_db::Repo::touch_api_key(self, id).map_err(db_err)
    }
    fn get_api_key_usage(&self, key_id: &str, period: &str) -> Result<ApiKeyUsage, String> {
        let usage = okr_db::Repo::get_api_key_usage(self, key_id, period).map_err(db_err)?;
        Ok(ApiKeyUsage {
            requests: usage.requests,
            tokens: usage.tokens,
        })
    }
    fn insert_log(&self, entry: &RequestLogRow) -> Result<(), String> {
        okr_db::Repo::insert_log(self, entry).map_err(db_err)
    }
    fn insert_attempt(&self, entry: &AttemptRow) -> Result<(), String> {
        okr_db::Repo::insert_attempt(self, entry).map_err(db_err)
    }
}
