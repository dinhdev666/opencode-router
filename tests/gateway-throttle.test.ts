import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import {
  AUTH_FAILURE_BUCKET_CAPACITY,
  AUTH_FAILURE_REFILL_MS,
  IpFailureThrottle,
  MAX_TRACKED_IPS,
  resetAuthFailureThrottle,
} from '../src/gateway/ip-throttle.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';

describe('IpFailureThrottle (G4)', () => {
  it('allows a burst up to the capacity, then reports a Retry-After', () => {
    let now = 1_000_000;
    const throttle = new IpFailureThrottle(3, 1_000, () => now);
    expect(throttle.consume('ip')).toEqual({ allowed: true });
    expect(throttle.consume('ip')).toEqual({ allowed: true });
    expect(throttle.consume('ip')).toEqual({ allowed: true });
    const denied = throttle.consume('ip');
    expect(denied.allowed).toBe(false);
    expect(denied.allowed === false && denied.retryAfterSeconds).toBe(1);

    // One token refills after one interval.
    now += 1_000;
    expect(throttle.consume('ip')).toEqual({ allowed: true });
  });

  it('refills continuously and keeps per-key budgets separate', () => {
    let now = 0;
    const throttle = new IpFailureThrottle(2, 1_000, () => now);
    expect(throttle.consume('a')).toEqual({ allowed: true });
    expect(throttle.consume('a')).toEqual({ allowed: true });
    expect(throttle.consume('a').allowed).toBe(false);
    expect(throttle.consume('b')).toEqual({ allowed: true });

    // Half an interval restores half a token: still not enough.
    now += 500;
    expect(throttle.consume('a').allowed).toBe(false);
    now += 500;
    expect(throttle.consume('a')).toEqual({ allowed: true });
  });

  it('never reports a zero Retry-After', () => {
    const throttle = new IpFailureThrottle(1, 5_000, () => 0);
    throttle.consume('ip');
    const denied = throttle.consume('ip');
    expect(denied.allowed).toBe(false);
    expect(denied.allowed === false && denied.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(AUTH_FAILURE_REFILL_MS).toBe(1_000);
  });

  it('B16: the hard cap never evicts a bucket that is still throttling', () => {
    // The cap used to drop the oldest *inserted* entry, so a flood from many distinct
    // addresses pushed a victim's still-throttled bucket out and handed it a fresh full
    // budget — exactly the amplification this throttle exists to bound.
    let now = 0;
    const throttle = new IpFailureThrottle(AUTH_FAILURE_BUCKET_CAPACITY, AUTH_FAILURE_REFILL_MS, () => now);
    for (let index = 0; index < AUTH_FAILURE_BUCKET_CAPACITY; index += 1) {
      expect(throttle.consume('victim').allowed).toBe(true);
    }
    expect(throttle.consume('victim').allowed).toBe(false);

    // Many distinct addresses. Nothing can refill at the same instant, so no bucket is
    // evictable yet and the map may only be pruned once the clock moves.
    for (let index = 0; index < MAX_TRACKED_IPS + 200; index += 1) throttle.consume(`flood-${index}`);
    // The point of the fix: the victim keeps its budget instead of being reset by the flood.
    // Its bucket is the most throttled (0 tokens), so the forced evictions pick a flood
    // bucket — every one of which has spent a single token — instead.
    expect(throttle.consume('victim').allowed).toBe(false);
    expect(throttle.size()).toBeLessThanOrEqual(MAX_TRACKED_IPS);

    // The victim's budget has genuinely refilled by now, so it is indistinguishable from a
    // fresh bucket and starts over.
    now += AUTH_FAILURE_REFILL_MS * AUTH_FAILURE_BUCKET_CAPACITY;
    expect(throttle.consume('victim').allowed).toBe(true);
  });

  it('A4: bounds the tracked map when many distinct IPs fail once', () => {
    let now = 0;
    const throttle = new IpFailureThrottle(AUTH_FAILURE_BUCKET_CAPACITY, AUTH_FAILURE_REFILL_MS, () => now);
    for (let index = 0; index < MAX_TRACKED_IPS + 100; index += 1) {
      throttle.consume(`ip-${index}`);
    }
    // The old predicate (`tokens >= capacity`) could never match a bucket that had spent
    // one token, so the map grew past the documented bound and never shrank; the hard cap
    // now holds even while nothing can refill.
    expect(throttle.size()).toBeLessThanOrEqual(MAX_TRACKED_IPS);

    // A returning IP is still throttled/refilled exactly as before: a full budget after
    // the refill window, and a fresh bucket behaves like the evicted-refilled one.
    for (let index = 0; index < AUTH_FAILURE_BUCKET_CAPACITY; index += 1) {
      expect(throttle.consume('returning-ip').allowed).toBe(true);
    }
    expect(throttle.consume('returning-ip').allowed).toBe(false);
    now += AUTH_FAILURE_REFILL_MS * AUTH_FAILURE_BUCKET_CAPACITY;
    expect(throttle.consume('returning-ip').allowed).toBe(true);

    // Refilled buckets are swept even while the map is under the cap, so a long-lived
    // process does not retain an entry per IP that ever failed once.
    now += AUTH_FAILURE_REFILL_MS * AUTH_FAILURE_BUCKET_CAPACITY;
    for (let index = 0; index < MAX_TRACKED_IPS * 2; index += 1) throttle.consume(`sweep-${index}`);
    expect(throttle.size()).toBeLessThanOrEqual(MAX_TRACKED_IPS);
  });
});

describe('unauthenticated flood throttle (G4)', () => {
  let db: TestDb;
  let app: FastifyInstance;
  let events: EventBus;
  let origin: string;
  let apiKey: string;
  let starts = 0;
  let ends = 0;

  async function buildApp(): Promise<void> {
    events = new EventBus();
    events.on('request:start', () => {
      starts += 1;
    });
    events.on('request:end', () => {
      ends += 1;
    });
    app = Fastify({ logger: false });
    const ctx: AppContext = {
      config: testConfig(db.dataDir),
      db: db.handle,
      repo: db.repo,
      events,
      logger: app.log,
      startedAt: Date.now(),
    };
    await registerGatewayRoutes(app, ctx);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    origin = `http://127.0.0.1:${port}`;
  }

  beforeEach(async () => {
    db = createTestDb('okr-g4-');
    apiKey = db.repo.createApiKey('tests').plaintext;
    starts = 0;
    ends = 0;
    // Freeze the shared bucket's clock: with the real clock a slow (or loaded) runner can
    // refill a token between two requests and this integration test would never see 429.
    // The refill arithmetic itself is covered by the deterministic unit tests above.
    resetAuthFailureThrottle({ now: () => 0 });
    await buildApp();
  });

  afterEach(async () => {
    await app.close();
    db.cleanup();
    resetAuthFailureThrottle();
  });

  it('G4: logs the first failures and answers 429 without a row or events over budget', async () => {
    for (let index = 0; index < AUTH_FAILURE_BUCKET_CAPACITY; index += 1) {
      const response = await fetch(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer okr-unknown-key', 'content-type': 'application/json' },
        body: '{"model":"m","messages":[]}',
      });
      expect(response.status, `failure ${index}`).toBe(401);
    }
    expect(db.repo.listLogs({}).total).toBe(AUTH_FAILURE_BUCKET_CAPACITY);
    expect(starts).toBe(AUTH_FAILURE_BUCKET_CAPACITY);
    expect(ends).toBe(AUTH_FAILURE_BUCKET_CAPACITY);

    const blocked = await fetch(`${origin}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer okr-unknown-key', 'content-type': 'application/json' },
      body: '{"model":"m","messages":[]}',
    });
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    const body = (await blocked.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('too_many_requests');

    // No extra log row and no extra start/end pair while over budget.
    expect(db.repo.listLogs({}).total).toBe(AUTH_FAILURE_BUCKET_CAPACITY);
    expect(starts).toBe(AUTH_FAILURE_BUCKET_CAPACITY);
    expect(ends).toBe(AUTH_FAILURE_BUCKET_CAPACITY);
  });

  it('G4: never throttles a valid key even while the IP is over budget', async () => {
    for (let index = 0; index < AUTH_FAILURE_BUCKET_CAPACITY + 1; index += 1) {
      await fetch(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { authorization: 'Bearer okr-unknown-key', 'content-type': 'application/json' },
        body: '{"model":"m","messages":[]}',
      });
    }
    const valid = await fetch(`${origin}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: '{"model":"m","messages":[]}',
    });
    // Authenticated: the throttle is irrelevant, so this fails on routing (no provider
    // configured) rather than with the 429 unauthenticated budget.
    expect(valid.status).toBe(503);
    expect(((await valid.json()) as { error?: { code?: string } }).error?.code).toBe('no_provider_configured');
  });
});

