import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AttemptRow, RequestLogRow } from '../src/types.js';
import { buildDiagnostics } from '../src/admin/diagnostics.js';
import type { AppContext } from '../src/core/context.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import { SCHEMA_SQL, SCHEMA_VERSION } from '../src/db/schema.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';

let db: TestDb;

beforeEach(() => {
  db = createTestDb('okr-hardening-');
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

/* ------------------------------------------------------------------------ B-01 */

describe('B-01: monotonic provider cooldown', () => {
  it('keeps a longer active cooldown when a shorter failure arrives', () => {
    db.repo.createProvider({ id: 'p', name: 'p', baseUrl: 'http://x/v1', apiKey: 'k' });
    db.repo.recordProviderFailure('p', 429, 'slow down', 60_000);
    const long = db.repo.getProvider('p')!.cooldownUntil!;
    expect(long).toBeGreaterThan(Date.now());

    // 5 s must not shorten the 60 s deadline already in force.
    db.repo.recordProviderFailure('p', 503, 'again', 5_000);
    expect(db.repo.getProvider('p')!.cooldownUntil).toBe(long);

    // The scheduler's `cooldownMs: 0` probe must not clear an active cooldown either.
    db.repo.recordProviderFailure('p', 429, 'probe', 0);
    const after = db.repo.getProvider('p')!;
    expect(after.cooldownUntil).toBe(long);
    expect(after.failureCount).toBe(3);
    expect(after.status).toBe('cooldown');
    expect(after.lastError).toBe('probe');
  });

  it('pins cooldownMs <= 0 to now only when no cooldown is active', () => {
    db.repo.createProvider({ id: 'q', name: 'q', baseUrl: 'http://x/v1', apiKey: 'k' });
    const before = Date.now();
    db.repo.recordProviderFailure('q', 429, 'rate limited', 0);
    const until = db.repo.getProvider('q')!.cooldownUntil;
    expect(until).not.toBeNull();
    expect(until!).toBeGreaterThanOrEqual(before);
    expect(until!).toBeLessThanOrEqual(Date.now());
  });

  it('still clears the deadline when the failure is not cooldown-worthy', () => {
    db.repo.createProvider({ id: 'r', name: 'r', baseUrl: 'http://x/v1', apiKey: 'k' });
    db.repo.recordProviderFailure('r', 429, 'slow down', 60_000);
    expect(db.repo.getProvider('r')!.cooldownUntil).not.toBeNull();

    db.repo.recordProviderFailure('r', 400, 'bad request', 60_000);
    const row = db.repo.getProvider('r')!;
    expect(row.cooldownUntil).toBeNull();
    expect(row.status).toBe('error');
  });
});

/* ------------------------------------------------------------------------ B-02 */

/** Nearest-rank definition the old `latencyPercentile` implemented. */
function referencePercentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * values.length))] ?? 0;
}

/**
 * Wraps `prepare` so the test can count how often the ordered latency statement is
 * prepared and executed. The repo caches statements, so a second query per
 * `statsOverview` call only shows up on the execution counter.
 */
function instrumentLatencyQueries(target: TestDb): {
  repo: Repo;
  latencyPrepares: () => number;
  latencyExecutions: () => number;
} {
  let prepares = 0;
  let executions = 0;
  const ordered = (sql: string): boolean => /ORDER BY latency_ms/i.test(sql);
  const original = target.handle.db.prepare.bind(target.handle.db);
  (target.handle.db as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
    if (ordered(sql)) prepares += 1;
    const statement = original(sql) as {
      get: (...args: unknown[]) => unknown;
      all: (...args: unknown[]) => unknown;
      run: (...args: unknown[]) => unknown;
    };
    return new Proxy(statement, {
      get(inner, property) {
        const value = Reflect.get(inner, property) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (ordered(sql)) executions += 1;
          return (value as (...rest: unknown[]) => unknown).apply(inner, args);
        };
      },
    });
  };
  return { repo: new Repo(target.handle.db), latencyPrepares: () => prepares, latencyExecutions: () => executions };
}

