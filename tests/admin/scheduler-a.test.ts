/**
 * Regression coverage for the A2/A3 cooldown-recovery fixes:
 * A2 — a failed recovery probe gets a real backoff (5 min floor) instead of
 * `cooldownMs: 0`, while `recordProviderFailure` keeps the deadline monotonic;
 * A3 — the sweep selects on `enabled && cooldownUntil <= now`, so network/timeout
 * failures (`status='error'` with a live cooldown) are probed back too.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sync = vi.hoisted(() => ({
  probes: [] as Array<{ providerId: string; cooldownMs: number; timeoutMs: number | undefined }>,
  /** When false the mocked probe reports an upstream failure. */
  probeOk: true,
}));

vi.mock('../../src/admin/sync.js', () => ({
  syncAllEnabledProviders: async () => ({
    added: 0,
    updated: 0,
    removed: 0,
    total: 0,
    providerId: '',
    syncedAt: Date.now(),
    latencyMs: 1,
    providers: [],
  }),
  probeAndRecord: async (
    _ctx: unknown,
    provider: { id: string },
    options: { cooldownMs: number; timeoutMs?: number },
  ) => {
    sync.probes.push({ providerId: provider.id, cooldownMs: options.cooldownMs, timeoutMs: options.timeoutMs });
    return sync.probeOk
      ? { ok: true, status: 200, latencyMs: 1, models: [], catalogLocated: true, error: '', detail: null }
      : {
          ok: false,
          status: 500,
          latencyMs: 3,
          models: [],
          catalogLocated: false,
          error: 'Upstream request failed (HTTP 500)',
          detail: 'boom',
        };
  },
}));

import { resetSchedulerStatus, startScheduler } from '../../src/admin/scheduler.js';
import type { AppContext } from '../../src/core/context.js';
import type { ProviderRow } from '../../src/types.js';
import { createTestDb } from '../helpers.js';
import { provider } from '../helpers.js';

interface FakeRepo {
  providers: ProviderRow[];
  settings: Record<string, string>;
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
}

function makeHarness(providers: ProviderRow[], settings: Record<string, string> = {}): FakeHarness {
  const stored: Record<string, string> = { auto_sync_models: 'false', ...settings };
  const emitted: string[] = [];
  const repo: FakeRepo = {
    providers,
    settings: stored,
    updates: [],
    cleared: [],
    getBool(key) {
      return stored[key] === 'true';
    },
    getInt(key, fallback) {
      const parsed = Number.parseInt(stored[key] ?? '', 10);
      return Number.isFinite(parsed) ? parsed : fallback;
    },
    listProviders() {
      return repo.providers;
    },
    purgeExpiredSessions() {},
    updateProvider(id, patch) {
      repo.updates.push({ id, patch });
      const row = repo.providers.find((candidate) => candidate.id === id);
      if (row) Object.assign(row, patch);
    },
    // B13: the scheduler clears a lapsed cooldown through this conditional write.
    clearLapsedProviderCooldown(id) {
      const row = repo.providers.find((candidate) => candidate.id === id);
      if (!row || row.cooldownUntil === null || row.cooldownUntil > Date.now()) return false;
      repo.cleared.push(id);
      Object.assign(row, { cooldownUntil: null, status: 'ok' });
      return true;
    },
  };
  const ctx = {
    config: { providerAllowPrivateHosts: false },
    repo,
    events: { emitProvider: (event: { providerId: string }) => emitted.push(event.providerId) },
    logger: { info: () => {}, warn: () => {} },
  } as unknown as AppContext;
  return { ctx, repo, emitted };
}

const stops: Array<() => void> = [];

function start(harness: FakeHarness): void {
  stops.push(startScheduler(harness.ctx));
}

beforeEach(() => {
  sync.probes = [];
  sync.probeOk = true;
  resetSchedulerStatus();
});

afterEach(() => {
  while (stops.length > 0) stops.pop()!();
  vi.useRealTimers();
});

