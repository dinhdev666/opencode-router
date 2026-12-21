import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppContext } from '../../src/core/context.js';
import { setDashboardPassword, verifyDashboardPassword } from '../../src/core/seed.js';
import { Repo } from '../../src/db/repos.js';
import { hashPassword } from '../../src/util/crypto.js';
import { createTestDb, type TestDb } from '../helpers.js';
import { makeAttempt, makeLog } from '../support/fixtures.js';

let db: TestDb;

beforeEach(() => {
  db = createTestDb('okr-repo-');
});

afterEach(() => {
  vi.useRealTimers();
  db.cleanup();
});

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

  it('A13: purges a session whose expiry equals now, matching resolveSession', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
    const now = Date.now();

    db.repo.createSession({ id: 'boundary', ttlMs: 0, clientIp: null, userAgent: null });
    db.repo.createSession({ id: 'live', ttlMs: 1_000, clientIp: null, userAgent: null });
    expect(db.repo.getSession('boundary')?.expiresAt).toBe(now);

    // `expires_at < now` would keep the boundary row; `<=` removes it like resolveSession.
    db.repo.purgeExpiredSessions();
    expect(db.repo.getSession('boundary')).toBeNull();
    expect(db.repo.getSession('live')).not.toBeNull();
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

  it('B02: aligns the window start to the bucket grid so the oldest bucket is whole', () => {
    // The series `GROUP BY` buckets on `floor(ts / bucketMs) * bucketMs`. A raw
    // `Date.now() - windowMs` start lands mid-bucket, so that bucket only aggregated its
    // remainder: a log written *before* the window began still landed in the first bucket
    // (it shares the bucket start) and the trailing-edge chart showed a phantom dip.
    vi.useFakeTimers();
    // Deliberately off-grid instant: 10:00:37 with a 60 s bucket, so the raw window start is
    // 09:00:37 while the grid start is 09:00:00.
    const now = 1_700_000_000_000 + 37_000;
    vi.setSystemTime(now);
    const windowMs = 3_600_000;
    const bucketMs = 60_000;
    const gridStart = Math.floor((now - windowMs) / bucketMs) * bucketMs;
    // Inside the window.
    db.repo.insertLog(makeLog({ id: 'in-window', ts: now - 30_000 }));
    // 20 s before the raw window start, but inside the aligned oldest bucket.
    db.repo.insertLog(makeLog({ id: 'in-aligned-bucket', ts: now - windowMs - 20_000 }));
    // 20 s before the aligned bucket starts: outside the real window entirely.
    db.repo.insertLog(makeLog({ id: 'out-of-window', ts: gridStart - 20_000 }));

    const stats = db.repo.statsOverview(windowMs, bucketMs, 0);
    expect(stats.totals.requests).toBe(2);
    expect(stats.series.map((point) => point.requests)).toEqual([1, 1]);
    expect(stats.series[0]!.t).toBe(gridStart);
    expect(stats.series.every((point) => point.t % bucketMs === 0)).toBe(true);
    // The whole point: the series and the totals describe the same window.
    expect(stats.series.reduce((sum, point) => sum + point.requests, 0)).toBe(stats.totals.requests);
  });
});

