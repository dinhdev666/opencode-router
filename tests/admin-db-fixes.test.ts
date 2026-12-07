/**
 * Regression coverage for the admin/DB fixes A8–A12 (see IMPROVEMENT_PROPOSALS.md):
 * the documented `/settings` counts contract, shared create/import field validators,
 * the password-change rate limiter + failure audit and the SSE queue ordering after a
 * failed flush.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerAdminRoutes } from '../src/admin/index.js';
import { SESSION_COOKIE, buildSessionCookie } from '../src/admin/session.js';
import { registerStatsRoutes, resetEventStreams } from '../src/admin/stats.js';
import { TRANSFER_MAX_ATTEMPTS, resetTransferAttempts } from '../src/admin/transfer.js';
import type { AppConfig } from '../src/config.js';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import type { RequestLogRow, SessionRow } from '../src/types.js';
import { SseParser } from '../src/util/sse.js';
import { testConfig } from './helpers.js';

const PASSWORD = '123456';

interface TestApp {
  app: FastifyInstance;
  ctx: AppContext;
  repo: Repo;
  handle: DbHandle;
  dataDir: string;
  cookie(sessionId?: string): string;
  request(method: string, url: string, payload?: unknown, cookie?: string): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

const apps: TestApp[] = [];

async function buildApp(): Promise<TestApp> {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-admin-fixes-'));
  const config: AppConfig = { ...testConfig(dataDir), bodyLimit: 4 * 1024 * 1024 };
  const handle = openDatabase(config);
  const repo = new Repo(handle.db);
  const ctx: AppContext = {
    config,
    db: handle,
    repo,
    events: new EventBus(),
    logger: null as never,
    startedAt: Date.now(),
  };
  const app = Fastify({ logger: false, bodyLimit: config.bodyLimit, trustProxy: config.trustProxy });
  ctx.logger = app.log;
  await app.register(fastifyCookie);
  await registerAdminRoutes(app, ctx);

  const testApp: TestApp = {
    app,
    ctx,
    repo,
    handle,
    dataDir,
    cookie(sessionId?: string): string {
      const id = sessionId ?? randomUUID();
      const session = repo.createSession({
        id,
        ttlMs: config.sessionTtlMs,
        clientIp: '127.0.0.1',
        userAgent: 'vitest',
      });
      return `${SESSION_COOKIE}=${buildSessionCookie(ctx.db.secret, session.id, session.expiresAt)}`;
    },
    request: (method, url, payload, cookie) =>
      app.inject({
        method: method as 'GET',
        url,
        ...(payload === undefined ? {} : { payload: payload as object }),
        ...(cookie === undefined ? {} : { headers: { cookie } }),
      }),
    async close(): Promise<void> {
      await app.close();
      handle.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  apps.push(testApp);
  return testApp;
}

afterEach(async () => {
  resetTransferAttempts();
  while (apps.length > 0) await apps.pop()!.close();
});

function logRow(id: string): RequestLogRow {
  return {
    id,
    ts: Date.now(),
    keyId: null,
    keyName: null,
    providerId: 'p1',
    providerName: 'primary',
    model: 'm1',
    surface: 'chat',
    stream: false,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: 5,
    ttfbMs: 2,
    inputTokens: 1,
    outputTokens: 1,
    totalTokens: 2,
    reasoningTokens: 0,
    cachedTokens: 0,
    attempts: 1,
    clientIp: '127.0.0.1',
    userAgent: 'vitest',
  };
}

interface ExportedSnapshot {
  settings: Record<string, string>;
  providers: Array<Record<string, unknown>>;
  models: Array<Record<string, unknown>>;
  apiKeys: Array<Record<string, unknown>>;
}

async function exportSnapshot(app: TestApp, cookie: string): Promise<ExportedSnapshot> {
  const response = await app.request('POST', '/admin/api/settings/export', { password: PASSWORD }, cookie);
  expect(response.statusCode).toBe(200);
  return JSON.parse(response.body) as ExportedSnapshot;
}

/* ------------------------------------------------------------------------- A8 */

