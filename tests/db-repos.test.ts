import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AttemptRow, RequestLogRow } from '../src/types.js';
import { Repo } from '../src/db/repos.js';
import { createTestDb, type TestDb } from './helpers.js';

let db: TestDb;

beforeEach(() => {
  db = createTestDb('okr-repo-');
});

afterEach(() => {
  db.cleanup();
});

function makeLog(overrides: Partial<RequestLogRow> & { id: string }): RequestLogRow {
  return {
    ts: Date.now(),
    keyId: 'k1',
    keyName: 'e2e',
    providerId: 'p1',
    providerName: 'Primary',
    model: 'a/model',
    surface: 'chat',
    stream: false,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: 10,
    ttfbMs: 5,
    inputTokens: 1,
    outputTokens: 2,
    totalTokens: 3,
    reasoningTokens: 0,
    cachedTokens: 0,
    attempts: 1,
    clientIp: '127.0.0.1',
    userAgent: 'test',
    ...overrides,
  };
}

function makeAttempt(overrides: Partial<AttemptRow> & { id: string; requestId: string }): AttemptRow {
  return {
    ts: Date.now(),
    providerId: 'p1',
    providerName: 'Primary',
    attempt: 1,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: 5,
    ...overrides,
  };
}

describe('repo: sessions', () => {
  it('deleteOtherSessions removes every other session, past the LIMIT 50', () => {
    for (let index = 0; index < 60; index += 1) {
      db.repo.createSession({ id: `s${index}`, ttlMs: 60_000, clientIp: null, userAgent: null });
    }
    expect(db.repo.listSessions()).toHaveLength(50); // the list view is capped on purpose

    expect(db.repo.deleteOtherSessions('s0')).toBe(59);
    expect(db.repo.getSession('s0')).not.toBeNull();
    expect(db.repo.listSessions()).toHaveLength(1);

    expect(db.repo.deleteOtherSessions(null)).toBe(1);
    expect(db.repo.listSessions()).toHaveLength(0);
  });
});

describe('repo: stats', () => {
  it('reports exact requestsLast60s/errorsLast60s independent of the bucket size', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'recent-ok', ts: now - 1_000, ok: true, status: 200 }));
    db.repo.insertLog(makeLog({ id: 'recent-err', ts: now - 2_000, ok: false, status: 500, errorCode: 'boom' }));
    db.repo.insertLog(makeLog({ id: 'old-err', ts: now - 120_000, ok: false, status: 500, errorCode: 'boom' }));

    const stats = db.repo.statsOverview(3_600_000, 60_000, 0);
    expect(stats.totals.requests).toBe(3);
    expect(stats.totals.errors).toBe(2);
    expect(stats.requestsLast60s).toBe(2);
    expect(stats.errorsLast60s).toBe(1);
  });

  it('computes latency percentiles from the window', () => {
    for (const [index, latency] of [10, 20, 30, 40, 50].entries()) {
      db.repo.insertLog(makeLog({ id: `l${index}`, latencyMs: latency, ts: Date.now() - 1_000 }));
    }
    const stats = db.repo.statsOverview(3_600_000, 60_000, 0);
    expect(stats.totals.p50LatencyMs).toBe(30);
    expect(stats.totals.p95LatencyMs).toBe(50);
  });
});

describe('repo: audit retention', () => {
  it('deleteAuditBefore prunes by timestamp', () => {
    db.repo.audit('dashboard', 'a', null, null);
    db.repo.audit('dashboard', 'b', null, null);
    expect(db.repo.deleteAuditBefore(Date.now() - 60_000)).toBe(0);
    expect(db.repo.deleteAuditBefore(Date.now() + 1_000)).toBe(2);
    expect(db.repo.listAudit()).toHaveLength(0);
  });
});