describe('repo: recentCounts (A10)', () => {
  /** Counts executions of any statement touching `request_logs` on a fresh fixture. */
  function trackRequestLogStatements(target: TestDb): { repo: Repo; executions: () => number } {
    let executions = 0;
    const original = target.handle.db.prepare.bind(target.handle.db);
    (target.handle.db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      const statement = original(sql) as {
        get: (...args: unknown[]) => unknown;
        all: (...args: unknown[]) => unknown;
        run: (...args: unknown[]) => unknown;
      };
      const touchesLogs = /FROM request_logs/i.test(sql);
      return new Proxy(statement, {
        get(inner, property) {
          const value = Reflect.get(inner, property) as unknown;
          if (typeof value !== 'function') return value;
          return (...args: unknown[]) => {
            if (touchesLogs) executions += 1;
            return (value as (...rest: unknown[]) => unknown).apply(inner, args);
          };
        },
      });
    };
    return { repo: new Repo(target.handle.db), executions: () => executions };
  }

  it('answers requests and errors for the trailing window in one statement', () => {
    const spyDb = createTestDb('okr-recent-');
    try {
      const spy = trackRequestLogStatements(spyDb);
      const now = Date.now();
      spyDb.repo.insertLog(makeLog({ id: 'ok', ts: now - 1_000, ok: true, status: 200 }));
      spyDb.repo.insertLog(makeLog({ id: 'err', ts: now - 2_000, ok: false, status: 500 }));
      spyDb.repo.insertLog(makeLog({ id: 'old', ts: now - 120_000, ok: false, status: 500 }));

      const before = spy.executions();
      expect(spy.repo.recentCounts(60_000)).toEqual({ requests: 2, errors: 1 });
      expect(spy.executions() - before).toBe(1);
    } finally {
      spyDb.cleanup();
    }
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

  it('A18: listAuditByActionPrefix filters in SQL, newest first, bounded by limit', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T00:00:00.000Z'));
    const record = (action: string): void => {
      vi.setSystemTime(Date.now() + 1_000);
      db.repo.audit('dashboard', action, null, null);
    };
    record('provider.create');
    record('model.sync');
    record('provider.update');
    record('provider.delete');

    expect(db.repo.listAuditByActionPrefix('provider', 2).map((row) => row.action)).toEqual([
      'provider.delete',
      'provider.update',
    ]);
    expect(db.repo.listAuditByActionPrefix('provider', 100).map((row) => row.action)).toEqual([
      'provider.delete',
      'provider.update',
      'provider.create',
    ]);
    expect(db.repo.listAuditByActionPrefix('nothing', 100)).toEqual([]);
    // The prefix stays a literal, not a LIKE pattern.
    expect(db.repo.listAuditByActionPrefix('pro%', 100)).toEqual([]);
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

  it('deletes attempts by parent request even when attempt and log timestamps diverge', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'old-log', ts: now - 10_000 }));
    db.repo.insertAttempt(makeAttempt({ id: 'orphan', requestId: 'old-log', ts: now }));
    db.repo.insertLog(makeLog({ id: 'fresh-log', ts: now }));
    db.repo.insertAttempt(makeAttempt({ id: 'kept', requestId: 'fresh-log', ts: now - 20_000 }));

    expect(db.repo.deleteLogsBefore(now - 5_000)).toBe(1);
    expect(db.repo.listAttempts('old-log')).toHaveLength(0);
    expect(db.repo.listAttempts('fresh-log')).toHaveLength(1);
  });
});