describe('A8: GET /admin/api/settings publishes the documented counts contract', () => {
  it('uses exactly the dashboard key set with live values', async () => {
    const app = await buildApp();
    // The cookie itself is one live session.
    const cookie = app.cookie();
    for (const id of ['log-1', 'log-2', 'log-3']) app.repo.insertLog(logRow(id));
    app.repo.audit('dashboard', 'test.first', null, null);
    app.repo.audit('dashboard', 'test.second', null, null);
    app.repo.createApiKey('laptop');
    app.repo.createApiKey('phone');
    for (const id of ['p1', 'p2']) {
      app.repo.createProvider({ id, name: id, baseUrl: `https://${id}.example.com/v1`, apiKey: 'sk-test' });
    }
    for (const id of ['m1', 'm2', 'm3']) app.repo.upsertModel({ id });
    app.repo.updateModel('m3', { enabled: false });
    app.repo.createSession({ id: 'live-1', ttlMs: 60_000, clientIp: null, userAgent: null });
    app.repo.createSession({ id: 'live-2', ttlMs: 60_000, clientIp: null, userAgent: null });
    app.repo.createSession({ id: 'expired', ttlMs: -1_000, clientIp: null, userAgent: null });

    const response = await app.request('GET', '/admin/api/settings', undefined, cookie);
    const body = JSON.parse(response.body) as { counts: Record<string, number> };

    expect(response.statusCode).toBe(200);
    // Exact shape: raw table names (`request_logs`, `api_keys`, ...) and the retired
    // `sessionsActive`/`keysActive` aliases must not come back.
    expect(Object.keys(body.counts).sort()).toEqual([
      'audit',
      'keys',
      'logs',
      'models',
      'modelsEnabled',
      'providers',
      'sessions',
    ]);
    expect(body.counts).toEqual({
      providers: 2,
      models: 3,
      modelsEnabled: 2,
      keys: 2,
      logs: 3,
      // 3 unexpired rows (cookie + live-1 + live-2); the expired row is not counted.
      sessions: 3,
      audit: 2,
    });
    // The dashboard's "Log rows"/"Audit entries" rows no longer render `undefined` → 0.
    expect(body.counts.logs).toBe(3);
    expect(body.counts.audit).toBe(2);
  });
});

/* ------------------------------------------------------------------------- A9 */

