/**
 * Pure realtime policy: reconnect backoff, fallback-poll ordering and the freshness
 * window used by the live indicator. Kept dependency-free (no React, no DOM) so the
 * behaviour is unit-testable in the node vitest environment.
 */

/** First SSE reconnect delay; doubles per consecutive failure up to `RETRY_MAX_MS`. */
export const RETRY_BASE_MS = 15_000;
export const RETRY_MAX_MS = 60_000;
/** Fraction of the base delay added as random jitter so tabs do not retry in lockstep. */
export const RETRY_JITTER_RATIO = 0.25;

/** A `/stats` payload older than this is no longer considered "live". */
export const LIVE_FRESHNESS_MS = 20_000;

/**
 * Exponential backoff with jitter for the next SSE reconnect attempt.
 * `attempt` is the number of consecutive failures (0 = first retry).
 */
export function nextRetryDelay(attempt: number, random: () => number = Math.random): number {
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;
  const base = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** safeAttempt);
  const sample = random();
  // A misbehaving `random` (NaN, out of range) must not produce a negative or unbounded delay.
  const jitter = Number.isFinite(sample) ? Math.min(Math.max(sample, 0), 0.999_999) : 0;
  return Math.round(base * (1 + jitter * RETRY_JITTER_RATIO));
}

/**
 * Consecutive-failure counter behind the SSE reconnect schedule. It lives here (not
 * inline in the hook) so the WEB-17 rule — a successful fallback poll re-arms the first,
 * cheapest retry — is unit-testable without a DOM.
 */
export interface RetryBackoff {
  /** Delay for the next retry, then advances the schedule by one failure. */
  next(random?: () => number): number;
  /** Called after a successful connection **or** a successful fallback poll. */
  reset(): void;
  /** Consecutive failures recorded so far (0 = the first retry is next). */
  attempts(): number;
}

export function createRetryBackoff(): RetryBackoff {
  let attempt = 0;
  return {
    next(random: () => number = Math.random): number {
      const delay = nextRetryDelay(attempt, random);
      attempt += 1;
      return delay;
    },
    reset(): void {
      attempt = 0;
    },
    attempts(): number {
      return attempt;
    },
  };
}

export interface PollOrderGuard {
  /** Issues a monotonic token for a request that is about to start. */
  begin(): number;
  /**
   * Marks a response as applied. Returns `false` when a newer response was already
   * applied, so a slow in-flight request can never overwrite fresher data.
   */
  accept(token: number): boolean;
  /** Highest token accepted so far (0 before the first accept). */
  newest(): number;
}

/** Guards the fallback poll against out-of-order responses. */
export function createPollOrderGuard(): PollOrderGuard {
  let issued = 0;
  let newest = 0;
  return {
    begin(): number {
      issued += 1;
      return issued;
    },
    accept(token: number): boolean {
      if (!Number.isFinite(token) || token < newest) return false;
      newest = token;
      return true;
    },
    newest(): number {
      return newest;
    },
  };
}

/**
 * Freshness check for a live payload. Symmetric around `now` so a server clock a few
 * seconds ahead of the browser is not reported as stale, while a silent feed is.
 */
export function isLiveAt(at: number | null | undefined, now: number = Date.now()): boolean {
  if (at === null || at === undefined || !Number.isFinite(at)) return false;
  return Math.abs(now - at) < LIVE_FRESHNESS_MS;
}

export interface PollFlightGuard {
  /** Marks a new fallback poll in flight and returns its ownership token. */
  begin(): number;
  /** True while a poll is in flight. */
  inFlight(): boolean;
  /**
   * Called by the settling poll. The flag is released only when that poll still owns
   * it: an aborted poll settling after a replacement started must not enable a third
   * concurrent `/stats` request.
   */
  settle(token: number): void;
}

/**
 * Ownership guard for the fallback poll's in-flight flag. `abort` deliberately does not
 * release the flag — the aborted request has not settled yet — so the replacement is
 * started only after the old poll's `finally` has run.
 */
export function createPollFlightGuard(): PollFlightGuard {
  let owner: number | null = null;
  let issued = 0;
  return {
    begin(): number {
      issued += 1;
      owner = issued;
      return issued;
    },
    inFlight(): boolean {
      return owner !== null;
    },
    settle(token: number): void {
      if (owner === token) owner = null;
    },
  };
}
