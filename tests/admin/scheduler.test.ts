/**
 * AD-19: `src/admin/scheduler.ts` used to have zero coverage. These tests drive
 * `startScheduler` with fake timers and assert the interval floor, the no-overlap
 * guard, the never-throw wrapper, the session purge cadence, the cooldown sweep
 * cursor, `stop()` and the `unref()` of every timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sync = vi.hoisted(() => ({
  syncCalls: 0,
  probeCalls: [] as string[],
  /** Replaces the sync implementation; throw to exercise the failure path. */
  syncImpl: null as null | (() => Promise<unknown>),
  /** Replaces the probe implementation. */
  probeImpl: null as null | ((providerId: string) => Promise<unknown>),
}));

vi.mock('../../src/admin/sync.js', () => ({
  syncAllEnabledProviders: async () => {
    sync.syncCalls += 1;
    if (sync.syncImpl) return await sync.syncImpl();
    return { added: 0, updated: 0, removed: 0, total: 0, providerId: '', syncedAt: Date.now(), latencyMs: 1, providers: [] };
  },
  probeAndRecord: async (_ctx: unknown, provider: { id: string }) => {
    sync.probeCalls.push(provider.id);
    if (sync.probeImpl) return await sync.probeImpl(provider.id);
    return { ok: true, status: 200, latencyMs: 1, models: [], catalogLocated: true, error: '', detail: null };
  },
}));

import { getSchedulerStatus, resetSchedulerStatus, startScheduler } from '../../src/admin/scheduler.js';
import type { AppContext } from '../../src/core/context.js';
import { DEFAULT_MODEL_SYNC_INTERVAL_MS } from '../../src/core/seed.js';

/** Numeric form of the shipped three-hour default. */
const THREE_HOURS_MS = Number(DEFAULT_MODEL_SYNC_INTERVAL_MS);
import type { ProviderRow } from '../../src/types.js';
import { provider } from '../helpers.js';

interface FakeRepo {
  providers: ProviderRow[];
  settings: Record<string, string>;
  purged: number;
  updates: Array<{ id: string; patch: Record<string, unknown> }>;
  /** B13: ids whose lapsed cooldown the recovery probe actually cleared. */
  cleared: string[];
  getBool(key: string): boolean;
  getInt(key: string, fallback: number): number;
  listProviders(): ProviderRow[];
  purgeExpiredSessions(): void;
  updateProvider(id: string, patch: Record<string, unknown>): void;
  clearLapsedProviderCooldown(id: string): boolean;
}

interface FakeHarness {
  ctx: AppContext;
  repo: FakeRepo;
  emitted: string[];
  warnings: string[];
}

function makeHarness(options: { providers?: ProviderRow[]; settings?: Record<string, string> } = {}): FakeHarness {
  const settings: Record<string, string> = {
    // Automatic sync is off by default; the sync-path cases opt in explicitly here.
    auto_sync_models: 'true',
    model_sync_interval_ms: '300000',
    ...options.settings,
  };
  const emitted: string[] = [];
  const warnings: string[] = [];
  const repo: FakeRepo = {
    providers: options.providers ?? [provider('p1')],
    settings,
    purged: 0,
    updates: [],
    cleared: [],
    getBool(key) {
      return settings[key] === 'true';
    },
    getInt(key, fallback) {
      const parsed = Number.parseInt(settings[key] ?? '', 10);
      return Number.isFinite(parsed) ? parsed : fallback;
    },
    listProviders() {
      return repo.providers;
    },
    purgeExpiredSessions() {
      repo.purged += 1;
    },
    updateProvider(id, patch) {
      repo.updates.push({ id, patch });
      const row = repo.providers.find((candidate) => candidate.id === id);
      if (row) Object.assign(row, patch);
    },
    // B13: the scheduler clears the cooldown through this conditional write, so the fake
    // mirrors only what a real lapsed-cooldown row would accept.
    clearLapsedProviderCooldown(id) {
      const row = repo.providers.find((candidate) => candidate.id === id);
      if (!row || row.cooldownUntil === null || row.cooldownUntil > Date.now()) return false;
      repo.cleared.push(id);
      Object.assign(row, { cooldownUntil: null, status: 'ok' });
      return true;
    },
  };
  const events = {
    emitProvider: (event: { providerId: string }) => {
      emitted.push(event.providerId);
    },
  };
  const logger = {
    info: () => {},
    warn: (extra: unknown, message?: string) => {
      warnings.push(message ?? String(extra));
    },
  };
  const ctx = {
    config: { providerAllowPrivateHosts: false },
    repo,
    events,
    logger,
  } as unknown as AppContext;
  return { ctx, repo, emitted, warnings };
}