describe('A9: create/PATCH routes and the snapshot import share field validators', () => {
  it('round-trips a snapshot at every route maximum', async () => {
    const app = await buildApp();
    const cookie = app.cookie();

    const provider = await app.request(
      'POST',
      '/admin/api/providers',
      {
        // Exactly the import caps: name 120, priority 10000, id 64.
        id: 'p'.repeat(64),
        name: 'n'.repeat(120),
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-boundary',
        priority: 10_000,
      },
      cookie,
    );
    expect(provider.statusCode, provider.body).toBe(200);

    const model = await app.request(
      'POST',
      '/admin/api/models',
      { id: 'm'.repeat(200), name: 'x'.repeat(200) },
      cookie,
    );
    expect(model.statusCode, model.body).toBe(200);

    const key = await app.request('POST', '/admin/api/keys', { name: 'k'.repeat(120) }, cookie);
    expect(key.statusCode, key.body).toBe(200);

    // A self-consistent instance must be able to restore its own backup.
    const snapshot = await exportSnapshot(app, cookie);
    const imported = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot },
      cookie,
    );
    expect(imported.statusCode, imported.body).toBe(200);
    expect(app.repo.getProvider('p'.repeat(64))?.priority).toBe(10_000);
  });

  it('refuses over-cap values on the routes instead of exporting them', async () => {
    const app = await buildApp();
    const cookie = app.cookie();

    const cases: Array<[string, string, Record<string, unknown>]> = [
      [
        'provider name 121',
        '/admin/api/providers',
        { name: 'n'.repeat(121), baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
      ],
      [
        'provider id 65',
        '/admin/api/providers',
        { id: 'p'.repeat(65), name: 'ok', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
      ],
      ['model id 201', '/admin/api/models', { id: 'm'.repeat(201) }],
      ['model name 201', '/admin/api/models', { id: 'm-ok', name: 'x'.repeat(201) }],
      ['key name 121', '/admin/api/keys', { name: 'k'.repeat(121) }],
    ];
    for (const [label, url, payload] of cases) {
      const response = await app.request('POST', url, payload, cookie);
      expect(response.statusCode, label).toBe(400);
      expect(JSON.parse(response.body).error.code, label).toBe('invalid_request');
    }

    const patch = await app.request('PATCH', '/admin/api/providers/missing', { priority: 10_001 }, cookie);
    expect(patch.statusCode).toBe(404);
  });

  it('applies the same priority range (and name cap) to imported snapshots', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    await app.request(
      'POST',
      '/admin/api/providers',
      { id: 'base', name: 'base', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test' },
      cookie,
    );
    const snapshot = await exportSnapshot(app, cookie);

    const outOfRange = JSON.parse(JSON.stringify(snapshot)) as ExportedSnapshot;
    outOfRange.providers[0]!.priority = 50_000;
    const priority = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: outOfRange },
      cookie,
    );
    expect(priority.statusCode, priority.body).toBe(400);
    expect(JSON.parse(priority.body).error.code).toBe('invalid_request');

    const tooLongName = JSON.parse(JSON.stringify(snapshot)) as ExportedSnapshot;
    tooLongName.providers[0]!.name = 'n'.repeat(121);
    const name = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: tooLongName },
      cookie,
    );
    expect(name.statusCode, name.body).toBe(400);

    // The route the import mirrors refuses the identical priority.
    const route = await app.request('PATCH', '/admin/api/providers/base', { priority: 50_000 }, cookie);
    expect(route.statusCode).toBe(400);
  });
});

/* ------------------------------------------------------------------------ A10 */

describe('A10: POST /admin/api/settings/password reuses the password-attempt limiter', () => {
  it('throttles, audits and shares the bucket with the transfer routes', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    resetTransferAttempts();

    for (let attempt = 0; attempt < TRANSFER_MAX_ATTEMPTS; attempt += 1) {
      const response = await app.request(
        'POST',
        '/admin/api/settings/password',
        { currentPassword: 'wrong-guess', newPassword: 'newpass123' },
        cookie,
      );
      expect(response.statusCode, `attempt ${attempt}`).toBe(400);
      expect(JSON.parse(response.body).error.code).toBe('invalid_password');
    }

    const throttled = await app.request(
      'POST',
      '/admin/api/settings/password',
      { currentPassword: 'wrong-guess', newPassword: 'newpass123' },
      cookie,
    );
    expect(throttled.statusCode).toBe(429);
    expect(JSON.parse(throttled.body).error.code).toBe('too_many_attempts');
    expect(Number(throttled.headers['retry-after'])).toBeGreaterThan(0);

    // Even the correct password waits out the window.
    const correct = await app.request(
      'POST',
      '/admin/api/settings/password',
      { currentPassword: PASSWORD, newPassword: 'newpass123' },
      cookie,
    );
    expect(correct.statusCode).toBe(429);

    // Every denied attempt is audited.
    const denied = app.repo.listAudit(100).filter((row) => row.action === 'settings.password.denied');
    expect(denied).toHaveLength(TRANSFER_MAX_ATTEMPTS);
    expect(
      app.repo.listAudit(100).some((row) => row.action === 'settings.password.throttled'),
    ).toBe(true);

    // Same per-session bucket as the export/import routes (one credential, one oracle).
    const exportAttempt = await app.request(
      'POST',
      '/admin/api/settings/export',
      { password: PASSWORD },
      cookie,
    );
    expect(exportAttempt.statusCode).toBe(429);
    expect(JSON.parse(exportAttempt.body).error.code).toBe('too_many_attempts');

    // A correct change clears the bucket, so later attempts start from zero again.
    resetTransferAttempts();
    const changed = await app.request(
      'POST',
      '/admin/api/settings/password',
      { currentPassword: PASSWORD, newPassword: 'newpass123' },
      cookie,
    );
    expect(changed.statusCode, changed.body).toBe(200);

    const afterChangeWrong = await app.request(
      'POST',
      '/admin/api/settings/password',
      { currentPassword: 'wrong-guess', newPassword: 'another123' },
      cookie,
    );
    expect(afterChangeWrong.statusCode).toBe(400);
  });
});

