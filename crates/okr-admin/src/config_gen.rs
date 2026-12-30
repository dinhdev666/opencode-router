//! Process-level configuration generation counter (ported from src/admin/config-generation.ts).
//! A model sync captures the generation before probing upstream and re-checks it inside
//! its write transaction so delete/import wins over a stale probe.

use std::sync::atomic::{AtomicU64, Ordering};

static GENERATION: AtomicU64 = AtomicU64::new(0);

/** Marks a catalog-replacing mutation. Callers bump before the transaction starts. */
pub fn bump_config_generation() -> u64 {
    GENERATION.fetch_add(1, Ordering::SeqCst) + 1
}

pub fn current_config_generation() -> u64 {
    GENERATION.load(Ordering::SeqCst)
}