describe('A3 recovery selection', () => {
  it('probes every enabled provider with an expired cooldown, whatever the status column', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const harness = makeHarness([
      // Network/timeout failures store `status='error'` together with a live cooldown.
      provider('error-expired', { status: 'error', cooldownUntil: now - 1 }),
      provider('cooldown-expired', { status: 'cooldown', cooldownUntil: now - 5_000 }),
      provider('error-future', { status: 'error', cooldownUntil: now + 60_000 }),
      provider('disabled', { status: 'error', cooldownUntil: now - 1, enabled: false }),
      provider('no-cooldown', { status: 'ok', cooldownUntil: null }),
    ]);
    start(harness);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(sync.probes.map((probe) => probe.providerId)).toEqual(['error-expired', 'cooldown-expired']);
    // A successful probe clears the (lapsed) cooldown and reports the recovery.
    expect(harness.repo.cleared).toEqual(['error-expired', 'cooldown-expired']);
    expect(harness.emitted).toEqual(['error-expired', 'cooldown-expired']);
  });

  it('clears the cooldown of a recovered error-status provider', async () => {
    vi.useFakeTimers();
    const harness = makeHarness([provider('p1', { status: 'error', cooldownUntil: Date.now() - 1 })]);
    start(harness);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(harness.repo.cleared).toEqual(['p1']);
    expect(harness.repo.providers[0]).toMatchObject({ status: 'ok', cooldownUntil: null });
  });
});

describe('A2 failed recovery probe backoff', () => {
  it('passes a five minute floor instead of 0', async () => {
    vi.useFakeTimers();
    sync.probeOk = false;
    const harness = makeHarness([provider('p1', { status: 'cooldown', cooldownUntil: Date.now() - 1 })]);
    start(harness);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(sync.probes).toHaveLength(1);
    expect(sync.probes[0]!.cooldownMs).toBe(5 * 60 * 1000);
    // The cheap recovery deadline is still applied.
    expect(sync.probes[0]!.timeoutMs).toBe(5_000);
  });

  it('never shortens a longer configured provider_cooldown_ms', async () => {
    vi.useFakeTimers();
    sync.probeOk = false;
    const harness = makeHarness(
      [provider('p1', { status: 'cooldown', cooldownUntil: Date.now() - 1 })],
      { provider_cooldown_ms: '3600000' },
    );
    start(harness);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(sync.probes[0]!.cooldownMs).toBe(3_600_000);
  });

  it('keeps the stored cooldown monotonic across a shorter retry', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const db = createTestDb('okr-a2-');
    try {
      const t0 = Date.parse('2026-01-01T00:00:00Z');
      vi.setSystemTime(t0);
      db.repo.createProvider({ id: 'p1', name: 'p1', baseUrl: 'https://p1.example.com/v1', apiKey: 'sk-key' });

      db.repo.recordProviderFailure('p1', null, 'unreachable', 5 * 60 * 1000);
      expect(db.repo.getProvider('p1')?.cooldownUntil).toBe(t0 + 5 * 60 * 1000);

      // A later, shorter retry (or a `cooldownMs: 0` probe) must not lower the deadline.
      vi.setSystemTime(t0 + 1_000);
      db.repo.recordProviderFailure('p1', null, 'unreachable', 0);
      expect(db.repo.getProvider('p1')?.cooldownUntil).toBe(t0 + 5 * 60 * 1000);

      // Once the deadline has passed, the next failure re-arms it with the full backoff.
      vi.setSystemTime(t0 + 5 * 60 * 1000 + 1);
      db.repo.recordProviderFailure('p1', null, 'unreachable', 10 * 60 * 1000);
      expect(db.repo.getProvider('p1')?.cooldownUntil).toBe(t0 + 5 * 60 * 1000 + 1 + 10 * 60 * 1000);
    } finally {
      db.cleanup();
      vi.useRealTimers();
    }
  });
});
