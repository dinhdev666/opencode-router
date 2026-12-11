/**
 * G4: an unauthenticated `/v1/*` request used to cost one SQLite INSERT plus two SSE
 * events, so a flood was a cheap write/event amplifier. This token bucket bounds that
 * amplification per client IP while keeping the first failures of every IP fully logged
 * and emitted (the dashboard still sees a real attack start).
 *
 * The bucket deliberately lives in memory: it must not add a write of its own, and
 * losing it on restart only means the next burst gets a fresh budget.
 */

/** Authentication failures an IP may produce before it is throttled. */
export const AUTH_FAILURE_BUCKET_CAPACITY = 20;
/** One token is restored per second, i.e. 60 unauthenticated rejections per minute. */
export const AUTH_FAILURE_REFILL_MS = 1_000;
/** Upper bound on tracked IPs; the map is swept and hard-capped when exceeded (A4). */
export const MAX_TRACKED_IPS = 4_096;
/** Entries examined per sweep, so pruning stays amortised O(1) per `consume()`. */
const PRUNE_SCAN_BUDGET = 16;
/** Entries examined when one forced eviction has to pick a bucket to drop (B16). */
const EVICT_SCAN_BUDGET = 16;

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export type ThrottleVerdict = { allowed: true } | { allowed: false; retryAfterSeconds: number };

/**
 * Per-key token bucket. Tokens refill continuously, so a steady flood stays bounded
 * while a client that occasionally mistypes a key is never locked out for long.
 */
export class IpFailureThrottle {
  private readonly buckets = new Map<string, Bucket>();

  constructor(
    private readonly capacity: number = AUTH_FAILURE_BUCKET_CAPACITY,
    private readonly refillMs: number = AUTH_FAILURE_REFILL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Consumes one token, or reports how long the caller must wait. */
  consume(key: string): ThrottleVerdict {
    const now = this.now();
    const bucket = this.buckets.get(key) ?? { tokens: this.capacity, updatedAt: now };
    const elapsed = Math.max(0, now - bucket.updatedAt);
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsed / this.refillMs);
    bucket.updatedAt = now;
    if (bucket.tokens < 1) {
      this.buckets.set(key, bucket);
      this.prune(now);
      // Whole seconds, never 0: `Retry-After` must give the client something to wait for.
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(((1 - bucket.tokens) * this.refillMs) / 1_000)),
      };
    }
    bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    this.prune(now);
    return { allowed: true };
  }

  /** Drops every bucket; used by the tests and by a settings restore. */
  reset(): void {
    this.buckets.clear();
  }

  /** Test seam: number of tracked IP buckets (A4 bounds this to `MAX_TRACKED_IPS`). */
  size(): number {
    return this.buckets.size;
  }

  /**
   * A4: a bucket that would already be fully refilled is indistinguishable from a fresh
   * one, so it can be evicted. The refill is recomputed here because `tokens` is only
   * refreshed inside `consume()`; the old `tokens >= capacity` predicate could therefore
   * never match a bucket that had consumed a single token, and the map grew without bound.
   *
   * B16: what must *not* be evicted is a bucket that is still throttling, or a flood from
   * many distinct addresses would hand a *victim* a fresh 20-failure budget — exactly the
   * guarantee this throttle exists to provide. The old hard cap deleted the oldest inserted
   * entry, which is precisely the throttled bucket: a bucket stopped being re-inserted as
   * soon as its owner had spent its budget. So the over-cap path now
   *
   * 1. removes refilled buckets (provably safe: they cannot be told from a fresh bucket),
   * 2. and if it must still drop something, picks the *least throttled* one inside a bounded
   *    scan window — the entry closest to being refilled, i.e. the least information lost.
   *
   * Cost: the sweep is amortised O(1) per call, and each forced eviction scans at most
   * `EVICT_SCAN_BUDGET` entries, so one call can never walk an unbounded map.
   */
  private prune(now: number): void {
    let examined = 0;
    for (const [key, bucket] of this.buckets) {
      if (examined >= PRUNE_SCAN_BUDGET) break;
      examined += 1;
      if (isRefilled(bucket, now, this.capacity, this.refillMs)) this.buckets.delete(key);
    }
    while (this.buckets.size > MAX_TRACKED_IPS) {
      if (!this.evictLeastThrottled(now)) break;
    }
  }

  /**
   * Drops one entry: the first refilled bucket found, else the least throttled bucket within
   * the scan window. Returns false only for an empty map.
   */
  private evictLeastThrottled(now: number): boolean {
    let scanned = 0;
    let bestKey: string | null = null;
    let bestDistance = -1;
    for (const [key, bucket] of this.buckets) {
      if (scanned >= EVICT_SCAN_BUDGET) break;
      scanned += 1;
      if (isRefilled(bucket, now, this.capacity, this.refillMs)) {
        this.buckets.delete(key);
        return true;
      }
      // Distance from a full budget after this instant's refill; the largest is the entry
      // that has spent the fewest tokens, so dropping it loses the least throttle state.
      const filled = Math.min(
        this.capacity,
        bucket.tokens + Math.max(0, now - bucket.updatedAt) / this.refillMs,
      );
      if (filled > bestDistance) {
        bestDistance = filled;
        bestKey = key;
      }
    }
    if (bestKey === null) return false;
    this.buckets.delete(bestKey);
    return true;
  }
}

/** True when `bucket` would already be back at capacity at `now`. */
function isRefilled(bucket: Bucket, now: number, capacity: number, refillMs: number): boolean {
  return bucket.tokens + Math.max(0, now - bucket.updatedAt) / refillMs >= capacity;
}

/**
 * Process-wide bucket shared by the gateway pre-auth hook. It is held behind accessors
 * because the unit tests need to rebuild it with a frozen clock: with the real clock a
 * slow test loop (>1 s per request) would refill the bucket and never observe the 429.
 */
let sharedThrottle = new IpFailureThrottle();

/** The bucket the pre-auth hook must consult. */
export function currentAuthFailureThrottle(): IpFailureThrottle {
  return sharedThrottle;
}

/**
 * Test/settings-restore seam: drops every bucket, optionally rebuilding the shared
 * bucket with explicit limits and clock. Production callers pass nothing.
 */
export function resetAuthFailureThrottle(
  overrides: { capacity?: number; refillMs?: number; now?: () => number } = {},
): void {
  sharedThrottle = new IpFailureThrottle(overrides.capacity, overrides.refillMs, overrides.now);
}