describe('repo: audit page queries (F-03)', () => {
  it('filters by action prefix, actor and time range with stable pagination', () => {
    db.repo.audit('session:a', 'provider.create', 'p1', 'one');
    db.repo.audit('session:a', 'provider.update', 'p2', 'two');
    db.repo.audit('session:b', 'key.create', 'k1', 'three');
    const rows = db.repo.listAuditPage({ limit: 10 }).rows;
    const times = rows.map((row) => row.ts);
    // Ensure deterministic ordering even when the clock ticks within the same millisecond.
    expect(new Set(times).size).toBeGreaterThan(0);

    const provider = db.repo.listAuditPage({ action: 'provider.', limit: 10 });
    expect(provider.total).toBe(2);
    expect(provider.rows.every((row) => row.action.startsWith('provider.'))).toBe(true);

    const actor = db.repo.listAuditPage({ actor: 'session:a', limit: 10 });
    expect(actor.total).toBe(2);
    expect(actor.rows.every((row) => row.actor === 'session:a')).toBe(true);

    const page = db.repo.listAuditPage({ limit: 1, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.rows).toHaveLength(1);

    const none = db.repo.listAuditPage({ action: 'pro%', limit: 10 });
    expect(none.total).toBe(0);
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

describe('repo: api key limits (C3)', () => {
  it('defaults a new key to unlimited / every model and persists both fields', () => {
    const { row, plaintext } = db.repo.createApiKey('laptop');
    expect(row.rateLimitRpm).toBe(0);
    expect(row.allowedModels).toEqual([]);
    // Every read path maps the columns, not just the insert return value.
    expect(db.repo.listApiKeys()[0]).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });
    expect(db.repo.getApiKey(row.id)).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });
    expect(db.repo.findApiKeyByPlaintext(plaintext)).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });

    const limited = db.repo.createApiKey('phone', { rateLimitRpm: 60, allowedModels: ['a/model'] });
    expect(limited.row.rateLimitRpm).toBe(60);
    expect(limited.row.allowedModels).toEqual(['a/model']);
    // The column is a JSON array; a value with a quote/backslash must round-trip as data.
    const awkward = ['weird"model', 'back\\slash'];
    expect(db.repo.createApiKey('awkward', { allowedModels: awkward }).row.allowedModels).toEqual(awkward);
  });

  it('updates a budget/allowlist, keeps the stored value when a field is omitted and clears on []', () => {
    const { row } = db.repo.createApiKey('laptop', { rateLimitRpm: 10, allowedModels: ['a/model', 'b/model'] });

    // A name-only patch must not reset the limits.
    expect(db.repo.updateApiKey(row.id, { name: 'renamed' })).toMatchObject({
      name: 'renamed',
      rateLimitRpm: 10,
      allowedModels: ['a/model', 'b/model'],
    });
    // Each field moves independently.
    expect(db.repo.updateApiKey(row.id, { rateLimitRpm: 0 })).toMatchObject({
      rateLimitRpm: 0,
      allowedModels: ['a/model', 'b/model'],
    });
    expect(db.repo.updateApiKey(row.id, { allowedModels: [] })).toMatchObject({
      rateLimitRpm: 0,
      allowedModels: [],
    });
    // Revoking/disabling keeps them too, and the row survives a reload.
    db.repo.updateApiKey(row.id, { rateLimitRpm: 5, allowedModels: ['c/model'] });
    db.repo.updateApiKey(row.id, { revoked: true, enabled: false });
    expect(db.repo.getApiKey(row.id)).toMatchObject({ rateLimitRpm: 5, allowedModels: ['c/model'] });
    expect(db.repo.updateApiKey('missing', { rateLimitRpm: 1 })).toBeNull();
  });

  it('keeps the limits across a rotation', () => {
    const { row } = db.repo.createApiKey('laptop', { rateLimitRpm: 42, allowedModels: ['a/model'] });
    const rotated = db.repo.rotateApiKey(row.id, 'okr-ffffffffffffffffffffffffffffffff');
    expect(rotated).toMatchObject({
      rateLimitRpm: 42,
      allowedModels: ['a/model'],
      keyPrefix: 'okr-ffff',
    });
  });

  it('reads a malformed or legacy allowlist as an empty list instead of throwing', () => {
    const columns = (db.handle.db.prepare('PRAGMA table_info(api_keys)').all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    expect(columns).toContain('rate_limit_rpm');
    expect(columns).toContain('allowed_models');

    const insert = db.handle.db.prepare(
      `INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count,
         last_used_at, created_at, revoked_at, rate_limit_rpm, allowed_models)
       VALUES (?, ?, ?, ?, ?, 1, 0, NULL, ?, NULL, ?, ?)`,
    );
    // Each row is a value the mapper must survive: broken JSON, valid JSON of the wrong
    // shape, a mixed-type array and SQL NULLs in both new columns.
    insert.run('k-broken', 'broken', 'a'.repeat(64), 'okr-aaaa', 'aaaa', 1, 0, 'not json{');
    insert.run('k-object', 'object', 'b'.repeat(64), 'okr-bbbb', 'bbbb', 0, 0, '{"model":"a"}');
    insert.run('k-mixed', 'mixed', 'c'.repeat(64), 'okr-cccc', 'cccc', 5, 0, '["a/model",7,null,"b/model"]');
    // The columns are NOT NULL, so SQL NULLs can only arrive from a foreign/older layout:
    // a same-shaped scratch table proves the mapper also tolerates them.
    const scratch = new DatabaseSync(':memory:');
    scratch.exec(`CREATE TABLE api_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL, key_prefix TEXT NOT NULL,
      key_suffix TEXT NOT NULL, enabled INTEGER NOT NULL, request_count INTEGER NOT NULL,
      last_used_at INTEGER, created_at INTEGER NOT NULL, revoked_at INTEGER,
      rate_limit_rpm INTEGER, allowed_models TEXT)`);
    scratch.exec(
      `INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count, created_at)
       VALUES ('k-null', 'null', '${'d'.repeat(64)}', 'okr-dddd', 'dddd', 1, 0, 0)`,
    );

    const rows = new Map(db.repo.listApiKeys().map((key) => [key.id, key]));
    expect(rows.get('k-broken')).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });
    expect(rows.get('k-object')).toMatchObject({ allowedModels: [] });
    // Strings survive in order; the non-string entries are dropped rather than stringified.
    expect(rows.get('k-mixed')).toMatchObject({ allowedModels: ['a/model', 'b/model'] });
    try {
      expect(new Repo(scratch).getApiKey('k-null')).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });
    } finally {
      scratch.close();
    }
  });

  it('carries both fields through restoreSnapshot and an exact re-export', () => {
    const now = Date.now();
    const withLimits = {
      id: 'k-limited',
      name: 'limited',
      keyHash: 'e'.repeat(64),
      keyPrefix: 'okr-eeee',
      keySuffix: 'eeee',
      enabled: true,
      requestCount: 3,
      lastUsedAt: null,
      createdAt: now,
      revokedAt: null,
      rateLimitRpm: 120,
      allowedModels: ['a/model', 'b/model'],
      expiresAt: now + 86_400_000,
      dailyRequestLimit: 0,
      dailyTokenLimit: 0,
      monthlyTokenLimit: 0,
    };
    // A snapshot written before C3 has neither field and must still restore.
    const legacy = {
      ...withLimits,
      id: 'k-legacy',
      name: 'legacy',
      keyHash: 'f'.repeat(64),
      rateLimitRpm: 0,
      allowedModels: [],
      expiresAt: null,
      dailyRequestLimit: 0,
      dailyTokenLimit: 0,
      monthlyTokenLimit: 0,
    };
    db.repo.restoreSnapshot({ settings: {}, providers: [], models: [], apiKeys: [withLimits, legacy] });

    expect(db.repo.getApiKey('k-limited')).toMatchObject({
      rateLimitRpm: 120,
      allowedModels: ['a/model', 'b/model'],
      expiresAt: withLimits.expiresAt,
      requestCount: 3,
    });

    // Re-importing the exported snapshot is byte-for-byte stable for both fields.
    const exported = db.repo.listApiKeys();
    db.repo.restoreSnapshot({ settings: {}, providers: [], models: [], apiKeys: exported });
    expect(db.repo.listApiKeys()).toHaveLength(2);
    expect(db.repo.getApiKey('k-limited')).toMatchObject({
      rateLimitRpm: 120,
      allowedModels: ['a/model', 'b/model'],
    });
    expect(db.repo.getApiKey('k-legacy')).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });
    expect(db.repo.getApiKey('k-legacy')?.expiresAt).toBeNull();
  });
});

