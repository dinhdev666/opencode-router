//! Background maintenance for the admin layer (ported from src/admin/scheduler.ts).
//! - syncs every enabled provider's models on the model_sync_interval_ms cadence when
//!   auto_sync_models is enabled (off by default);
//! - probes providers whose cooldown expired and clears it on success (rotating cursor,
//!   at most 3 probes per tick, monotonic failed-probe retry floor);
//! - purges expired dashboard sessions every 10 minutes.
//!   All callbacks are guarded so nothing throws out of a task; stop() halts cleanly.

use okr_core::types::{now_ms, ProviderStatus};
use serde::Serialize;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::events::ProviderEvent;
use crate::sync::{probe_and_record, record_probe_success, sync_all_enabled_providers};
use crate::AdminState;

const DEFAULT_SYNC_INTERVAL_MS: i64 = 10_800_000;
const MIN_SYNC_INTERVAL_MS: i64 = 30_000;
const TICK_MS: u64 = 30_000;
const SESSION_PURGE_MS: u64 = 10 * 60 * 1000;
const INITIAL_SYNC_DELAY_MS: u64 = 5_000;
const COOLDOWN_PROBES_PER_TICK: usize = 3;
const COOLDOWN_PROBE_TIMEOUT_MS: i64 = 5_000;
const COOLDOWN_PROBE_RETRY_MS: i64 = 5 * 60 * 1000;

#[derive(Default)]
pub struct SchedulerRuntime {
    pub running: bool,
    pub started_at: i64,
    pub last_sync_at: Option<i64>,
    pub last_sync_error: Option<String>,
    pub last_recovery_at: Option<i64>,
    pub last_backup_at: Option<i64>,
    pub last_backup_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(Default)]
pub struct SchedulerStatus {
    pub running: bool,
    pub last_sync_at: Option<i64>,
    pub last_sync_error: Option<String>,
    pub next_sync_in_ms: Option<i64>,
    pub last_recovery_at: Option<i64>,
    pub last_backup_at: Option<i64>,
    pub last_backup_error: Option<String>,
}

pub fn reset_scheduler_status(state: &AdminState) {
    *state.scheduler.lock().unwrap_or_else(|e| e.into_inner()) = SchedulerRuntime::default();
}

pub fn get_scheduler_status(state: &AdminState) -> SchedulerStatus {
    let configured = state
        .repo
        .get_int("model_sync_interval_ms", DEFAULT_SYNC_INTERVAL_MS)
        .unwrap_or(DEFAULT_SYNC_INTERVAL_MS);
    let interval_ms = configured.max(MIN_SYNC_INTERVAL_MS);
    let auto_sync = state.repo.get_bool("auto_sync_models").unwrap_or(false);
    let runtime = state.scheduler.lock().unwrap_or_else(|e| e.into_inner());
    let mut next_sync_in_ms = None;
    if runtime.running && auto_sync {
        let base = runtime.last_sync_at.unwrap_or(runtime.started_at);
        let next_at = base
            + if runtime.last_sync_at.is_none() {
                INITIAL_SYNC_DELAY_MS as i64
            } else {
                interval_ms
            };
        next_sync_in_ms = Some((next_at - now_ms()).max(0));
    }
    SchedulerStatus {
        running: runtime.running,
        last_sync_at: runtime.last_sync_at,
        last_sync_error: runtime.last_sync_error.clone(),
        next_sync_in_ms,
        last_recovery_at: runtime.last_recovery_at,
        last_backup_at: runtime.last_backup_at,
        last_backup_error: runtime.last_backup_error.clone(),
    }
}

struct FlagGuard(Arc<AtomicBool>);
impl Drop for FlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