describe('repo: log queries', () => {
  it('honours since: 0 and treats % / _ in search as literals', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'l1', ts: now - 5_000, model: 'a%b' }));
    db.repo.insertLog(makeLog({ id: 'l2', ts: now - 4_000, model: 'axb' }));
    db.repo.insertLog(makeLog({ id: 'l3', ts: now - 3_000, model: 'plain' }));

    expect(db.repo.listLogs({ since: 0 }).total).toBe(3);
    expect(db.repo.listLogs({ search: '%' }).total).toBe(1);
    expect(db.repo.listLogs({ search: '%' }).rows[0]?.model).toBe('a%b');
    expect(db.repo.listLogs({ search: '_' }).total).toBe(0);
    expect(db.repo.listLogs({ since: 0, until: now - 3_500 }).total).toBe(2);
    expect(db.repo.listLogs({ ok: false }).total).toBe(0);
  });

  it('deleteLogsBefore cascades into request_attempts', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'x', ts: now }));
    db.repo.insertAttempt(makeAttempt({ id: 'a1', requestId: 'x', ts: now }));
    expect(db.repo.deleteLogsBefore(now + 1)).toBe(1);
    expect(db.repo.listAttempts('x')).toHaveLength(0);
  });
});

describe('repo: api key rotation', () => {
  it('swaps the plaintext while preserving identity and counters', () => {
    const { row, plaintext } = db.repo.createApiKey('laptop');
    db.repo.touchApiKey(row.id);
    db.repo.touchApiKey(row.id);

    const replacement = 'okr-ffffffffffffffffffffffffffffffff';
    const rotated = db.repo.rotateApiKey(row.id, replacement);
    expect(rotated?.id).toBe(row.id);
    expect(rotated?.name).toBe('laptop');
    expect(rotated?.requestCount).toBe(2);
    expect(rotated?.keyHash).not.toBe(row.keyHash);
    expect(rotated?.keyPrefix).toBe('okr-ffff');
    expect(rotated?.keySuffix).toBe('ffff');

    expect(db.repo.findApiKeyByPlaintext(plaintext)).toBeNull();
    expect(db.repo.findApiKeyByPlaintext(replacement)?.id).toBe(row.id);
    expect(db.repo.rotateApiKey('missing', replacement)).toBeNull();
  });
});

describe('repo: prepared-statement cache (OPT-01)', () => {
  it('prepares each distinct SQL string once', () => {
    const db2 = createTestDb('okr-cache-');
    try {
      const original = db2.handle.db.prepare.bind(db2.handle.db);
      let prepares = 0;
      (db2.handle.db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
        prepares += 1;
        return original(sql);
      };
      const repo = new Repo(db2.handle.db);
      repo.insertLog(makeLog({ id: 'c1' }));
      repo.insertLog(makeLog({ id: 'c2' }));
      expect(prepares).toBe(1);
      repo.insertLog(makeLog({ id: 'c3' }));
      expect(prepares).toBe(1);
      // A different statement still gets prepared (and cached) on first use.
      repo.getLog('c1');
      expect(prepares).toBe(2);
      repo.getLog('c2');
      expect(prepares).toBe(2);
    } finally {
      db2.cleanup();
    }
  });
});