describe('B-02: single-pass latency percentiles', () => {
  it('keeps the nearest-rank values for odd, even and null-bearing fixtures', () => {
    expect(db.repo.statsOverview(3_600_000, 60_000, 0).totals.p50LatencyMs).toBe(0);

    const fixtures: Array<Array<number | null>> = [
      [10, 20, 30],
      [10, 30],
      [1, 7, 3, null, 99, 42, 5, 13, 8, 21],
      [5],
      Array.from({ length: 24 }, (_, index) => (index * 7) % 23),
    ];
    for (const [fixture, latencies] of fixtures.entries()) {
      const fixtureDb = createTestDb(`okr-b02-${fixture}-`);
      try {
        latencies.forEach((latency, index) => {
          fixtureDb.repo.insertLog(
            makeLog({ id: `f${fixture}-${index}`, latencyMs: latency, ts: Date.now() - 1_000 }),
          );
        });
        const present = latencies.filter((value): value is number => value !== null);
        const stats = fixtureDb.repo.statsOverview(3_600_000, 60_000, 0);
        expect(stats.totals.p50LatencyMs, `fixture ${fixture} p50`).toBe(referencePercentile(present, 50));
        expect(stats.totals.p95LatencyMs, `fixture ${fixture} p95`).toBe(referencePercentile(present, 95));
        expect(stats.totals.requests).toBe(latencies.length);
      } finally {
        fixtureDb.cleanup();
      }
    }
  });

  it('prepares and executes exactly one ordered latency statement per statsOverview call', () => {
    const spyDb = createTestDb('okr-b02-spy-');
    try {
      const spy = instrumentLatencyQueries(spyDb);
      for (const [index, latency] of [10, 20, 30].entries()) {
        spyDb.repo.insertLog(makeLog({ id: `s${index}`, latencyMs: latency, ts: Date.now() - 1_000 }));
      }

      const stats = spy.repo.statsOverview(3_600_000, 60_000, 0);
      expect(stats.totals.p50LatencyMs).toBe(20);
      expect(stats.totals.p95LatencyMs).toBe(30);
      expect(spy.latencyPrepares()).toBe(1);
      expect(spy.latencyExecutions()).toBe(1);

      // A second call reuses the cached statement: still one statement per call.
      spy.repo.statsOverview(3_600_000, 60_000, 0);
      expect(spy.latencyPrepares()).toBe(1);
      expect(spy.latencyExecutions()).toBe(2);
    } finally {
      spyDb.cleanup();
    }
  });
});

/* ------------------------------------------------------------------------ B-03 */

function trackTransactions(target: TestDb): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const original = target.handle.db.exec.bind(target.handle.db);
  (target.handle.db as unknown as { exec: (sql: string) => unknown }).exec = (sql: string) => {
    calls.push(sql);
    return original(sql);
  };
  return {
    calls,
    restore: () => {
      (target.handle.db as unknown as { exec: (sql: string) => unknown }).exec = original;
    },
  };
}

describe('B-03: transactional log pruning', () => {
  it('deleteLogsBefore wraps both deletes in one transaction and returns the request_logs count', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'r1', ts: now }));
    db.repo.insertLog(makeLog({ id: 'r2', ts: now }));
    db.repo.insertAttempt(makeAttempt({ id: 'a1', requestId: 'r1', ts: now }));

    const tracked = trackTransactions(db);
    let removed: number;
    try {
      removed = db.repo.deleteLogsBefore(now + 1);
    } finally {
      tracked.restore();
    }
    expect(removed!).toBe(2);
    expect(tracked.calls.filter((sql) => /^BEGIN/i.test(sql))).toHaveLength(1);
    expect(tracked.calls.filter((sql) => /^COMMIT/i.test(sql))).toHaveLength(1);
    expect(db.repo.listAttempts('r1')).toHaveLength(0);
  });

  it('clearLogs empties both tables and reports the request_logs count', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'c1', ts: now }));
    db.repo.insertLog(makeLog({ id: 'c2', ts: now }));
    db.repo.insertAttempt(makeAttempt({ id: 'ca', requestId: 'c1', ts: now }));

    const tracked = trackTransactions(db);
    let removed: number;
    try {
      removed = db.repo.clearLogs();
    } finally {
      tracked.restore();
    }
    expect(removed!).toBe(2);
    expect(tracked.calls.filter((sql) => /^BEGIN/i.test(sql))).toHaveLength(1);
    expect(tracked.calls.filter((sql) => /^COMMIT/i.test(sql))).toHaveLength(1);
    expect(db.repo.listLogs({ limit: 10 }).total).toBe(0);
    expect(db.repo.listAttempts('c1')).toHaveLength(0);
  });

  it('an outer transaction that throws rolls back the prune of both tables', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'keep-1', ts: now }));
    db.repo.insertAttempt(makeAttempt({ id: 'keep-a', requestId: 'keep-1', ts: now }));

    expect(() =>
      db.repo.transaction(() => {
        db.repo.deleteLogsBefore(now + 1);
        throw new Error('crash');
      }),
    ).toThrow('crash');

    expect(db.repo.listLogs({ limit: 10 }).total).toBe(1);
    expect(db.repo.listAttempts('keep-1')).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------ B-04 */

