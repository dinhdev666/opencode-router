import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  LIVE_FRESHNESS_MS,
  RETRY_BASE_MS,
  RETRY_JITTER_RATIO,
  RETRY_MAX_MS,
  createPollFlightGuard,
  createPollOrderGuard,
  createRetryBackoff,
  isLiveAt,
  nextRetryDelay,
} from '../web/src/lib/realtime-policy.js';

const realtimeSource = readFileSync(
  fileURLToPath(new URL('../web/src/lib/realtime.ts', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n');

describe('C-11 fallback poll ordering', () => {
  it('C-11: an out-of-order response never overwrites the newer value', () => {
    const guard = createPollOrderGuard();
    const slow = guard.begin();
    const fast = guard.begin();
    let applied: number | null = null;
    const apply = (token: number, value: number): void => {
      if (guard.accept(token)) applied = value;
    };

    apply(fast, 2);
    apply(slow, 1);

    expect(applied).toBe(2);
  });

  it('C-11: an in-order response is applied and advances the watermark', () => {
    const guard = createPollOrderGuard();
    const token = guard.begin();
    expect(guard.newest()).toBe(0);
    expect(guard.accept(token)).toBe(true);
    expect(guard.newest()).toBe(token);
    expect(guard.accept(token)).toBe(true);
    expect(guard.accept(token - 1)).toBe(false);
  });

  it('C-11: tokens are strictly increasing', () => {
    const guard = createPollOrderGuard();
    const first = guard.begin();
    const second = guard.begin();
    expect(second).toBeGreaterThan(first);
  });
});

describe('C-11/C-20 reconnect backoff with jitter', () => {
  it('C-20: first retry is the base delay at the lower jitter bound', () => {
    expect(nextRetryDelay(0, () => 0)).toBe(RETRY_BASE_MS);
  });

  it('C-20: jitter stays inside the documented bound', () => {
    const upper = Math.round(RETRY_BASE_MS * (1 + RETRY_JITTER_RATIO));
    expect(nextRetryDelay(0, () => 0.999_999)).toBe(upper);
    expect(nextRetryDelay(0, () => 0.5)).toBe(Math.round(RETRY_BASE_MS * 1.125));
  });

  it('C-20: the schedule doubles per attempt and caps at RETRY_MAX_MS (+jitter)', () => {
    expect(nextRetryDelay(1, () => 0)).toBe(RETRY_BASE_MS * 2);
    expect(nextRetryDelay(2, () => 0)).toBe(RETRY_MAX_MS);
    expect(nextRetryDelay(8, () => 0)).toBe(RETRY_MAX_MS);
    for (let attempt = 0; attempt <= 10; attempt += 1) {
      for (const sample of [0, 0.25, 0.5, 0.75, 0.999_999]) {
        const delay = nextRetryDelay(attempt, () => sample);
        expect(delay).toBeGreaterThan(0);
        expect(delay).toBeLessThanOrEqual(Math.round(RETRY_MAX_MS * (1 + RETRY_JITTER_RATIO)));
      }
    }
  });

  it('C-20: a broken RNG cannot produce a negative or unbounded delay', () => {
    expect(nextRetryDelay(0, () => Number.NaN)).toBe(RETRY_BASE_MS);
    expect(nextRetryDelay(0, () => -5)).toBe(RETRY_BASE_MS);
    expect(nextRetryDelay(-3, () => 0)).toBe(RETRY_BASE_MS);
    expect(nextRetryDelay(Number.NaN, () => 0)).toBe(RETRY_BASE_MS);
  });
});

describe('WEB-17 fallback-poll reconnect reset', () => {
  it('WEB-17: a successful fallback poll re-arms the first, cheapest retry', () => {
    const backoff = createRetryBackoff();
    expect(backoff.attempts()).toBe(0);
    expect(backoff.next(() => 0)).toBe(RETRY_BASE_MS);
    expect(backoff.next(() => 0)).toBe(RETRY_BASE_MS * 2);
    expect(backoff.attempts()).toBe(2);

    backoff.reset();

    expect(backoff.attempts()).toBe(0);
    expect(backoff.next(() => 0)).toBe(RETRY_BASE_MS);
  });

  it('WEB-17: without a success the schedule still escalates and caps', () => {
    const backoff = createRetryBackoff();
    const delays = [0, 1, 2, 3, 4].map(() => backoff.next(() => 0));
    expect(delays).toEqual([RETRY_BASE_MS, RETRY_BASE_MS * 2, RETRY_MAX_MS, RETRY_MAX_MS, RETRY_MAX_MS]);
  });

  it('WEB-17: the hook resets the schedule on open and after a successful poll', () => {
    expect(realtimeSource).toContain('const retry = createRetryBackoff();');
    expect(realtimeSource.match(/retry\.reset\(\);/g)?.length ?? 0).toBe(2);
    // One reset is the SSE `open` handler, the other must follow a published fallback poll.
    const published = realtimeSource.indexOf('publish({ activeRequests: data.activeRequests');
    const resetAfterPoll = realtimeSource.indexOf('retry.reset();', published);
    expect(published).toBeGreaterThanOrEqual(0);
    expect(resetAfterPoll).toBeGreaterThan(published);
    // The counter moved into the policy object; the raw attempt must not come back.
    expect(realtimeSource).not.toContain('retryAttempt');
  });
});

describe('C-14 live freshness', () => {
  const now = 1_700_000_000_000;

  it('C-14: a payload inside the freshness window is live', () => {
    expect(isLiveAt(now - 1_000, now)).toBe(true);
    expect(isLiveAt(now, now)).toBe(true);
  });

  it('C-14: a silent feed is no longer live', () => {
    expect(isLiveAt(now - LIVE_FRESHNESS_MS, now)).toBe(false);
    expect(isLiveAt(now - LIVE_FRESHNESS_MS - 1, now)).toBe(false);
  });

  it('C-14: an absent payload is not live; small clock skew is tolerated', () => {
    expect(isLiveAt(null, now)).toBe(false);
    expect(isLiveAt(undefined, now)).toBe(false);
    expect(isLiveAt(Number.NaN, now)).toBe(false);
    expect(isLiveAt(now + 5_000, now)).toBe(true);
  });
});

describe('W8 fallback poll in-flight ownership', () => {
  it('W8: a late settle from an aborted poll cannot free the replacement poll', () => {
    const flight = createPollFlightGuard();
    const aborted = flight.begin();
    expect(flight.inFlight()).toBe(true);
    flight.settle(aborted);
    expect(flight.inFlight()).toBe(false);

    const replacement = flight.begin();
    // The aborted poll's `finally` running late must not clear the new poll's flag,
    // otherwise the interval starts a third concurrent request.
    flight.settle(aborted);
    expect(flight.inFlight()).toBe(true);
    flight.settle(replacement);
    expect(flight.inFlight()).toBe(false);
  });

  it('W8: begin/settle interleaving keeps at most one in-flight poll', () => {
    const flight = createPollFlightGuard();
    const first = flight.begin();
    const second = flight.begin();
    flight.settle(first);
    expect(flight.inFlight()).toBe(true);
    flight.settle(second);
    expect(flight.inFlight()).toBe(false);
    // A repeated settle is a no-op.
    flight.settle(second);
    expect(flight.inFlight()).toBe(false);
  });
});
const hooksSource = readFileSync(
  fileURLToPath(new URL('../web/src/lib/hooks.ts', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n');

describe('A19 reconnect lifecycle', () => {
  it('A19: connect() closes the previous EventSource before assigning the new one', () => {
    const connectStart = realtimeSource.indexOf('const connect = (): void => {');
    expect(connectStart).toBeGreaterThanOrEqual(0);
    const connectBlock = realtimeSource.slice(connectStart, connectStart + 900);
    const closeAt = connectBlock.indexOf('previous.close();');
    const assignAt = connectBlock.indexOf('source = stream;');
    expect(closeAt).toBeGreaterThanOrEqual(0);
    expect(assignAt).toBeGreaterThan(closeAt);
    expect(connectBlock).toContain('if (source) {');
  });

  it('A19: a disabled polled resource clears the stale wasHidden catch-up flag', () => {
    // The disabled branch runs before the `!pollMs` branch, so a resource disabled while
    // hidden cannot fire a redundant refresh when it is re-enabled.
    expect(hooksSource).toContain(
      'if (!enabled) {\n      // A19: a resource switched off while the tab was hidden must not carry the stale',
    );
    expect(hooksSource).toContain('wasHidden.current = false;\n      return;');
    const setFlag = hooksSource.indexOf('wasHidden.current = false;\n      return;');
    const pollGuard = hooksSource.indexOf('if (!pollMs || pollMs <= 0) return;');
    expect(setFlag).toBeGreaterThanOrEqual(0);
    expect(setFlag).toBeLessThan(pollGuard);
  });
});
