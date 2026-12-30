//! In-memory auth-failure and per-key rate-limit token buckets.

pub const AUTH_FAILURE_BUCKET_CAPACITY: usize = 20;
pub const AUTH_FAILURE_REFILL_MS: i64 = 1_000;
pub const MAX_TRACKED_IPS: usize = 4_096;
const PRUNE_SCAN_BUDGET: usize = 16;
const EVICT_SCAN_BUDGET: usize = 16;

pub const MAX_RATE_LIMIT_RPM: i64 = 100_000;
pub const MAX_TRACKED_KEY_BUCKETS: usize = 10_000;
const KEY_SWEEP_BUDGET: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ThrottleVerdict {
    Allowed,
    Denied { retry_after_seconds: i64 },
}

#[derive(Debug, Clone, Copy, Default)]
struct IpBucket {
    tokens: f64,
    updated_at: i64,
}

/// Preserves JS Map insertion order so sweeps/evictions are deterministic.
#[derive(Debug)]
pub struct IpFailureThrottle {
    buckets: Vec<(String, IpBucket)>,
    capacity: usize,
    refill_ms: i64,
    now_fn: fn() -> i64,
}

impl Default for IpFailureThrottle {
    fn default() -> Self {
        Self::new(
            AUTH_FAILURE_BUCKET_CAPACITY,
            AUTH_FAILURE_REFILL_MS,
            okr_core::types::now_ms,
        )
    }
}

impl IpFailureThrottle {
    pub fn new(capacity: usize, refill_ms: i64, now_fn: fn() -> i64) -> Self {
        Self {
            buckets: Vec::new(),
            capacity: capacity.max(1),
            refill_ms: refill_ms.max(1),
            now_fn,
        }
    }

    pub fn reset(&mut self) {
        self.buckets.clear();
    }

    pub fn size(&self) -> usize {
        self.buckets.len()
    }

    fn position(&self, key: &str) -> Option<usize> {
        self.buckets.iter().position(|(k, _)| k == key)
    }

    fn set(&mut self, key: &str, bucket: IpBucket) {
        match self.position(key) {
            Some(index) => self.buckets[index].1 = bucket,
            None => self.buckets.push((key.to_string(), bucket)),
        }
    }

    pub fn consume(&mut self, key: &str) -> ThrottleVerdict {
        let now = (self.now_fn)();
        let mut bucket = self
            .position(key)
            .map(|i| self.buckets[i].1)
            .unwrap_or(IpBucket {
                tokens: self.capacity as f64,
                updated_at: now,
            });
        let elapsed = (now - bucket.updated_at).max(0);
        bucket.tokens =
            (bucket.tokens + elapsed as f64 / self.refill_ms as f64).min(self.capacity as f64);
        bucket.updated_at = now;
        if bucket.tokens < 1.0 {
            self.set(key, bucket);
            self.prune(now);
            let seconds = (((1.0 - bucket.tokens) * self.refill_ms as f64) / 1000.0).ceil() as i64;
            return ThrottleVerdict::Denied {
                retry_after_seconds: seconds.max(1),
            };
        }
        bucket.tokens -= 1.0;
        self.set(key, bucket);
        self.prune(now);
        ThrottleVerdict::Allowed
    }

    fn is_refilled(&self, bucket: &IpBucket, now: i64) -> bool {
        bucket.tokens + (now - bucket.updated_at).max(0) as f64 / self.refill_ms as f64
            >= self.capacity as f64
    }

    fn prune(&mut self, now: i64) {
        let mut examined = 0;
        let mut index = 0;
        while index < self.buckets.len() && examined < PRUNE_SCAN_BUDGET {
            examined += 1;
            if self.is_refilled(&self.buckets[index].1, now) {
                self.buckets.remove(index);
            } else {
                index += 1;
            }
        }
        while self.buckets.len() > MAX_TRACKED_IPS {
            if !self.evict_least_throttled(now) {
                break;
            }
        }
    }