const WRITE_WORKER = `
const { DatabaseSync } = require('node:sqlite');
const { parentPort, workerData } = require('node:worker_threads');
const db = new DatabaseSync(workerData.dbPath);
try {
  db.exec(workerData.schemaSql);
  parentPort.postMessage({ phase: 'started' });
  const startedAt = Date.now();
  db.exec("INSERT INTO audit_logs (id, ts, actor, action, target, detail) VALUES ('from-worker', 2, 'test', 'worker.insert', NULL, NULL)");
  parentPort.postMessage({ ok: true, waitedMs: Date.now() - startedAt });
} catch (error) {
  parentPort.postMessage({ ok: false, error: String((error && error.message) || error) });
} finally {
  db.close();
}
`;

interface WorkerOutcome {
  ok?: boolean;
  error?: string;
  waitedMs?: number;
  phase?: string;
}

/** Runs the write in a real second connection so the busy handler can actually wait. */
function startWriteWorker(dbPath: string, schemaSql: string): { started: Promise<void>; result: Promise<WorkerOutcome> } {
  const worker = new Worker(WRITE_WORKER, { eval: true, workerData: { dbPath, schemaSql } });
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const result = new Promise<WorkerOutcome>((resolve, reject) => {
    worker.on('message', (message: WorkerOutcome) => {
      if (message.phase === 'started') {
        markStarted();
        return;
      }
      resolve(message);
      void worker.terminate();
    });
    worker.on('error', reject);
  });
  return { started, result };
}

