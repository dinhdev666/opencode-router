//! Log retention scheduling (ported from src/core/retention.ts).
//! Sweeps once at boot and then every local midnight, recomputing the delay each run.

use chrono::{Local, TimeZone};
use okr_core::types::now_ms;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use crate::seed::prune_logs;
use crate::AdminState;

/** Milliseconds from now until the next local 00:00 (at least 1ms). */
pub fn ms_until_next_local_midnight(now: i64) -> i64 {
    let Some(dt) = Local.timestamp_millis_opt(now).single() else {
        return 1;
    };
    let date = dt
        .date_naive()
        .succ_opt()
        .unwrap_or_else(|| dt.date_naive());
    let next = date
        .and_hms_opt(0, 0, 0)
        .and_then(|naive| Local.from_local_datetime(&naive).earliest())
        .map(|d| d.timestamp_millis())
        .unwrap_or_else(|| {
            // Fallback: local timezone offset from this instant.
            let offset = dt.offset().local_minus_utc() as i64 * 1000;
            let local_ms = now + offset;
            let day_ms = 24 * 60 * 60 * 1000;

            ((local_ms / day_ms) + 1) * day_ms - offset
        });
    (next - now).max(1)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WalCheckpointOutcome {
    Truncated,
    Busy,
    Skipped,
    Failed,
}

impl WalCheckpointOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            WalCheckpointOutcome::Truncated => "truncated",
            WalCheckpointOutcome::Busy => "busy",
            WalCheckpointOutcome::Skipped => "skipped",
            WalCheckpointOutcome::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct WalCheckpointResult {
    pub outcome: WalCheckpointOutcome,
    pub wal_frames: Option<i64>,
    pub checkpointed_frames: Option<i64>,
}

/** Post-sweep PRAGMA wal_checkpoint(TRUNCATE); best effort, never throws. */
pub fn checkpoint_wal(state: &AdminState) -> WalCheckpointResult {
    match state.repo.wal_checkpoint_truncate() {
        Ok(result) => WalCheckpointResult {
            outcome: if result.busy == 0 {
                WalCheckpointOutcome::Truncated
            } else {
                WalCheckpointOutcome::Busy
            },
            wal_frames: Some(result.log),
            checkpointed_frames: Some(result.checkpointed),
        },
        Err(error) => {
            tracing::warn!(error = %error, "wal checkpoint failed");
            WalCheckpointResult {
                outcome: WalCheckpointOutcome::Failed,
                wal_frames: None,
                checkpointed_frames: None,
            }
        }
    }
}

/** Runs one retention sweep followed by a WAL checkpoint. Never throws. */
pub fn sweep_retention(state: &AdminState) -> i64 {
    let removed = match prune_logs(state) {
        Ok(removed) => removed,
        Err(error) => {
            tracing::warn!(error = %error.message, "log pruning failed");
            return 0;
        }
    };
    if let Err(error) = state.repo.optimize() {
        tracing::warn!(error = %error, "sqlite optimize failed");
    }
    let checkpoint = checkpoint_wal(state);
    tracing::info!(
        removed,
        wal_checkpoint = checkpoint.outcome.as_str(),
        wal_frames = checkpoint.wal_frames,
        "retention sweep complete"
    );
    removed
}

pub struct RetentionSweeper {
    stop: Arc<AtomicBool>,
    handle: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl RetentionSweeper {
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(handle) = self.handle.lock().unwrap_or_else(|e| e.into_inner()).take() {
            handle.abort();
        }
    }
}

impl Drop for RetentionSweeper {
    fn drop(&mut self) {
        self.stop();
    }
}

/**
 * Schedules the retention sweep for the next local midnight and re-arms after every run.
 * The task sleeps until the deadline (tokio tasks do not keep the process alive).
 */
pub fn start_retention_sweeper(
    state: AdminState,
    on_sweep: Option<Arc<dyn Fn(i64) + Send + Sync>>,
) -> RetentionSweeper {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_task = stop.clone();
    let handle = tokio::spawn(async move {
        loop {
            let delay = ms_until_next_local_midnight(now_ms()).max(1) as u64;
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            if stop_task.load(Ordering::SeqCst) {
                break;
            }
            let removed = sweep_retention(&state);
            if let Some(cb) = &on_sweep {
                cb(removed);
            }
            if stop_task.load(Ordering::SeqCst) {
                break;
            }
        }
    });
    RetentionSweeper {
        stop,
        handle: Mutex::new(Some(handle)),
    }
}