async fn maybe_sync(
    state: &AdminState,
    last_sync_at: Arc<AtomicI64>,
    syncing: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
) {
    if stopped.load(Ordering::SeqCst) || syncing.load(Ordering::SeqCst) {
        return;
    }
    if !state.repo.get_bool("auto_sync_models").unwrap_or(false) {
        return;
    }
    let configured = state
        .repo
        .get_int("model_sync_interval_ms", DEFAULT_SYNC_INTERVAL_MS)
        .unwrap_or(DEFAULT_SYNC_INTERVAL_MS);
    let interval_ms = configured.max(MIN_SYNC_INTERVAL_MS);
    let now = now_ms();
    let last = last_sync_at.load(Ordering::SeqCst);
    if now - last < interval_ms {
        return;
    }
    let providers = match state.repo.list_providers() {
        Ok(providers) => providers,
        Err(error) => {
            tracing::warn!(error = %error, "scheduled model sync failed");
            state
                .scheduler
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .last_sync_error = Some(error.to_string());
            return;
        }
    };
    if providers.iter().all(|p| !p.enabled) {
        return;
    }
    if syncing.swap(true, Ordering::SeqCst) {
        return;
    }
    let _guard = FlagGuard(syncing);
    last_sync_at.store(now, Ordering::SeqCst);
    {
        let mut runtime = state.scheduler.lock().unwrap_or_else(|e| e.into_inner());
        runtime.last_sync_at = Some(now);
    }
    match sync_all_enabled_providers(state, None).await {
        Ok(result) => {
            let failed: Vec<_> = result.providers.iter().filter(|o| !o.ok).collect();
            let last_error = if failed.is_empty() {
                None
            } else {
                let joined = failed
                    .iter()
                    .map(|o| {
                        format!(
                            "{}: {}",
                            o.provider_name,
                            o.error
                                .clone()
                                .or_else(|| o.warning.clone())
                                .unwrap_or_else(|| "sync failed".to_string())
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                Some(joined.chars().take(1_000).collect::<String>())
            };
            state
                .scheduler
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .last_sync_error = last_error;
            tracing::info!(
                providers = result.providers.len(),
                failed = failed.len(),
                added = result.base.added,
                updated = result.base.updated,
                removed = result.base.removed,
                total = result.base.total,
                "auto-synced provider models"
            );
        }
        Err(error) => {
            state
                .scheduler
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .last_sync_error = Some(error.message.clone());
            tracing::warn!(error = %error.message, "scheduled model sync failed");
        }
    }
}

async fn maybe_backup(state: &AdminState, backing_up: Arc<AtomicBool>, stopped: Arc<AtomicBool>) {
    if stopped.load(Ordering::SeqCst)
        || backing_up.load(Ordering::SeqCst)
        || !state.repo.get_bool("auto_backup_enabled").unwrap_or(false)
    {
        return;
    }
    let interval_ms = state
        .repo
        .get_int("backup_interval_ms", 86_400_000)
        .unwrap_or(86_400_000)
        .clamp(60_000, 2_592_000_000);
    let now = now_ms();
    let due = state
        .scheduler
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .last_backup_at
        .map(|last| now - last >= interval_ms)
        .unwrap_or(true);
    if !due || backing_up.swap(true, Ordering::SeqCst) {
        return;
    }
    let _guard = FlagGuard(backing_up);
    let keep = state
        .repo
        .get_int("backup_keep", 14)
        .unwrap_or(14)
        .clamp(1, 100) as usize;
    let db_path = PathBuf::from(&state.config.db_path);
    let data_dir = PathBuf::from(&state.config.data_dir);
    let result = tokio::task::spawn_blocking(move || {
        okr_db::backup_database(&db_path, &data_dir, now, keep)
    })
    .await;
    let (last_error, detail) = match result {
        Ok(Ok(info)) => {
            let detail = format!("path={} sizeBytes={}", info.path, info.size_bytes);
            tracing::info!(backup = %info.path, size_bytes = info.size_bytes, "scheduled database backup completed");
            (None, Some(detail))
        }
        Ok(Err(error)) => {
            let message: String = error.to_string().chars().take(500).collect();
            tracing::warn!(error = %message, "scheduled database backup failed");
            (
                Some(message.clone()),
                Some(format!("failed error={message}")),
            )
        }
        Err(error) => {
            let message: String = format!("backup task failed: {error}")
                .chars()
                .take(500)
                .collect();
            tracing::warn!(error = %message, "scheduled database backup failed");
            (
                Some(message.clone()),
                Some(format!("failed error={message}")),
            )
        }
    };
    {
        let mut runtime = state.scheduler.lock().unwrap_or_else(|e| e.into_inner());
        runtime.last_backup_at = Some(now);
        runtime.last_backup_error = last_error.clone();
    }
    if let Some(detail) = detail {
        if let Err(error) =
            state
                .repo
                .audit("system", "settings.backup", Some("auto"), Some(&detail))
        {
            tracing::warn!(error = %error, "failed to write backup audit entry");
        }
    }
}

/** Runs one backup tick immediately. Used by tests and manual maintenance hooks. */
#[doc(hidden)]
pub async fn run_backup_tick(state: &AdminState) {
    maybe_backup(
        state,
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
    )
    .await;
}

async fn maybe_recover_cooldowns(
    state: &AdminState,
    probed_this_round: Arc<Mutex<HashSet<String>>>,
    recovering: Arc<AtomicBool>,
    stopped: Arc<AtomicBool>,
) {
    if stopped.load(Ordering::SeqCst) || recovering.load(Ordering::SeqCst) {
        return;
    }
    let now = now_ms();
    let cooled: Vec<_> = match state.repo.list_providers() {
        Ok(providers) => providers
            .into_iter()
            .filter(|p| p.enabled && p.cooldown_until.map(|until| until <= now).unwrap_or(false))
            .collect(),
        Err(error) => {
            tracing::warn!(error = %error, "cooldown recovery sweep failed");
            return;
        }
    };
    if cooled.is_empty() {
        probed_this_round
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        return;
    }
    let batch = {
        let mut probed = probed_this_round.lock().unwrap_or_else(|e| e.into_inner());
        let remaining: Vec<_> = cooled
            .iter()
            .filter(|p| !probed.contains(&p.id))
            .cloned()
            .collect();
        if remaining.is_empty() {
            probed.clear();
            cooled
                .iter()
                .take(COOLDOWN_PROBES_PER_TICK)
                .cloned()
                .collect::<Vec<_>>()
        } else {
            remaining
                .into_iter()
                .take(COOLDOWN_PROBES_PER_TICK)
                .collect::<Vec<_>>()
        }
    };
    for provider in &batch {
        probed_this_round
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(provider.id.clone());
    }
    if recovering.swap(true, Ordering::SeqCst) {
        return;
    }
    let _guard = FlagGuard(recovering);
    for provider in batch {
        if stopped.load(Ordering::SeqCst) {
            return;
        }
        let configured = state
            .repo
            .get_int("provider_cooldown_ms", 60_000)
            .unwrap_or(60_000);
        let cooldown_ms = configured.max(COOLDOWN_PROBE_RETRY_MS);
        let probe = probe_and_record(
            state,
            &provider,
            cooldown_ms,
            Some(COOLDOWN_PROBE_TIMEOUT_MS),
            None,
            &|detail, _probe| {
                tracing::warn!(provider_id = %provider.id, detail, "cooldown recovery probe failed");
            },
        )
        .await;
        match probe {
            Ok(probe) if probe.ok => {
                let cleared = state
                    .repo
                    .clear_lapsed_provider_cooldown(&provider.id, now_ms())
                    .unwrap_or(false);
                if let Err(error) =
                    record_probe_success(state, &provider.id, probe.latency_ms, probe.status)
                {
                    tracing::warn!(provider_id = %provider.id, error = %error.message, "failed to record recovered provider health");
                }
                if !cleared {
                    continue;
                }
                state.events.emit_provider(&ProviderEvent {
                    provider_id: provider.id.clone(),
                    state: "ok".to_string(),
                    status: Some(probe.status),
                    message: None,
                    ts: now_ms(),
                });
                state
                    .scheduler
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .last_recovery_at = Some(now_ms());
                tracing::info!(provider_id = %provider.id, latency_ms = probe.latency_ms, "provider recovered from cooldown");
            }
            Ok(_) => {}
            Err(error) => {
                tracing::warn!(provider_id = %provider.id, detail = %error.message, "cooldown recovery probe failed");
            }
        }
    }
}

/** Runs one cooldown-recovery sweep immediately. Used by tests and maintenance hooks. */
#[doc(hidden)]
pub async fn recover_cooldowns_once(state: &AdminState) {
    maybe_recover_cooldowns(
        state,
        Arc::new(Mutex::new(HashSet::new())),
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
    )
    .await;
}

pub struct SchedulerHandle {
    stop: Arc<AtomicBool>,
    handles: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl SchedulerHandle {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        for handle in self
            .handles
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .drain(..)
        {
            handle.abort();
        }
    }
}

impl Drop for SchedulerHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

pub fn start_scheduler(state: &AdminState) -> SchedulerHandle {
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut runtime = state.scheduler.lock().unwrap_or_else(|e| e.into_inner());
        *runtime = SchedulerRuntime {
            running: true,
            started_at: now_ms(),
            last_sync_at: None,
            last_sync_error: None,
            last_recovery_at: None,
            last_backup_at: None,
            last_backup_error: None,
        };
    }
    let last_sync_at = Arc::new(AtomicI64::new(0));
    let syncing = Arc::new(AtomicBool::new(false));
    let backing_up = Arc::new(AtomicBool::new(false));
    let recovering = Arc::new(AtomicBool::new(false));
    let probed_this_round = Arc::new(Mutex::new(HashSet::new()));
    let mut handles = Vec::new();

    {
        let state = state.clone();
        let stop = stop.clone();
        let last_sync_at = last_sync_at.clone();
        let syncing = syncing.clone();
        let backing_up = backing_up.clone();
        let recovering = recovering.clone();
        let probed_this_round = probed_this_round.clone();
        handles.push(tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(INITIAL_SYNC_DELAY_MS)).await;
            if stop.load(Ordering::SeqCst) {
                return;
            }
            maybe_sync(&state, last_sync_at.clone(), syncing.clone(), stop.clone()).await;
            maybe_backup(&state, backing_up.clone(), stop.clone()).await;
            maybe_recover_cooldowns(
                &state,
                probed_this_round.clone(),
                recovering.clone(),
                stop.clone(),
            )
            .await;
            loop {
                tokio::time::sleep(Duration::from_millis(TICK_MS)).await;
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                maybe_sync(&state, last_sync_at.clone(), syncing.clone(), stop.clone()).await;
                maybe_backup(&state, backing_up.clone(), stop.clone()).await;
                maybe_recover_cooldowns(
                    &state,
                    probed_this_round.clone(),
                    recovering.clone(),
                    stop.clone(),
                )
                .await;
            }
        }));
    }
    {
        let state = state.clone();
        let stop = stop.clone();
        handles.push(tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(SESSION_PURGE_MS)).await;
                if stop.load(Ordering::SeqCst) {
                    break;
                }
                if let Err(error) = state.repo.purge_expired_sessions() {
                    tracing::warn!(error = %error, "session purge failed");
                }
            }
        }));
    }

    SchedulerHandle {
        stop,
        handles: Mutex::new(handles),
    }
}

#[allow(dead_code)]
fn _unused(_: ProviderStatus) {}