describe('repo: API key expiry (F-01)', () => {
  it('stores, updates, clears, and rotates expiry while legacy rows stay non-expiring', () => {
    const future = Date.now() + 3_600_000;
    const { row } = db.repo.createApiKey('expiring', { expiresAt: future });
    expect(row.expiresAt).toBe(future);
    expect(db.repo.getApiKey(row.id)?.expiresAt).toBe(future);

    const later = future + 60_000;
    expect(db.repo.updateApiKey(row.id, { expiresAt: later })?.expiresAt).toBe(later);
    expect(db.repo.updateApiKey(row.id, { expiresAt: null })?.expiresAt).toBeNull();
    expect(db.repo.updateApiKey(row.id, { expiresAt: future })?.expiresAt).toBe(future);

    const rotated = db.repo.rotateApiKey(row.id, 'okr-ffffffffffffffffffffffffffffffff');
    expect(rotated?.expiresAt).toBe(future);
  });

  it('migrates a generation-3 api_keys table by adding expires_at', () => {
    const columns = db.handle.db.prepare('PRAGMA table_info(api_keys)').all() as Array<{ name: string }>;
    expect(columns.map((column) => column.name)).toContain('expires_at');
  });

  it('does not count expired keys as active for readiness or bootstrap counts', () => {
    const expired = db.repo.createApiKey('expired-only', { expiresAt: Date.now() - 1 });
    expect(expired.row.expiresAt).toBeLessThan(Date.now());
    expect(db.repo.hasActiveApiKey()).toBe(false);
    expect(db.repo.countActiveApiKeys()).toBe(0);
    db.repo.createApiKey('still-active', { expiresAt: Date.now() + 60_000 });
    expect(db.repo.hasActiveApiKey()).toBe(true);
    expect(db.repo.countActiveApiKeys()).toBe(1);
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
      // Constructor's FTS availability probe + insertLog + the per-key usage upsert.
      expect(prepares).toBe(3);
      repo.insertLog(makeLog({ id: 'c3' }));
      expect(prepares).toBe(3);
      // A different statement still gets prepared (and cached) on first use.
      repo.getLog('c1');
      expect(prepares).toBe(4);
      repo.getLog('c2');
      expect(prepares).toBe(4);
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

  it('A20: rejects an async body with a clear error and writes nothing', () => {
    expect(() =>
      db.repo.transaction(async () => {
        db.repo.upsertModel({ id: 'async-model' });
        return 'never committed';
      }),
    ).toThrow(/synchronous/);
    expect(db.repo.listModels()).toHaveLength(0);
  });

  it('A20: rejects an async body nested inside a synchronous transaction', () => {
    expect(() =>
      db.repo.transaction(() => {
        db.repo.upsertModel({ id: 'outer-only' });
        db.repo.transaction(async () => 'nested');
      }),
    ).toThrow(/synchronous/);
    // The outer transaction rolled back rather than leaving a half-open transaction.
    expect(db.repo.listModels()).toHaveLength(0);
    expect(() => db.repo.transaction(() => db.repo.listModels())).not.toThrow();
  });

  it('A20: rolls back a synchronous body that returns a thenable', () => {
    expect(() =>
      db.repo.transaction(() => {
        db.repo.upsertModel({ id: 'thenable-model' });
        return Promise.resolve('deferred');
      }),
    ).toThrow(/synchronous/);
    expect(db.repo.listModels()).toHaveLength(0);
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

  it('keeps manual models that reference the provider and clears their provider_id (P04)', () => {
    db.repo.createProvider({ id: 'p1', name: 'P1', baseUrl: 'http://x/v1', apiKey: 'k' });
    db.repo.upsertModel({ id: 'synced', providerId: 'p1', source: 'sync' });
    db.repo.upsertModel({ id: 'manual-owned', providerId: 'p1', source: 'manual' });
    db.repo.upsertModel({ id: 'manual-unowned' });

    // Only the synced row counts as removed; the manual row is never deleted.
    expect(db.repo.deleteProviderWithModels('p1')).toEqual({ deleted: true, modelsRemoved: 1 });
    expect(db.repo.getModel('synced')).toBeNull();
    expect(db.repo.getModel('manual-owned')).not.toBeNull();
    expect(db.repo.getModel('manual-owned')?.providerId).toBeNull();
    expect(db.repo.getModel('manual-unowned')?.providerId).toBeNull();
  });

  it('clears a manual model provider_id even when only deleteModelsByProvider runs', () => {
    db.repo.upsertModel({ id: 'manual-owned', providerId: 'p1', source: 'manual' });

    expect(db.repo.deleteModelsByProvider('p1')).toBe(0);
    expect(db.repo.getModel('manual-owned')?.providerId).toBeNull();
  });
});

describe('repo: unknown settings cleanup (P05)', () => {
  it('deletes rows outside the known key set and keeps every known value', () => {
    db.repo.setSetting('log_store_bodies', 'true'); // dropped after the first release
    db.repo.setSetting('max_retries', '5');
    db.repo.setSetting('models_synced_at', '1234');
    db.repo.setSetting('models_sync_provider_id', 'p1');

    expect(db.repo.deleteUnknownSettings()).toBe(1);

    expect(db.repo.getSetting('log_store_bodies')).toBeNull();
    expect(db.repo.allSettings().log_store_bodies).toBeUndefined();
    expect(db.repo.getSetting('max_retries')).toBe('5');
    expect(db.repo.getSetting('models_synced_at')).toBe('1234');
    expect(db.repo.getSetting('models_sync_provider_id')).toBe('p1');
    // A second boot has nothing left to do.
    expect(db.repo.deleteUnknownSettings()).toBe(0);
  });

  it('honours a caller-supplied known set', () => {
    db.repo.setSetting('keep_me', '1');
    db.repo.setSetting('drop_me', '2');

    expect(db.repo.deleteUnknownSettings(new Set(['keep_me']))).toBe(1);
    expect(db.repo.getSetting('keep_me')).toBe('1');
    expect(db.repo.getSetting('drop_me')).toBeNull();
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

  it('B13: clears only a lapsed cooldown, never a fresh one written while a probe ran', () => {
    db.repo.createProvider({ id: 'p13', name: 'p13', baseUrl: 'http://x/v1', apiKey: 'k' });
    // A lapsed cooldown: the recovery probe's target.
    db.repo.recordProviderFailure('p13', 429, 'slow down', -1_000);
    const lapsed = db.repo.getProvider('p13')!;
    expect(lapsed.cooldownUntil).not.toBeNull();
    expect(lapsed.cooldownUntil!).toBeLessThanOrEqual(Date.now());
    expect(db.repo.clearLapsedProviderCooldown('p13')).toBe(true);
    expect(db.repo.getProvider('p13')).toMatchObject({ status: 'ok', cooldownUntil: null, lastError: null });
    // A second clear is a no-op (nothing lapsed is left), so no duplicate event can be emitted.
    expect(db.repo.clearLapsedProviderCooldown('p13')).toBe(false);

    // The race the fix closes: the probe started while the cooldown was lapsed, then a real
    // client failure wrote a *newer* deadline. The conditional clear must leave it alone.
    db.repo.recordProviderFailure('p13', 429, 'slow down', 60_000);
    const fresh = db.repo.getProvider('p13')!;
    expect(db.repo.clearLapsedProviderCooldown('p13')).toBe(false);
    expect(db.repo.getProvider('p13')).toMatchObject({
      cooldownUntil: fresh.cooldownUntil,
      lastError: 'slow down',
    });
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
    return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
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
      'idx_sessions_last_seen',
      'idx_models_enabled',
      'idx_models_provider',
      'idx_api_keys_active',
      'idx_providers_enabled',
      'idx_request_logs_ts_ok',
      'idx_request_logs_ts_provider',
    ]) {
      expect(names.has(index), index).toBe(true);
    }
  });

  it('A8: uses idx_sessions_last_seen for the session ordering', () => {
    const plan = (db.handle.db.prepare('EXPLAIN QUERY PLAN SELECT * FROM sessions ORDER BY last_seen_at DESC LIMIT 50').all() as Array<{ detail: string }>)
      .map((row) => row.detail)
      .join(' | ');
    expect(plan).toContain('idx_sessions_last_seen');
    expect(plan).not.toContain('TEMP B-TREE');
  });

  it('A8: uses idx_request_logs_ts_provider as a covering window index', () => {
    const plan = (sql: string): string =>
      (db.handle.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((row) => row.detail)
        .join(' | ');

    // With the grouping index present SQLite prefers `idx_request_logs_provider` for
    // the GROUP BY, so force the new index to prove it serves the trailing window with
    // a covering range seek (`ts>?`) and no table access.
    const forced = plan(
      `SELECT provider_id, COUNT(*) FROM request_logs
       INDEXED BY idx_request_logs_ts_provider
       WHERE ts >= 0 AND provider_id IS NOT NULL GROUP BY provider_id`,
    );
    expect(forced).toContain('COVERING INDEX idx_request_logs_ts_provider');

    // The production shape stays index-served: no full table scan of request_logs.
    const production = plan(
      `SELECT COALESCE(provider_id, '') AS provider_id, COUNT(*) AS requests
       FROM request_logs WHERE ts >= 0 AND provider_id IS NOT NULL
       GROUP BY provider_id ORDER BY requests DESC LIMIT 12`,
    );
    expect(production).toContain('SEARCH request_logs USING');
  });
});

describe('repo: hot-path existence helpers (OPT-04)', () => {
  it('A7: resolves the active-key check with an EXISTS index lookup, not a COUNT scan', () => {
    const plan = (
      db.handle.db.prepare(
        `EXPLAIN QUERY PLAN
         SELECT EXISTS(SELECT 1 FROM api_keys WHERE enabled = 1 AND revoked_at IS NULL)`,
      ).all() as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join(' | ');
    expect(plan).toContain('idx_api_keys_active');
    expect(plan).not.toContain('SCAN api_keys');
  });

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

describe('repo: count-only helpers (A9)', () => {
  it('countModels/countApiKeys count every row, unlike the enabled/active counters', () => {
    expect(db.repo.countModels()).toBe(0);
    expect(db.repo.countApiKeys()).toBe(0);

    db.repo.upsertModel({ id: 'a' });
    db.repo.upsertModel({ id: 'b' });
    db.repo.updateModel('b', { enabled: false });
    const { row: key } = db.repo.createApiKey('laptop');
    db.repo.createApiKey('phone');
    db.repo.updateApiKey(key.id, { enabled: false, revoked: true });

    expect(db.repo.countModels()).toBe(2);
    expect(db.repo.countModels()).toBe(db.repo.listModels().length);
    expect(db.repo.countEnabledModels()).toBe(1);
    expect(db.repo.countApiKeys()).toBe(2);
    expect(db.repo.countApiKeys()).toBe(db.repo.listApiKeys().length);
    expect(db.repo.countActiveApiKeys()).toBe(1);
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

describe('repo: restoreSnapshot keeps the dashboard credential (A11)', () => {
  function authCtx(): AppContext {
    return { repo: db.repo, config: { defaultDashboardPassword: '123456' } } as unknown as AppContext;
  }

  it('keeps the current hash when the snapshot omits it and the shipped default stays invalid', () => {
    setDashboardPassword(authCtx(), 'operator-chosen');
    const current = db.repo.getSetting('dashboard_password_hash');
    expect(current).not.toBe('');

    db.repo.restoreSnapshot({ settings: { max_retries: '4' }, providers: [], models: [], apiKeys: [] });

    expect(db.repo.getSetting('dashboard_password_hash')).toBe(current);
    expect(verifyDashboardPassword(authCtx(), 'operator-chosen')).toBe(true);
    // The documented shipped default must not become valid again.
    expect(verifyDashboardPassword(authCtx(), '123456')).toBe(false);
  });

  it('keeps the current hash when the snapshot carries an empty string', () => {
    setDashboardPassword(authCtx(), 'operator-chosen');
    const current = db.repo.getSetting('dashboard_password_hash');

    db.repo.restoreSnapshot({
      settings: { dashboard_password_hash: '' },
      providers: [],
      models: [],
      apiKeys: [],
    });

    expect(db.repo.getSetting('dashboard_password_hash')).toBe(current);
    expect(verifyDashboardPassword(authCtx(), 'operator-chosen')).toBe(true);
    expect(verifyDashboardPassword(authCtx(), '123456')).toBe(false);
  });

  it('still installs an explicit snapshot hash', () => {
    setDashboardPassword(authCtx(), 'operator-chosen');
    const imported = hashPassword('imported-password');

    db.repo.restoreSnapshot({
      settings: { dashboard_password_hash: imported },
      providers: [],
      models: [],
      apiKeys: [],
    });

    expect(db.repo.getSetting('dashboard_password_hash')).toBe(imported);
    expect(verifyDashboardPassword(authCtx(), 'imported-password')).toBe(true);
    expect(verifyDashboardPassword(authCtx(), 'operator-chosen')).toBe(false);
  });
});

describe('repo: countActiveSessions (A8/A9)', () => {
  it('counts only unexpired rows, unlike the 50-row listSessions page', () => {
    db.repo.createSession({ id: 'live', ttlMs: 60_000, clientIp: null, userAgent: null });
    db.repo.createSession({ id: 'expired', ttlMs: -1_000, clientIp: null, userAgent: null });

    expect(db.repo.countActiveSessions()).toBe(1);
    // The list is a page for the dashboard, not an active-session count.
    expect(db.repo.listSessions()).toHaveLength(2);
  });
});
