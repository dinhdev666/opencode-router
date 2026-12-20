/**
 * B-30: `syncAllEnabledProviders` resolves with per-provider `ok:false` outcomes, so
 * `maybeSync` must derive `lastSyncError` from those outcomes instead of always
 * reporting a healthy scheduler.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSchedulerStatus, resetSchedulerStatus, startScheduler } from '../../src/admin/scheduler.js';
import type { AppContext } from '../../src/core/context.js';
import { provider } from '../helpers.js';

const sync = vi.hoisted(() => ({
  result: null as unknown,
}));

vi.mock('../../src/admin/sync.js', () => ({
  syncAllEnabledProviders: async () => sync.result,
  probeAndRecord: async () => ({
    ok: true,
    status: 200,
    latencyMs: 1,
    models: [],
    catalogLocated: true,
    error: '',
    detail: null,
  }),
}));

function harness(): AppContext {
  const settings: Record<string, string> = {
    auto_sync_models: 'true',
    model_sync_interval_ms: '300000',
  };
  const repo = {
    getBool: (key: string) => settings[key] === 'true',
    getInt: (key: string, fallback: number) => {
      const parsed = Number.parseInt(settings[key] ?? '', 10);
      return Number.isFinite(parsed) ? parsed : fallback;
    },
    listProviders: () => [provider('p1')],
    purgeExpiredSessions: () => {},
  };
  return {
    repo,
    events: { emitProvider: () => {} },
    logger: { info: () => {}, warn: () => {} },
  } as unknown as AppContext;
}

const stops: Array<() => void> = [];

function start(ctx: AppContext): void {
  stops.push(startScheduler(ctx));
}

function syncResult(providers: Array<Record<string, unknown>>) {
  return {
    added: 0,
    updated: 0,
    removed: 0,
    total: 0,
    providerId: '',
    syncedAt: Date.now(),
    latencyMs: 0,
    providers,
  };
}

beforeEach(() => {
  resetSchedulerStatus();
  sync.result = null;
});

afterEach(() => {
  while (stops.length > 0) stops.pop()!();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('B-30 scheduler sync error reporting', () => {
  it('records a non-null lastSyncError when every provider sync failed', async () => {
    const ctx = harness();
    sync.result = syncResult([
      {
        providerId: 'p1',
        providerName: 'Primary',
        ok: false,
        warning: null,
        error: 'Upstream request failed while syncing models for provider "Primary"',
        added: 0,
        updated: 0,
        removed: 0,
        total: 0,
        latencyMs: 0,
      },
      {
        providerId: 'p2',
        providerName: 'Secondary',
        ok: false,
        warning: 'Upstream returned no recognizable model list',
        error: null,
        added: 0,
        updated: 0,
        removed: 0,
        total: 0,
        latencyMs: 0,
      },
    ]);
    vi.useFakeTimers();
    start(ctx);
    await vi.advanceTimersByTimeAsync(5_000);

    const status = getSchedulerStatus(ctx);
    expect(status.lastSyncAt).not.toBeNull();
    expect(status.lastSyncError).not.toBeNull();
    expect(status.lastSyncError).toContain('Primary');
    expect(status.lastSyncError).toContain('Upstream request failed');
    expect(status.lastSyncError).toContain('Secondary');
    expect(status.lastSyncError).toContain('no recognizable model list');
  });

  it('clears lastSyncError when every provider succeeded', async () => {
    const ctx = harness();
    sync.result = syncResult([
      {
        providerId: 'p1',
        providerName: 'Primary',
        ok: true,
        warning: null,
        error: null,
        added: 1,
        updated: 0,
        removed: 0,
        total: 1,
        latencyMs: 3,
      },
    ]);
    vi.useFakeTimers();
    start(ctx);
    await vi.advanceTimersByTimeAsync(5_000);

    const status = getSchedulerStatus(ctx);
    expect(status.lastSyncAt).not.toBeNull();
    expect(status.lastSyncError).toBeNull();
  });
});