const liveStops: Array<() => void> = [];

function start(harness: FakeHarness): () => void {
  const stop = startScheduler(harness.ctx);
  liveStops.push(stop);
  return stop;
}

beforeEach(() => {
  sync.syncCalls = 0;
  sync.probeCalls = [];
  sync.syncImpl = null;
  sync.probeImpl = null;
  resetSchedulerStatus();
});

afterEach(() => {
  while (liveStops.length > 0) liveStops.pop()!();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startScheduler', () => {
  it('stays idle while automatic sync is off, the shipped default', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ settings: { auto_sync_models: 'false' } });
    start(harness);

    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);

    expect(sync.syncCalls).toBe(0);
    expect(getSchedulerStatus(harness.ctx).nextSyncInMs).toBeNull();
  });

  it('uses the three-hour default interval once sync is enabled', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ settings: { model_sync_interval_ms: DEFAULT_MODEL_SYNC_INTERVAL_MS } });
    start(harness);

    // Initial timer fires 5 s after boot; the next one is a full default interval away.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sync.syncCalls).toBe(1);
    const nextSyncInMs = getSchedulerStatus(harness.ctx).nextSyncInMs ?? 0;
    expect(nextSyncInMs).toBeGreaterThan(THREE_HOURS_MS - 60_000);
    expect(nextSyncInMs).toBeLessThanOrEqual(THREE_HOURS_MS);
  });

  it('applies the 30 s minimum sync interval', async () => {
    vi.useFakeTimers();
    const harness = makeHarness({ settings: { model_sync_interval_ms: '1000' } });
    start(harness);

    // Initial timer fires 5 s after boot.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sync.syncCalls).toBe(1);

    // t=30 s: only 25 s since the last sync, so the configured 1 s must not win.
    await vi.advanceTimersByTimeAsync(25_000);
    expect(sync.syncCalls).toBe(1);

    // t=60 s: 55 s since the last sync, the 30 s floor is satisfied.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sync.syncCalls).toBe(2);
  });

  it('never overlaps two syncs when one tick is slow', async () => {
    vi.useFakeTimers();
    const harness = makeHarness();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    sync.syncImpl = async () => {
      await gate;
      return { providers: [] };
    };
    start(harness);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sync.syncCalls).toBe(1);

    // Two more ticks pass while the first sync is still in flight.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sync.syncCalls).toBe(1);

    release();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('never throws out of a tick and records the last sync error', async () => {
    vi.useFakeTimers();
    const harness = makeHarness();
    sync.syncImpl = async () => {
      throw new Error('upstream exploded');
    };
    start(harness);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sync.syncCalls).toBe(1);
    expect(harness.warnings).toContain('scheduled model sync failed');
    expect(getSchedulerStatus(harness.ctx).lastSyncError).toBe('upstream exploded');

    // The next interval still runs: one failure must not stop the scheduler.
    await vi.advanceTimersByTimeAsync(330_000);
    expect(sync.syncCalls).toBe(2);
  });

  it('purges expired sessions every 10 minutes', async () => {
    vi.useFakeTimers();
    const harness = makeHarness();
    start(harness);

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(harness.repo.purged).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(harness.repo.purged).toBe(2);
  });

  it('recovers cooldowns and rotates the probe cursor over every provider', async () => {
    vi.useFakeTimers();
    const cooling = ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) =>
      provider(id, { status: 'cooldown', cooldownUntil: Date.now() - 1 }),
    );
    const harness = makeHarness({ providers: cooling });
    start(harness);

    // Tick 1 probes the first three cooling providers.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sync.probeCalls).toEqual(['p1', 'p2', 'p3']);

    // Tick 2 probes the remaining two; three consecutive ticks are disjoint and
    // cover all five (tick 3 has nothing left to recover).
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sync.probeCalls).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sync.probeCalls).toHaveLength(5);

    expect(harness.emitted).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    expect(harness.repo.cleared).toEqual(['p1', 'p2', 'p3', 'p4', 'p5']);
    for (const row of harness.repo.providers) {
      expect(row).toMatchObject({ cooldownUntil: null, status: 'ok' });
    }
    expect(getSchedulerStatus(harness.ctx).lastRecoveryAt).not.toBeNull();
  });

  it('survives a throwing probe without aborting the sweep', async () => {
    vi.useFakeTimers();
    const cooling = ['p1', 'p2'].map((id) => provider(id, { status: 'cooldown', cooldownUntil: Date.now() - 1 }));
    const harness = makeHarness({ providers: cooling });
    sync.probeImpl = async (providerId) => {
      if (providerId === 'p1') throw new Error('ssrf guard');
      return { ok: true, status: 200, latencyMs: 1, models: [], catalogLocated: true, error: '', detail: null };
    };
    start(harness);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(sync.probeCalls).toEqual(['p1', 'p2']);
    expect(harness.repo.cleared).toEqual(['p2']);
  });

  it('stop() clears every timer and stops all work', async () => {
    vi.useFakeTimers();
    const harness = makeHarness();
    const stop = start(harness);
    expect(vi.getTimerCount()).toBe(3);

    stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(getSchedulerStatus(harness.ctx).running).toBe(false);

    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(sync.syncCalls).toBe(0);
    expect(harness.repo.purged).toBe(0);

    // Idempotent.
    expect(() => stop()).not.toThrow();
  });

  it('unrefs every timer', () => {
    vi.useRealTimers();
    const unrefed: boolean[] = [];
    const wrap = <T extends { unref?: () => unknown }>(timer: T): T => {
      const index = unrefed.push(false) - 1;
      const original = timer.unref?.bind(timer);
      timer.unref = () => {
        unrefed[index] = true;
        original?.();
        return timer;
      };
      return timer;
    };
    const realSetInterval = globalThis.setInterval;
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((handler: () => void, timeout?: number) =>
      wrap(realSetInterval(handler, timeout))) as typeof globalThis.setInterval);
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, timeout?: number) =>
      wrap(realSetTimeout(handler, timeout))) as typeof globalThis.setTimeout);

    const harness = makeHarness();
    const stop = start(harness);

    expect(unrefed).toHaveLength(3);
    expect(unrefed).toEqual([true, true, true]);
    stop();
  });

  it('reports its runtime status', async () => {
    vi.useFakeTimers();
    const harness = makeHarness();
    const before = getSchedulerStatus(harness.ctx);
    expect(before).toEqual({
      running: false,
      lastSyncAt: null,
      lastSyncError: null,
      nextSyncInMs: null,
      lastRecoveryAt: null,
    });

    start(harness);
    const running = getSchedulerStatus(harness.ctx);
    expect(running.running).toBe(true);
    expect(running.nextSyncInMs).toBeGreaterThanOrEqual(0);

    await vi.advanceTimersByTimeAsync(5_000);
    const afterSync = getSchedulerStatus(harness.ctx);
    expect(afterSync.lastSyncAt).not.toBeNull();
    expect(afterSync.nextSyncInMs).toBeGreaterThan(0);
  });
});