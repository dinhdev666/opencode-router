//! Optional exact-match response cache for buffered non-streaming proxy responses.

use bytes::Bytes;
use http::HeaderMap;
use okr_core::types::{ProviderRow, Usage};
use sha2::{Digest, Sha256};

#[derive(Clone)]
pub struct CachedResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Bytes,
    pub usage: Usage,
    pub provider: ProviderRow,
    pub expires_at: i64,
}

#[derive(Default)]
pub struct ResponseCache {
    entries: Vec<(String, CachedResponse)>,
}

impl ResponseCache {
    pub fn key(method: &str, path: &str, model: &str, body: &[u8]) -> String {
        let mut hasher = Sha256::new();
        hasher.update(method.as_bytes());
        hasher.update([0]);
        hasher.update(path.as_bytes());
        hasher.update([0]);
        hasher.update(model.as_bytes());
        hasher.update([0]);
        hasher.update(body);
        let digest = hasher.finalize();
        let mut out = String::with_capacity(digest.len() * 2);
        for byte in digest {
            use std::fmt::Write;
            let _ = write!(out, "{byte:02x}");
        }
        out
    }

    /// Returns a live entry and marks it most-recently used.
    pub fn get(&mut self, key: &str, now: i64) -> Option<CachedResponse> {
        let index = self.entries.iter().position(|(k, _)| k == key)?;
        if self.entries[index].1.expires_at <= now {
            self.entries.remove(index);
            return None;
        }
        let entry = self.entries.remove(index);
        let cloned = entry.1.clone();
        self.entries.push(entry);
        Some(cloned)
    }

    pub fn insert(&mut self, key: String, response: CachedResponse, max_entries: usize, now: i64) {
        self.entries
            .retain(|(k, entry)| k != &key && entry.expires_at > now);
        if max_entries == 0 {
            self.entries.clear();
            return;
        }
        self.entries.push((key, response));
        while self.entries.len() > max_entries {
            self.entries.remove(0);
        }
    }

    pub fn clear(&mut self) {
        self.entries.clear();
    }
}
