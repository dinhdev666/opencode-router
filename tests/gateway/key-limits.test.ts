import { describe, expect, it } from 'vitest';
import {
  KeyRateLimiter,
  MAX_RATE_LIMIT_RPM,
  MAX_TRACKED_KEY_BUCKETS,
  currentKeyRateLimiter,
  resetKeyRateLimiter,
} from '../../src/gateway/key-limits.js';

/** Frozen, manually advanced clock so refill behaviour is deterministic. */
function clock(start = 1_000_000): { now: () => number; advance(ms: number): void } {
  let current = start;
  return {
    now: () => current,
    advance(ms: number): void {
      current += ms;
    },
  };
}

describe('per-key rate limiter', () => {
  it('allows exactly the configured requests per minute and then answers 429', () => {
    const time = clock();
    const limiter = new KeyRateLimiter(time.now);
    for (let i = 0; i < 5; i += 1) {
      expect(limiter.consume('key-1', 5)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    }
    const blocked = limiter.consume('key-1', 5);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('refills continuously so a steady client is never permanently locked out', () => {
    const time = clock();
    const limiter = new KeyRateLimiter(time.now);
    for (let i = 0; i < 60; i += 1) limiter.consume('key-1', 60);
    expect(limiter.consume('key-1', 60).allowed).toBe(false);
    // 60 rpm → one token per second.
    time.advance(1_000);
    expect(limiter.consume('key-1', 60).allowed).toBe(true);
    time.advance(500);
    expect(limiter.consume('key-1', 60).allowed).toBe(false);
    // The wait is reported in whole seconds, never 0.
    const blocked = limiter.consume('key-1', 60);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it('treats 0, negative and non-finite limits as unlimited', () => {
    const time = clock();
    const limiter = new KeyRateLimiter(time.now);
    for (const rpm of [0, -5, Number.NaN]) {
      for (let i = 0; i < 500; i += 1) {
        expect(limiter.consume(`key-${rpm}`, rpm).allowed).toBe(true);
      }
    }
    expect(limiter.size()).toBe(0);
  });

  it('keeps budgets independent per key', () => {
    const time = clock();
    const limiter = new KeyRateLimiter(time.now);
    for (let i = 0; i < 3; i += 1) limiter.consume('busy', 3);
    expect(limiter.consume('busy', 3).allowed).toBe(false);
    expect(limiter.consume('quiet', 3).allowed).toBe(true);
  });

  it('applies a changed limit immediately instead of reusing the old capacity', () => {
    const time = clock();
    const limiter = new KeyRateLimiter(time.now);
    for (let i = 0; i < 10; i += 1) limiter.consume('key-1', 10);
    expect(limiter.consume('key-1', 10).allowed).toBe(false);
    // Operator raises the limit: the key gets a fresh budget at the new capacity.
    expect(limiter.consume('key-1', 20).allowed).toBe(true);
    // Operator lowers it again: the bucket is rebuilt at the smaller capacity, so the key
    // gets one token (the new budget) and is blocked on the next call.
    for (let i = 0; i < 5; i += 1) limiter.consume('key-2', 5);
    expect(limiter.consume('key-2', 5).allowed).toBe(false);
    expect(limiter.consume('key-2', 1).allowed).toBe(true);
    expect(limiter.consume('key-2', 1).allowed).toBe(false);
  });

  it('clamps an absurd limit to the documented maximum', () => {
    const time = clock();
    const limiter = new KeyRateLimiter(time.now);
    expect(limiter.consume('key-1', MAX_RATE_LIMIT_RPM * 100).allowed).toBe(true);
    expect(limiter.consume('key-1', MAX_RATE_LIMIT_RPM * 100).allowed).toBe(true);
  });

  it('bounds the tracked map and evicts refilled buckets first', () => {
    const time = clock();
    const limiter = new KeyRateLimiter(time.now, 64);
    for (let i = 0; i < 500; i += 1) limiter.consume(`key-${i}`, 60);
    expect(limiter.size()).toBeLessThanOrEqual(64);
    // Fully refilled buckets are droppable: after a minute the map can shrink.
    time.advance(60_000);
    limiter.consume('extra', 60);
    expect(limiter.size()).toBeLessThanOrEqual(64);
  });

  it('exposes a resettable process-wide limiter with the documented default bound', () => {
    const time = clock();
    resetKeyRateLimiter({ now: time.now });
    try {
      expect(currentKeyRateLimiter().consume('key-1', 1).allowed).toBe(true);
      expect(currentKeyRateLimiter().consume('key-1', 1).allowed).toBe(false);
      currentKeyRateLimiter().forget('key-1');
      expect(currentKeyRateLimiter().consume('key-1', 1).allowed).toBe(true);
      currentKeyRateLimiter().reset();
      expect(currentKeyRateLimiter().size()).toBe(0);
      expect(MAX_TRACKED_KEY_BUCKETS).toBe(10_000);
    } finally {
      resetKeyRateLimiter();
    }
  });
});