    fn evict_least_throttled(&mut self, now: i64) -> bool {
        let mut scanned = 0;
        let mut best_index: Option<usize> = None;
        let mut best_distance = -1.0_f64;
        let mut index = 0;
        while index < self.buckets.len() && scanned < EVICT_SCAN_BUDGET {
            scanned += 1;
            if self.is_refilled(&self.buckets[index].1, now) {
                self.buckets.remove(index);
                return true;
            }
            let bucket = self.buckets[index].1;
            let filled = (bucket.tokens
                + (now - bucket.updated_at).max(0) as f64 / self.refill_ms as f64)
                .min(self.capacity as f64);
            if filled > best_distance {
                best_distance = filled;
                best_index = Some(index);
            }
            index += 1;
        }
        match best_index {
            Some(index) => {
                self.buckets.remove(index);
                true
            }
            None => false,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct KeyBucket {
    tokens: f64,
    capacity: i64,
    updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct KeyLimitDecision {
    pub allowed: bool,
    pub retry_after_seconds: i64,
}

#[derive(Debug)]
pub struct KeyRateLimiter {
    buckets: Vec<(String, KeyBucket)>,
    now_fn: fn() -> i64,
    max_tracked: usize,
}

impl Default for KeyRateLimiter {
    fn default() -> Self {
        Self::new(okr_core::types::now_ms, MAX_TRACKED_KEY_BUCKETS)
    }
}

impl KeyRateLimiter {
    pub fn new(now_fn: fn() -> i64, max_tracked: usize) -> Self {
        Self {
            buckets: Vec::new(),
            now_fn,
            max_tracked: max_tracked.max(1),
        }
    }

    pub fn reset(&mut self) {
        self.buckets.clear();
    }

    pub fn forget(&mut self, key_id: &str) {
        self.buckets.retain(|(k, _)| k != key_id);
    }

    pub fn size(&self) -> usize {
        self.buckets.len()
    }

    fn set(&mut self, key_id: &str, bucket: KeyBucket) {
        if let Some(entry) = self.buckets.iter_mut().find(|(k, _)| k == key_id) {
            entry.1 = bucket;
        } else {
            self.buckets.push((key_id.to_string(), bucket));
        }
    }

    pub fn consume(&mut self, key_id: &str, rpm: i64) -> KeyLimitDecision {
        let capacity = if rpm > 0 {
            rpm.min(MAX_RATE_LIMIT_RPM)
        } else {
            0
        };
        if capacity == 0 {
            return KeyLimitDecision {
                allowed: true,
                retry_after_seconds: 0,
            };
        }
        let now = (self.now_fn)();
        let existing = self
            .buckets
            .iter()
            .find(|(k, _)| k == key_id)
            .map(|(_, b)| *b);
        let mut bucket = match existing {
            Some(bucket) if bucket.capacity == capacity => bucket,
            _ => KeyBucket {
                tokens: capacity as f64,
                capacity,
                updated_at: now,
            },
        };
        let elapsed = (now - bucket.updated_at).max(0);
        bucket.tokens =
            (bucket.tokens + elapsed as f64 * capacity as f64 / 60_000.0).min(capacity as f64);
        bucket.updated_at = now;
        if bucket.tokens < 1.0 {
            self.set(key_id, bucket);
            self.prune(now);
            let seconds = ((1.0 - bucket.tokens) * 60_000.0 / capacity as f64) / 1000.0;
            return KeyLimitDecision {
                allowed: false,
                retry_after_seconds: (seconds.ceil() as i64).max(1),
            };
        }
        bucket.tokens -= 1.0;
        self.set(key_id, bucket);
        self.prune(now);
        KeyLimitDecision {
            allowed: true,
            retry_after_seconds: 0,
        }
    }

    fn prune(&mut self, now: i64) {
        if self.buckets.len() <= self.max_tracked {
            return;
        }
        let mut examined = 0;
        let mut index = 0;
        while index < self.buckets.len() && examined < KEY_SWEEP_BUDGET {
            examined += 1;
            let bucket = self.buckets[index].1;
            let refilled = bucket.tokens
                + (now - bucket.updated_at).max(0) as f64 * bucket.capacity as f64 / 60_000.0
                >= bucket.capacity as f64;
            if refilled {
                self.buckets.remove(index);
            } else {
                index += 1;
            }
        }
        while self.buckets.len() > self.max_tracked {
            let mut scanned = 0;
            let mut best_index: Option<usize> = None;
            let mut best_filled = -1.0_f64;
            let mut index = 0;
            while index < self.buckets.len() && scanned < KEY_SWEEP_BUDGET {
                scanned += 1;
                let bucket = self.buckets[index].1;
                let filled = (bucket.tokens
                    + (now - bucket.updated_at).max(0) as f64 * bucket.capacity as f64 / 60_000.0)
                    .min(bucket.capacity as f64);
                if filled > best_filled {
                    best_filled = filled;
                    best_index = Some(index);
                }
                index += 1;
            }
            match best_index {
                Some(index) => {
                    self.buckets.remove(index);
                }
                None => break,
            }
        }
    }
}