function openOwnDb(prefix: string): { dbPath: string; handle: DbHandle; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const config = testConfig(dir);
  const handle = openDatabase(config);
  return {
    dbPath: config.dbPath,
    handle,
    close: () => {
      handle.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe('B-04: PRAGMA busy_timeout in SCHEMA_SQL', () => {
  it('ships the pragma and applies it to every connection opened by openDatabase', () => {
    expect(SCHEMA_SQL).toContain('PRAGMA busy_timeout = 5000;');
    const own = openOwnDb('okr-b04-pragma-');
    try {
      const row = own.handle.db.prepare('PRAGMA busy_timeout').get() as Record<string, unknown>;
      expect(Object.values(row)).toContain(5000);
    } finally {
      own.close();
    }
  });

  it('stamps the schema generation into PRAGMA user_version and re-stamps an older file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-b04-version-'));
    const config = testConfig(dir);
    try {
      const first = openDatabase(config);
      const stamped = first.db.prepare('PRAGMA user_version').get() as Record<string, unknown>;
      expect(Object.values(stamped)).toContain(SCHEMA_VERSION);
      // Simulate a file written by an older build: the next open must re-stamp it.
      first.db.exec('PRAGMA user_version = 0');
      first.db.close();

      const second = openDatabase(config);
      try {
        const restamped = second.db.prepare('PRAGMA user_version').get() as Record<string, unknown>;
        expect(Object.values(restamped)).toContain(SCHEMA_VERSION);
      } finally {
        second.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lets a second connection wait for the write lock instead of failing SQLITE_BUSY', async () => {
    const own = openOwnDb('okr-b04-wait-');
    try {
      own.handle.db.exec('BEGIN IMMEDIATE');
      own.handle.db.exec(
        "INSERT INTO audit_logs (id, ts, actor, action, target, detail) VALUES ('held', 1, 'test', 'hold', NULL, NULL)",
      );

      const worker = startWriteWorker(own.dbPath, SCHEMA_SQL);
      await worker.started;
      // Commit while the worker is blocked in ITS insert: with busy_timeout the
      // worker retries internally and succeeds, without it the insert throws at once.
      await new Promise((resolve) => setTimeout(resolve, 250));
      own.handle.db.exec('COMMIT');

      const outcome = await worker.result;
      expect(outcome.error).toBeUndefined();
      expect(outcome.ok).toBe(true);
      expect(outcome.waitedMs ?? 0).toBeGreaterThan(50);
    } finally {
      try {
        own.handle.db.exec('ROLLBACK');
      } catch {
        /* already committed */
      }
      own.close();
    }
  });

  it('control: the same second connection fails immediately with the pragma disabled', async () => {
    const own = openOwnDb('okr-b04-control-');
    try {
      own.handle.db.exec('BEGIN IMMEDIATE');
      own.handle.db.exec(
        "INSERT INTO audit_logs (id, ts, actor, action, target, detail) VALUES ('held-control', 1, 'test', 'hold', NULL, NULL)",
      );

      const worker = startWriteWorker(own.dbPath, 'PRAGMA busy_timeout = 0;');
      await worker.started;
      const outcome = await worker.result;
      expect(outcome.ok).toBe(false);
      expect(outcome.error ?? '').toMatch(/locked|busy/i);
    } finally {
      try {
        own.handle.db.exec('ROLLBACK');
      } catch {
        /* nothing held */
      }
      own.close();
    }
  });
});

/* ------------------------------------------------------------------------ A8 */

describe('A8: schema indexes are applied idempotently', () => {
  it('recreates the new indexes on an existing file and re-stamps the version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-a8-'));
    const config = testConfig(dir);
    const indexNames = (handle: DbHandle): Set<string> =>
      new Set(
        (handle.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
          (row) => row.name,
        ),
      );
    const userVersion = (handle: DbHandle): unknown[] =>
      Object.values(handle.db.prepare('PRAGMA user_version').get() as Record<string, unknown>);
    try {
      // Simulate a file written by the previous schema generation.
      const first = openDatabase(config);
      first.db.exec('DROP INDEX idx_sessions_last_seen');
      first.db.exec('DROP INDEX idx_request_logs_ts_provider');
      first.db.exec('PRAGMA user_version = 1');
      first.db.close();

      const second = openDatabase(config);
      const names = indexNames(second);
      expect(names.has('idx_sessions_last_seen')).toBe(true);
      expect(names.has('idx_request_logs_ts_provider')).toBe(true);
      expect(userVersion(second)).toContain(SCHEMA_VERSION);
      second.db.close();

      // A third open of the now-current file stays a no-op and keeps both indexes.
      const third = openDatabase(config);
      expect(indexNames(third).has('idx_sessions_last_seen')).toBe(true);
      expect(indexNames(third).has('idx_request_logs_ts_provider')).toBe(true);
      expect(userVersion(third)).toContain(SCHEMA_VERSION);
      third.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ships at least generation 2 with the two predicate indexes', () => {
    // The exact generation moves with every migration (C3 shipped 3); these two indexes
    // were introduced by generation 2 and must survive later bumps.
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
    expect(SCHEMA_SQL).toContain('CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON sessions (last_seen_at DESC);');
    expect(SCHEMA_SQL).toContain(
      'CREATE INDEX IF NOT EXISTS idx_request_logs_ts_provider ON request_logs (ts, provider_id);',
    );
  });
});

/* ------------------------------------------------------------------------ A13 */

