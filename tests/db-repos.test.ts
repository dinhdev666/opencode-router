import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AttemptRow, RequestLogRow } from '../src/types.js';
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
