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
/** Upper bound on tracked IPs; the map is pruned with full buckets when exceeded. */
const MAX_TRACKED_IPS = 4_096;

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

  private prune(now: number): void {
    if (this.buckets.size <= MAX_TRACKED_IPS) return;
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt >= this.refillMs && bucket.tokens >= this.capacity) {
        this.buckets.delete(key);
      }
      if (this.buckets.size <= MAX_TRACKED_IPS) return;
    }
  }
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