describe('A13: a newer data file keeps its schema version', () => {
  it('does not re-stamp a higher user_version and diagnostics reports the mismatch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-a13-'));
    const config = testConfig(dir);
    try {
      const first = openDatabase(config);
      first.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
      first.db.close();

      // Before the fix the second open stamped the file back down to SCHEMA_VERSION and
      // `/diagnostics` reported `version.schema: ok` for a schema this build cannot read.
      const second = openDatabase(config);
      try {
        const version = Object.values(second.db.prepare('PRAGMA user_version').get() as Record<string, unknown>);
        expect(version).toContain(SCHEMA_VERSION + 1);

        const ctx = { repo: new Repo(second.db), config, db: second } as unknown as AppContext;
        const check = buildDiagnostics(ctx).checks.find((entry) => entry.id === 'version.schema');
        expect(check?.status).toBe('warn');
        expect(check?.detail).toContain(String(SCHEMA_VERSION + 1));
        expect(check?.detail).toMatch(/newer/i);
      } finally {
        second.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------------ C3 */

/**
 * `SCHEMA_SQL` with the generation-3 `api_keys` columns removed, so a test can build the
 * data file the previous release left behind (`CREATE TABLE IF NOT EXISTS` would otherwise
 * create them, and the migration would have nothing to do).
 */
const SCHEMA_SQL_V2 = SCHEMA_SQL.replace(
  /revoked_at    INTEGER,\n  -- C3: per-key request budget[\s\S]*?allowed_models TEXT NOT NULL DEFAULT '\[\]'\n\);/,
  'revoked_at    INTEGER\n);',
);
/** `PRAGMA table_info(api_keys)` column names. */
function apiKeyColumns(handle: DbHandle): string[] {
  const rows = handle.db.prepare('PRAGMA table_info(api_keys)').all() as Array<{ name: string }>;
  return rows.map((row) => row.name);
}

function userVersionOf(handle: DbHandle): number {
  const row = handle.db.prepare('PRAGMA user_version').get() as Record<string, unknown>;
  return Number(Object.values(row)[0]);
}

describe('C3: api_keys limits migrate an existing database (generation 3)', () => {
  it('adds the two columns to a v2 file without touching its rows, then stays a no-op', () => {
    // The fixture must actually be generation 2, or the test would migrate nothing.
    expect(SCHEMA_SQL_V2).not.toContain('rate_limit_rpm');
    expect(SCHEMA_SQL_V2).toContain('CREATE TABLE IF NOT EXISTS api_keys (');
    const dir = mkdtempSync(join(tmpdir(), 'okr-c3-migrate-'));
    const config = testConfig(dir);
    try {
      // 1. Build the v2 file: pre-migration schema plus one populated key row.
      const v2 = new DatabaseSync(config.dbPath);
      v2.exec(SCHEMA_SQL_V2);
      v2.prepare('PRAGMA user_version = 2').run();
      v2
        .prepare(
          `INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count,
             last_used_at, created_at, revoked_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)`,
        )
        .run('k-legacy', 'legacy', 'a'.repeat(64), 'okr-aaaa', 'aaaa', 7, 1_700_000_000_000, 1_600_000_000_000);
      expect(apiKeyColumns({ db: v2, secret: '' })).not.toContain('rate_limit_rpm');
      v2.close();

      // 2. Open with the current build: ALTER TABLE + restamp.
      const migrated = openDatabase(config);
      try {
        expect(apiKeyColumns(migrated)).toContain('rate_limit_rpm');
        expect(apiKeyColumns(migrated)).toContain('allowed_models');
        expect(userVersionOf(migrated)).toBe(SCHEMA_VERSION);

        // Existing data survives untouched and picks up the documented defaults.
        const repo = new Repo(migrated.db);
        const legacy = repo.getApiKey('k-legacy');
        expect(legacy).toMatchObject({
          name: 'legacy',
          enabled: true,
          requestCount: 7,
          rateLimitRpm: 0,
          allowedModels: [],
        });
        expect(repo.listApiKeys()).toHaveLength(1);
      } finally {
        migrated.db.close();
      }

      // 3. Re-open the now-current file: the migration is a no-op and nothing is lost.
      const reopened = openDatabase(config);
      try {
        expect(apiKeyColumns(reopened)).toContain('allowed_models');
        expect(userVersionOf(reopened)).toBe(SCHEMA_VERSION);
        const fresh = new Repo(reopened.db);
        expect(fresh.listApiKeys()).toHaveLength(1);
        // The new columns are writable through the repository afterwards.
        expect(fresh.updateApiKey('k-legacy', { rateLimitRpm: 25, allowedModels: ['a/model'] })).toMatchObject({
          rateLimitRpm: 25,
          allowedModels: ['a/model'],
        });
      } finally {
        reopened.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('creates the columns on a fresh file and never re-stamps a newer one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'okr-c3-fresh-'));
    const config = testConfig(dir);
    try {
      const first = openDatabase(config);
      expect(apiKeyColumns(first)).toContain('rate_limit_rpm');
      expect(apiKeyColumns(first)).toContain('allowed_models');
      // A file written by a newer release keeps its stamp; the column migration is guarded
      // by PRAGMA table_info, so "newer" never means "reshape it anyway".
      first.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
      first.db.close();

      const second = openDatabase(config);
      try {
        expect(userVersionOf(second)).toBe(SCHEMA_VERSION + 1);
        expect(apiKeyColumns(second)).toContain('allowed_models');
      } finally {
        second.db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------------ B-18 */

describe('B-18: log query filters', () => {
  it('matches `model` case-insensitively on a substring and keeps total consistent', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'm1', ts: now - 3_000, model: 'opencode/flint-40b-free' }));
    db.repo.insertLog(makeLog({ id: 'm2', ts: now - 2_000, model: 'OPENCODE/Flint-Large' }));
    db.repo.insertLog(makeLog({ id: 'm3', ts: now - 1_000, model: 'other/model' }));

    const lower = db.repo.listLogs({ model: 'flint' });
    expect(lower.total).toBe(2);
    expect(lower.rows.map((row) => row.id).sort()).toEqual(['m1', 'm2']);

    const upper = db.repo.listLogs({ model: 'FLINT' });
    expect(upper.total).toBe(2);
    expect(upper.rows.map((row) => row.id).sort()).toEqual(['m1', 'm2']);

    // `total` counts the whole filtered set, not just the returned page.
    const paged = db.repo.listLogs({ model: 'flint', limit: 1, offset: 1 });
    expect(paged.total).toBe(2);
    expect(paged.rows).toHaveLength(1);

    expect(db.repo.listLogs({ model: 'nothing-like-this' }).total).toBe(0);
  });

  it('treats `%`, `_` and `\\` in the model filter literally', () => {
    const now = Date.now();
    db.repo.insertLog(makeLog({ id: 'lit1', ts: now - 3_000, model: 'a%b' }));
    db.repo.insertLog(makeLog({ id: 'lit2', ts: now - 2_000, model: 'axb' }));
    db.repo.insertLog(makeLog({ id: 'lit3', ts: now - 1_000, model: 'a_b' }));

    const percent = db.repo.listLogs({ model: '%' });
    expect(percent.total).toBe(1);
    expect(percent.rows[0]?.id).toBe('lit1');

    expect(db.repo.listLogs({ model: 'a_b' }).total).toBe(1);
    expect(db.repo.listLogs({ model: 'a_b' }).rows[0]?.id).toBe('lit3');
    expect(db.repo.listLogs({ model: '_' }).total).toBe(1);
    expect(db.repo.listLogs({ model: 'a\\b' }).total).toBe(0);
  });

  it('bounds the search term to 200 characters instead of scanning an unbounded LIKE', () => {
    const long = 'a'.repeat(200);
    db.repo.insertLog(makeLog({ id: 'search-1', ts: Date.now() - 1_000, model: long }));

    // The full term (203 chars) is not a substring of the row; only the bounded
    // 200-char prefix is, so a match proves the length clamp is in place.
    expect(db.repo.listLogs({ search: `${long}zzz` }).total).toBe(1);
    expect(db.repo.listLogs({ search: long }).total).toBe(1);
    expect(db.repo.listLogs({ search: 'zzz' }).total).toBe(0);
  });
});
