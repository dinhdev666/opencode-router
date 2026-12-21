/**
 * C3: per-gateway-key request limiting.
 *
 * The budget is expressed in requests per minute (`api_keys.rate_limit_rpm`, `0` =
 * unlimited) and enforced with a token bucket per key id, so a client that bursts is
 * smoothed instead of being cut off at a fixed wall-clock boundary. State is in memory on
 * purpose: it must not add a database write to the request path, and losing it on restart
 * only means the next burst gets a fresh budget (the same trade-off as the auth-failure
 * throttle).
 */

/** Largest accepted `rate_limit_rpm` (validated by the admin API as well). */
export const MAX_RATE_LIMIT_RPM = 100_000;
/** Upper bound on tracked key buckets; the oldest entries are evicted when exceeded. */
export const MAX_TRACKED_KEY_BUCKETS = 10_000;
/** Buckets examined per sweep, so pruning stays amortised O(1) per request. */
const SWEEP_BUDGET = 16;

interface Bucket {
  tokens: number;
  capacity: number;
  updatedAt: number;
}

export interface KeyLimitDecision {
  allowed: boolean;
  /** Whole seconds the caller should wait, always ≥ 1 when not allowed. */
  retryAfterSeconds: number;
}

/**
 * Per-key token bucket. `consume(keyId, rpm)` is the only entry point:
 * `rpm <= 0` is unlimited, and a change of `rpm` resets that key's bucket so a settings
 * change takes effect immediately instead of lingering on the old capacity.
 */
export class KeyRateLimiter {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxTracked: number = MAX_TRACKED_KEY_BUCKETS,
  ) {}

  consume(keyId: string, rpm: number): KeyLimitDecision {
    const capacity = Number.isFinite(rpm) && rpm > 0 ? Math.min(Math.floor(rpm), MAX_RATE_LIMIT_RPM) : 0;
    if (capacity === 0) return { allowed: true, retryAfterSeconds: 0 };
    const now = this.now();
    let bucket = this.buckets.get(keyId);
    if (!bucket || bucket.capacity !== capacity) {
      // New key, or the operator changed the limit: start from a full budget.
      bucket = { tokens: capacity, capacity, updatedAt: now };
    }
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(capacity, bucket.tokens + (elapsed * capacity) / 60_000);
    bucket.updatedAt = now;
    if (bucket.tokens < 1) {
      this.buckets.set(keyId, bucket);
      this.prune(now);
      // `Retry-After` must give the client something to wait for, so never report 0.
      const seconds = ((1 - bucket.tokens) * 60_000) / capacity / 1000;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(seconds)) };
    }
    bucket.tokens -= 1;
    this.buckets.set(keyId, bucket);
    this.prune(now);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Drops one key's budget (used when the key is deleted or its limit is removed). */
  forget(keyId: string): void {
    this.buckets.delete(keyId);
  }

  /** Drops every bucket; used by the tests and by a settings restore. */
  reset(): void {
    this.buckets.clear();
  }

  /** Test seam: number of tracked key buckets (bounded by `maxTracked`). */
  size(): number {
    return this.buckets.size;
  }

  /**
   * A bucket that would already be full again is indistinguishable from a fresh one, so it
   * can be evicted; the hard cap then drops the oldest entries so the map cannot grow
   * without bound. A fixed number of entries is inspected per call to keep `consume()`
   * O(1) even under a flood of distinct keys.
   */
  private prune(now: number): void {
    if (this.buckets.size <= this.maxTracked) return;
    let examined = 0;
    for (const [key, bucket] of this.buckets) {
      if (examined >= SWEEP_BUDGET) break;
      examined += 1;
      const refilled = bucket.tokens + (Math.max(0, now - bucket.updatedAt) * bucket.capacity) / 60_000 >= bucket.capacity;
      if (refilled) this.buckets.delete(key);
    }
    while (this.buckets.size > this.maxTracked) {
      let scanned = 0;
      let bestKey: string | null = null;
      let bestFilled = -1;
      for (const [key, bucket] of this.buckets) {
        if (scanned >= SWEEP_BUDGET) break;
        scanned += 1;
        const filled = Math.min(
          bucket.capacity,
          bucket.tokens + (Math.max(0, now - bucket.updatedAt) * bucket.capacity) / 60_000,
        );
        if (filled > bestFilled) {
          bestFilled = filled;
          bestKey = key;
        }
      }
      if (bestKey === null) break;
      this.buckets.delete(bestKey);
    }
  }
}

/**
 * Process-wide limiter shared by the gateway auth path, held behind accessors so the unit
 * tests can rebuild it with a frozen clock (the ip-throttle pattern).
 */
let sharedLimiter = new KeyRateLimiter();

export function currentKeyRateLimiter(): KeyRateLimiter {
  return sharedLimiter;
}

/** Test/settings-restore seam: rebuilds the shared limiter, optionally with a frozen clock. */
export function resetKeyRateLimiter(overrides: { now?: () => number; maxTracked?: number } = {}): void {
  sharedLimiter = new KeyRateLimiter(overrides.now, overrides.maxTracked);
}
