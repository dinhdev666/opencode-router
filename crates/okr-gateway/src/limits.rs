//! Per-provider in-flight concurrency bulkhead.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

#[derive(Debug, Default)]
pub struct ProviderSlots {
    active: Arc<Mutex<HashMap<String, usize>>>,
}

pub struct SlotGuard {
    slots: Arc<Mutex<HashMap<String, usize>>>,
    provider_id: Option<String>,
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        if let Some(id) = self.provider_id.take() {
            if let Ok(mut active) = self.slots.lock() {
                let next = active.get(&id).copied().unwrap_or(1).saturating_sub(1);
                if next == 0 {
                    active.remove(&id);
                } else {
                    active.insert(id, next);
                }
            }
        }
    }
}

impl ProviderSlots {
    /// Returns None when the provider is at its concurrency limit. `max_concurrency <= 0`
    /// means unlimited and returns a no-op guard.
    pub fn acquire(&self, provider_id: &str, max_concurrency: i64) -> Option<SlotGuard> {
        if max_concurrency <= 0 {
            return Some(SlotGuard {
                slots: self.active.clone(),
                provider_id: None,
            });
        }
        let mut active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        let current = active.get(provider_id).copied().unwrap_or(0);
        if current as i64 >= max_concurrency {
            return None;
        }
        active.insert(provider_id.to_string(), current + 1);
        Some(SlotGuard {
            slots: self.active.clone(),
            provider_id: Some(provider_id.to_string()),
        })
    }

    pub fn active(&self, provider_id: Option<&str>) -> usize {
        let active = self.active.lock().unwrap_or_else(|e| e.into_inner());
        match provider_id {
            Some(id) => active.get(id).copied().unwrap_or(0),
            None => active.values().sum(),
        }
    }

    pub fn reset(&self) {
        self.active
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
    }
}
