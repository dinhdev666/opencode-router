//! Learned model-owner and sticky session affinity with TTLs and bounded maps.

pub const MODEL_OWNER_AFFINITY_TTL_MS: i64 = 10 * 60 * 1000;
pub const MODEL_OWNER_AFFINITY_MAX_ENTRIES: usize = 500;
pub const STICKY_AFFINITY_TTL_MS: i64 = 5 * 60 * 1000;
pub const STICKY_AFFINITY_MAX_ENTRIES: usize = 1_000;

use crate::state::AffinityState;

fn lookup(entries: &mut Vec<(String, String, i64)>, key: &str, now: i64) -> Option<String> {
    let index = entries.iter().position(|(k, _, _)| k == key)?;
    if entries[index].2 <= now {
        entries.remove(index);
        return None;
    }
    Some(entries[index].1.clone())
}

fn remember(
    entries: &mut Vec<(String, String, i64)>,
    key: &str,
    provider_id: &str,
    expires_at: i64,
    max_entries: usize,
) {
    entries.retain(|(k, _, _)| k != key);
    entries.push((key.to_string(), provider_id.to_string(), expires_at));
    while entries.len() > max_entries {
        entries.remove(0);
    }
}

pub fn learned_model_owner(state: &AffinityState, model_id: &str, now: i64) -> Option<String> {
    let mut entries = state.model_owner.clone();
    lookup(&mut entries, model_id, now)
}

pub fn remember_model_owner(
    affinity: &mut AffinityState,
    model_id: &str,
    provider_id: &str,
    now: i64,
) {
    affinity
        .model_owner
        .retain(|(_, _, expires_at)| *expires_at > now);
    remember(
        &mut affinity.model_owner,
        model_id,
        provider_id,
        now + MODEL_OWNER_AFFINITY_TTL_MS,
        MODEL_OWNER_AFFINITY_MAX_ENTRIES,
    );
}

pub fn learned_sticky_provider(affinity: &AffinityState, key: &str, now: i64) -> Option<String> {
    let mut entries = affinity.sticky.clone();
    lookup(&mut entries, key, now)
}

pub fn remember_sticky_provider(
    affinity: &mut AffinityState,
    key: &str,
    provider_id: &str,
    now: i64,
) {
    remember(
        &mut affinity.sticky,
        key,
        provider_id,
        now + STICKY_AFFINITY_TTL_MS,
        STICKY_AFFINITY_MAX_ENTRIES,
    );
}

pub fn model_affinity_size(affinity: &mut AffinityState, now: i64) -> usize {
    affinity
        .model_owner
        .retain(|(_, _, expires_at)| *expires_at > now);
    affinity.model_owner.len()
}

/// Test seam: drops every learned affinity entry.
pub fn reset_model_affinity(affinity: &mut AffinityState) {
    affinity.model_owner.clear();
    affinity.sticky.clear();
}