describe('repo: transactions', () => {
  it('rolls back every statement when the body throws', () => {
    expect(() =>
      db.repo.transaction(() => {
        db.repo.createProvider({ id: 'p1', name: 'P1', baseUrl: 'http://x/v1', apiKey: 'k' });
        db.repo.upsertModel({ id: 'm1' });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(db.repo.listProviders()).toHaveLength(0);
    expect(db.repo.listModels()).toHaveLength(0);
  });

  it('joins an outer transaction instead of opening a nested one', () => {
    const result = db.repo.transaction(() => {
      db.repo.upsertModel({ id: 'outer' });
      return db.repo.transaction(() => {
        db.repo.upsertModel({ id: 'inner' });
        return 'done';
      });
    });
    expect(result).toBe('done');
    expect(db.repo.listModels().map((model) => model.id).sort()).toEqual(['inner', 'outer']);
  });
});

describe('repo: bulk model writes (AD-05)', () => {
  it('updates and deletes in one set-based statement', () => {
    db.repo.upsertModel({ id: 'a' });
    db.repo.upsertModel({ id: 'b' });
    db.repo.upsertModel({ id: 'c' });

    expect(db.repo.setModelsEnabled(['a', 'b', 'missing'], false)).toBe(2);
    expect(db.repo.enabledModelIds()).toEqual(['c']);
    expect(db.repo.setModelsEnabled(['a', 'c'], true)).toBe(2);
    expect(db.repo.enabledModelIds().sort()).toEqual(['a', 'c']);

    expect(db.repo.deleteModels(['a', 'nope'])).toBe(1);
    expect(db.repo.setModelsEnabled([], false)).toBe(0);
    expect(db.repo.deleteModels([])).toBe(0);
  });
});

describe('repo: provider delete cascade (AD-02)', () => {
  it('removes the provider and its models together', () => {
    db.repo.createProvider({ id: 'p1', name: 'P1', baseUrl: 'http://x/v1', apiKey: 'k' });
    db.repo.createProvider({ id: 'p2', name: 'P2', baseUrl: 'http://y/v1', apiKey: 'k' });
    db.repo.upsertModel({ id: 'owned-1', providerId: 'p1', source: 'sync' });
    db.repo.upsertModel({ id: 'owned-2', providerId: 'p1', source: 'sync' });
    db.repo.upsertModel({ id: 'other', providerId: 'p2', source: 'sync' });
    db.repo.upsertModel({ id: 'manual' });

    expect(db.repo.deleteProviderWithModels('p1')).toEqual({ deleted: true, modelsRemoved: 2 });
    expect(db.repo.getProvider('p1')).toBeNull();
    expect(db.repo.listModels().map((model) => model.id).sort()).toEqual(['manual', 'other']);
    expect(db.repo.deleteModelsByProvider('p1')).toBe(0);
  });
});

describe('repo: provider failure cooldown (GW-15)', () => {
  const cooled = [null, 302, 408, 409, 425, 429, 500, 503, 529];
  const notCooled = [400, 401, 403, 404, 422];

  it('cools down retryable failures, including network errors and redirects', () => {
    for (const [index, status] of cooled.entries()) {
      const id = `cool-${index}`;
      db.repo.createProvider({ id, name: id, baseUrl: 'http://x/v1', apiKey: 'k' });
      db.repo.recordProviderFailure(id, status, 'nope', 60_000);
      const row = db.repo.getProvider(id)!;
      expect(row.cooldownUntil, `status=${status}`).toBeGreaterThan(Date.now());
      expect(row.failureCount).toBe(1);
    }
  });

  it('leaves client errors without a cooldown', () => {
    for (const [index, status] of notCooled.entries()) {
      const id = `hard-${index}`;
      db.repo.createProvider({ id, name: id, baseUrl: 'http://x/v1', apiKey: 'k' });
      db.repo.recordProviderFailure(id, status, 'nope', 60_000);
      const row = db.repo.getProvider(id)!;
      expect(row.cooldownUntil, `status=${status}`).toBeNull();
      expect(row.status).toBe('error');
    }
  });

  it('keeps the cooldown status only for rate-limit style failures', () => {
    db.repo.createProvider({ id: 'rl', name: 'rl', baseUrl: 'http://x/v1', apiKey: 'k' });
    db.repo.recordProviderFailure('rl', 429, 'slow down', 60_000);
    expect(db.repo.getProvider('rl')?.status).toBe('cooldown');

    db.repo.createProvider({ id: 'net', name: 'net', baseUrl: 'http://x/v1', apiKey: 'k' });
    db.repo.recordProviderFailure('net', null, 'unreachable', 60_000);
    expect(db.repo.getProvider('net')?.status).toBe('error');
    expect(db.repo.getProvider('net')?.cooldownUntil).toBeGreaterThan(Date.now());
  });
});

describe('repo: upsert with a known row (OPT-10)', () => {
  it('does not re-read the row and reports the same shape as before', () => {
    const created = db.repo.upsertModel({ id: 'a/model', name: 'A', capabilities: undefined });
    expect(created.created).toBe(true);
    expect(created.row.name).toBe('A');
    expect(created.row.enabled).toBe(true);
    expect(db.repo.getModel('a/model')).toEqual(created.row);

    const known = db.repo.getModel('a/model');
    const updated = db.repo.upsertModel({ id: 'a/model', name: 'A v2', enabled: false }, known);
    expect(updated.created).toBe(false);
    expect(updated.row.name).toBe('A v2');
    expect(updated.row.enabled).toBe(false);
    expect(db.repo.getModel('a/model')).toEqual(updated.row);

    // `known: null` claims "does not exist yet" and must not fall back to a read.
    const missing = db.repo.upsertModel({ id: 'b/model', name: 'B' }, null);
    expect(missing.created).toBe(true);
    expect(db.repo.getModel('b/model')?.name).toBe('B');
  });
});

describe('repo: stats percentiles (OPT-03)', () => {
  const reference = (values: number[], p: number): number => {
    if (values.length === 0) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
  };

  it('matches the nearest-rank definition and ignores null latencies', () => {
    const empty = db.repo.statsOverview(3_600_000, 60_000, 0);
    expect(empty.totals.p50LatencyMs).toBe(0);
    expect(empty.totals.p95LatencyMs).toBe(0);

    const latencies: Array<number | null> = [1, 7, 3, null, 99, 42, 5, 13, 8, 21];
    latencies.forEach((latency, index) => {
      db.repo.insertLog(makeLog({ id: `p${index}`, latencyMs: latency, ts: Date.now() - 1_000 }));
    });
    const present = latencies.filter((value): value is number => value !== null);
    const stats = db.repo.statsOverview(3_600_000, 60_000, 0);
    expect(stats.totals.p50LatencyMs).toBe(reference(present, 50));
    expect(stats.totals.p95LatencyMs).toBe(reference(present, 95));
    expect(stats.totals.p50LatencyMs).toBe(8);
    expect(stats.totals.p95LatencyMs).toBe(99);
  });

  it('is stable for single-row and off-window data', () => {
    db.repo.insertLog(makeLog({ id: 'only', latencyMs: 250, ts: Date.now() - 1_000 }));
    db.repo.insertLog(makeLog({ id: 'old', latencyMs: 9_000, ts: Date.now() - 90 * 24 * 60 * 60 * 1000 }));
    const stats = db.repo.statsOverview(3_600_000, 60_000, 0);
    expect(stats.totals.p50LatencyMs).toBe(250);
    expect(stats.totals.p95LatencyMs).toBe(250);
    expect(stats.totals.requests).toBe(1);
  });
});

describe('repo: schema indexes (OPT-02)', () => {
  it('creates an index for every hot predicate', () => {
    const names = new Set(
      (db.handle.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
        (row) => row.name,
      ),
    );
    for (const index of [
      'idx_sessions_expires',
      'idx_models_enabled',
      'idx_models_provider',
      'idx_api_keys_active',
      'idx_providers_enabled',
      'idx_request_logs_ts_ok',
    ]) {
      expect(names.has(index), index).toBe(true);
    }
  });
});

describe('repo: hot-path existence helpers (OPT-04)', () => {
  it('keeps hasEnabledModel/countActiveApiKeys consistent with the row lists', () => {
    expect(db.repo.hasEnabledModel()).toBe(false);
    expect(db.repo.countActiveApiKeys()).toBe(0);
    db.repo.upsertModel({ id: 'm1' });
    const { row } = db.repo.createApiKey('laptop');
    expect(db.repo.hasEnabledModel()).toBe(true);
    expect(db.repo.hasEnabledModel()).toBe(db.repo.enabledModelIds().length > 0);
    expect(db.repo.countActiveApiKeys()).toBe(1);
    expect(db.repo.hasActiveApiKey()).toBe(true);

    db.repo.updateApiKey(row.id, { revoked: true, enabled: false });
    expect(db.repo.countActiveApiKeys()).toBe(0);
    expect(db.repo.hasActiveApiKey()).toBe(false);

    db.repo.updateModel('m1', { enabled: false });
    expect(db.repo.hasEnabledModel()).toBe(false);
  });
});

describe('repo: enabled-model count (A6)', () => {
  it('countEnabledModels counts only enabled models and matches enabledModelIds().length', () => {
    expect(db.repo.countEnabledModels()).toBe(0);
    expect(db.repo.countEnabledModels()).toBe(db.repo.enabledModelIds().length);

    for (const id of ['a', 'b', 'c']) db.repo.upsertModel({ id });
    db.repo.updateModel('b', { enabled: false });
    expect(db.repo.countEnabledModels()).toBe(2);
    expect(db.repo.countEnabledModels()).toBe(db.repo.enabledModelIds().length);

    db.repo.deleteModel('a');
    db.repo.updateModel('c', { enabled: false });
    expect(db.repo.countEnabledModels()).toBe(0);
    expect(db.repo.countEnabledModels()).toBe(db.repo.enabledModelIds().length);
    expect(db.repo.hasEnabledModel()).toBe(false);

    db.repo.setModelsEnabled(['b'], true);
    expect(db.repo.countEnabledModels()).toBe(1);
    expect(db.repo.countEnabledModels()).toBe(db.repo.enabledModelIds().length);
  });
});