/* ------------------------------------------------------------------------ A12 */

describe('A12: SSE frames keep FIFO order after a failed flush', () => {
  it('queues new frames behind the unflushed head and drains in order', async () => {
    const handlers = new Map<string, (request: unknown, reply: unknown) => Promise<void>>();
    const scope = {
      get: (path: string, handler: (request: unknown, reply: unknown) => Promise<void>) => handlers.set(path, handler),
    } as unknown as FastifyInstance;
    const events = new EventBus();
    const session: SessionRow = {
      id: 's1',
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      lastSeenAt: Date.now(),
      clientIp: null,
      userAgent: null,
    };
    const ctx = {
      repo: {
        getSession: (id: string) => (id === 's1' ? session : null),
        recentCounts: () => ({ requests: 0, errors: 0 }),
      },
      events,
      logger: { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} },
    } as unknown as AppContext;
    registerStatsRoutes(scope, ctx);
    const handler = handlers.get('/events');
    expect(handler).toBeDefined();

    const writes: string[] = [];
    let failures = 0;
    const drainListeners = new Set<() => void>();
    const raw = {
      writeHead: () => {},
      flushHeaders: () => {},
      write: (frame: string): boolean => {
        writes.push(frame);
        if (failures > 0) {
          failures -= 1;
          return false;
        }
        return true;
      },
      once: (event: string, listener: () => void) => {
        if (event === 'drain') drainListeners.add(listener);
      },
      off: (event: string, listener: () => void) => {
        if (event === 'drain') drainListeners.delete(listener);
      },
      end: () => {},
    };
    let onClose: (() => void) | undefined;
    const request = {
      adminSession: session,
      raw: {
        on: (event: string, listener: () => void) => {
          if (event === 'close') onClose = listener;
        },
      },
    };
    const reply = { hijack: () => {}, raw };

    const emitDrain = (): void => {
      const [listener] = drainListeners;
      if (!listener) return;
      drainListeners.delete(listener);
      listener();
    };
    const start = (id: string): void => {
      events.emitRequestStart({ id, ts: Date.now(), surface: 'chat', model: 'm1', stream: false, keyName: null });
    };
    const end = (id: string): void => {
      events.emitRequestEnd({ log: logRow(id) });
    };

    vi.useFakeTimers();
    resetEventStreams();
    try {
      await handler!(request, reply);
      expect(activeWrites(writes)).toEqual(['stats']);

      // 1. A write fails → backpressure armed; the frame reached the socket but the
      //    writer must keep draining the queue from its head.
      failures = 1;
      start('a');
      // 2. Two frames arrive while draining.
      end('a');
      start('b');
      // 3. The drain flush fails again on the queue head.
      failures = 1;
      emitDrain();
      // 4. Another frame arrives while the flush is still pending: it must join the
      //    queue, not jump it (a successful write here is what the old code did).
      end('b');
      // 5. The socket drains for good.
      failures = 0;
      emitDrain();

      expect(activeWrites(writes)).toEqual([
        'stats',
        'request:start:a',
        'request:end:a',
        'request:start:b',
        'request:end:b',
      ]);
    } finally {
      onClose?.();
      vi.useRealTimers();
      resetEventStreams();
    }
  });
});

/** Event/id sequence the fake socket actually received, in write order. */
function activeWrites(writes: string[]): string[] {
  const parser = new SseParser();
  const frames = writes.flatMap((frame) => parser.push(frame));
  return frames.map((frame) => {
    if (frame.event === 'stats') return 'stats';
    const payload = JSON.parse(frame.data) as { id?: string; log?: { id?: string } };
    const id = payload.id ?? payload.log?.id ?? '?';
    return `${frame.event}:${id}`;
  });
}
