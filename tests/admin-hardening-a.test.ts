/**
 * Regression coverage for the "A" admin hardening stream:
 * A1 shared settings validator on import, A4 probe body cap, A5 post-import runtime
 * reset, A6 imported provider validators, A9 count-only bootstrap, A10 heartbeat memo +
 * stats-cache invalidation, A11 typed sync-probe failure, A12 strict imported numbers,
 * A14 non-fatal session touch, A15 masked framework 4xx, A16 transfer-attempt pruning,
 * A17 security headers and A18 audit prefix push-down.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const upstream = vi.hoisted(() => ({
  /** Base URLs passed to the mocked `upstreamFetch`, in call order. */
  calls: [] as string[],
  /** `maxBytes` argument of every `readJsonBody` call. */
  maxBytes: [] as number[],
  /** P06: `maxBytes` + returned length of every `readTruncatedText` (error body) call. */
  truncated: [] as Array<{ maxBytes: number; length: number }>,
  /** Per-base-URL response factory. */
  handler: (_baseUrl: string) => ({ status: 200, body: '{"data":[]}', delayMs: 0 }),
}));

vi.mock('../src/util/upstream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/util/upstream.js')>();
  return {
    ...actual,
    readJsonBody: async (response: Response, maxBytes?: number) => {
      upstream.maxBytes.push(maxBytes ?? 0);
      return actual.readJsonBody(response, maxBytes);
    },
    readTruncatedText: async (response: Response, maxBytes: number) => {
      const text = await actual.readTruncatedText(response, maxBytes);
      upstream.truncated.push({ maxBytes, length: text.length });
      return text;
    },
    upstreamFetch: async (request: { baseUrl: string }) => {
      upstream.calls.push(request.baseUrl);
      const reply = upstream.handler(request.baseUrl);
      if (reply.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, reply.delayMs));
      const response = new Response(reply.body, {
        status: reply.status,
        headers: { 'content-type': 'application/json' },
      });
      return {
        status: reply.status,
        ok: reply.status >= 200 && reply.status < 300,
        headers: response.headers,
        response,
        dispose: () => {},
        abort: () => {},
        abortReason: null,
      };
    },
  };
});

import { createAdminErrorHandler, registerAdminRoutes } from '../src/admin/index.js';
import { resetLoginAttempts, resetSessionTouchThrottle, touchSessionThrottled } from '../src/admin/auth.js';
import { SESSION_COOKIE, buildSessionCookie } from '../src/admin/session.js';
import {
  DEFAULT_PROBE_MAX_BYTES,
  probeAndRecord,
  probeProvider,
  syncAllEnabledProviders,
} from '../src/admin/sync.js';
import {
  clearHeartbeatMemo,
  clearStatsCache,
  statsHeartbeat,
} from '../src/admin/stats.js';
import {
  SNAPSHOT_KIND,
  SNAPSHOT_VERSION,
  TRANSFER_WINDOW_MS,
  resetTransferAttempts,
  transferAttemptCount,
} from '../src/admin/transfer.js';
import { HttpError } from '../src/admin/util.js';
import type { AppConfig } from '../src/config.js';
import { EventBus } from '../src/core/events.js';
import type { AppContext } from '../src/core/context.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import { orderProviders, resetRotationCursor } from '../src/gateway/rotation.js';
import type { RequestLogRow } from '../src/types.js';
import { hashPassword } from '../src/util/crypto.js';
import { ERROR_BODY_MAX_BYTES } from '../src/util/upstream.js';
import { buildServer } from '../src/server.js';
import { testConfig } from './helpers.js';

const PASSWORD = '123456';

interface CaptureLogger {
  warnings: Array<{ message: string; extra: Record<string, unknown> }>;
  infos: string[];
}

interface TestApp {
  app: FastifyInstance;
  ctx: AppContext;
  repo: Repo;
  handle: DbHandle;
  dataDir: string;
  logger: CaptureLogger;
  cookie(sessionId?: string): string;
  request(method: string, url: string, payload?: unknown, cookie?: string): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

const apps: TestApp[] = [];
const servers: Array<{ server: FastifyInstance; dataDir: string; ctx: AppContext }> = [];

function captureLogger(): CaptureLogger {
  return { warnings: [], infos: [] };
}

function loggerFor(capture: CaptureLogger): FastifyBaseLogger {
  const record = (level: 'info' | 'warn') => (extra: unknown, message?: string) => {
    const text = message ?? (typeof extra === 'string' ? extra : String(extra));
    if (level === 'warn') capture.warnings.push({ message: text, extra: {} });
    else capture.infos.push(text);
  };
  return {
    info: record('info'),
    warn: record('warn'),
    error: () => {},
    debug: () => {},
    trace: () => {},
    fatal: () => {},
    silent: () => {},
    level: 'silent',
    child: () => loggerFor(capture),
  } as unknown as FastifyBaseLogger;
}

async function buildAdminApp(): Promise<TestApp> {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-admin-a-'));
  const config: AppConfig = { ...testConfig(dataDir), bodyLimit: 4 * 1024 * 1024 };
  const handle = openDatabase(config);
  const repo = new Repo(handle.db);
  const capture = captureLogger();
  const ctx: AppContext = {
    config,
    db: handle,
    repo,
    events: new EventBus(),
    logger: null as never,
    startedAt: Date.now(),
  };
  ctx.logger = loggerFor(capture);
  const app = Fastify({ logger: false, bodyLimit: config.bodyLimit, trustProxy: config.trustProxy });
  await app.register(fastifyCookie);
  await registerAdminRoutes(app, ctx);

  const testApp: TestApp = {
    app,
    ctx,
    repo,
    handle,
    dataDir,
    logger: capture,
    cookie(sessionId?: string): string {
      const id = sessionId ?? randomUUID();
      const session = repo.createSession({ id, ttlMs: config.sessionTtlMs, clientIp: '127.0.0.1', userAgent: 'vitest' });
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

async function buildServerApp(shell: string): Promise<{ server: FastifyInstance; ctx: AppContext }> {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-admin-a-server-'));
  const webDist = join(dataDir, 'web');
  mkdirSync(join(webDist, 'assets'), { recursive: true });
  writeFileSync(join(webDist, 'index.html'), shell);
  writeFileSync(join(webDist, 'assets', 'app.js'), 'console.log("app")');
  const config: AppConfig = { ...testConfig(dataDir), webDistDir: webDist };
  const handle = openDatabase(config);
  const ctx: AppContext = {
    config,
    db: handle,
    repo: new Repo(handle.db),
    events: new EventBus(),
    logger: null as never,
    startedAt: Date.now(),
  };
  const server = await buildServer(ctx);
  ctx.logger = server.log;
  servers.push({ server, dataDir, ctx });
  return { server, ctx };
}

beforeEach(() => {
  resetLoginAttempts();
  resetSessionTouchThrottle();
  resetTransferAttempts();
  resetRotationCursor(0);
  clearStatsCache();
  clearHeartbeatMemo();
  upstream.calls = [];
  upstream.maxBytes = [];
  upstream.truncated = [];
  upstream.handler = () => ({ status: 200, body: '{"data":[]}', delayMs: 0 });
});

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
  while (servers.length > 0) {
    const entry = servers.pop()!;
    await entry.server.close();
    entry.ctx.db.db.close();
    rmSync(entry.dataDir, { recursive: true, force: true });
  }
});

/* --------------------------------------------------------------- fixtures */

interface Snapshot {
  kind: string;
  version: number;
  exportedAt: number;
  app: { name: string; version: string };
  settings: Record<string, string>;
  providers: Array<Record<string, unknown>>;
  models: Array<Record<string, unknown>>;
  apiKeys: Array<Record<string, unknown>>;
}

function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    exportedAt: Date.now(),
    app: { name: 'OpenCode Router', version: '1.0.0' },
    settings: {},
    providers: [],
    models: [],
    apiKeys: [],
    ...overrides,
  };
}

function providerEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'p1',
    name: 'primary',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-provider-secret',
    enabled: true,
    priority: 100,
    status: 'ok',
    cooldownUntil: null,
    lastError: null,
    lastCheckedAt: null,
    lastLatencyMs: null,
    successCount: 0,
    failureCount: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...overrides,
  };
}

function modelEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'm1', name: 'model one', providerId: 'p1', source: 'sync', ...overrides };
}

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

function imported(body: LightMyRequestResponse): { ok?: boolean; imported?: Record<string, number> } {
  return JSON.parse(body.body) as { ok?: boolean; imported?: Record<string, number> };
}

/* -------------------------------------------------------------------- A1 */

describe('A1 import reuses the PATCH settings validator', () => {
  it('rejects every out-of-range setting with 400 invalid_request and applies nothing', async () => {
    const app = await buildAdminApp();
    app.repo.createProvider({ id: 'kept', name: 'kept', baseUrl: 'https://kept.example.com/v1', apiKey: 'sk-kept' });
    app.repo.setSetting('log_retention_days', '3');
    const cookie = app.cookie();

    const cases: Array<[string, Record<string, string>]> = [
      ['log_retention_days "0"', { log_retention_days: '0' }],
      ['request_timeout_ms out of range', { request_timeout_ms: '999999999' }],
      ['max_retries above the range', { max_retries: '99' }],
      ['invalid boolean', { auto_sync_models: 'lol' }],
      ['unknown rotation strategy', { rotation_strategy: 'fastest' }],
      ['upstream_response_max_bytes gap', { upstream_response_max_bytes: '1023' }],
      ['control characters in upstream_user_agent', { upstream_user_agent: 'evil\r\nx' }],
    ];

    for (const [label, settings] of cases) {
      const response = await app.request(
        'POST',
        '/admin/api/settings/import',
        { password: PASSWORD, data: snapshot({ settings }) },
        cookie,
      );
      expect(response.statusCode, label).toBe(400);
      expect(JSON.parse(response.body).error.code, label).toBe('invalid_request');
      // Nothing was applied: the seeded provider and the previous retention survive.
      expect(app.repo.getProvider('kept'), label).not.toBeNull();
      expect(app.repo.getSetting('log_retention_days'), label).toBe('3');
    }
  });

  it('normalizes through the same table the PATCH route uses', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();

    // `asBool` accepts "yes" on PATCH, so the import must store the canonical "true".
    const response = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot({ settings: { auto_sync_models: 'yes', log_retention_days: '7' } }) },
      cookie,
    );

    expect(response.statusCode).toBe(200);
    expect(imported(response).ok).toBe(true);
    expect(app.repo.getSetting('auto_sync_models')).toBe('true');
    expect(app.repo.getSetting('log_retention_days')).toBe('7');
  });

  it('keeps the password hash and the internal bookkeeping keys on the raw path', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();
    expect(app.repo.getSetting('dashboard_password_hash')).toBe('');

    // The hash is not a range-checked setting, so a valid hash must round-trip as-is instead
    // of being sent through `validateSetting` (P03: its own format validator runs instead).
    const hash = hashPassword('imported-password');
    const response = await app.request(
      'POST',
      '/admin/api/settings/import',
      {
        password: PASSWORD,
        data: snapshot({
          settings: {
            dashboard_password_hash: hash,
            models_synced_at: '1234567890',
            models_sync_provider_id: 'p1',
          },
        }),
      },
      cookie,
    );

    expect(response.statusCode).toBe(200);
    expect(app.repo.getSetting('dashboard_password_hash')).toBe(hash);
    expect(app.repo.getSetting('models_synced_at')).toBe('1234567890');
    expect(app.repo.getSetting('models_sync_provider_id')).toBe('p1');
  });

  it('rejects a malformed dashboard_password_hash without changing the stored credential (P03)', async () => {
    const app = await buildAdminApp();
    // The current credential is the test password, so the import can be confirmed.
    app.repo.setSetting('dashboard_password_hash', hashPassword(PASSWORD));
    const stored = app.repo.getSetting('dashboard_password_hash');
    const cookie = app.cookie();

    const malformed = [
      'scrypt$16384$8$1$c2FsdA$', // empty derived key: any password used to pass
      'scrypt$16384$8$1$$aGFzaA', // empty salt
      'scrypt$0$8$1$c2FsdA$aGFzaA', // zero N
      'scrypt$1048576$8$1$c2FsdA$aGFzaA', // N above the scan band
      'scrypt$16385$8$1$c2FsdA$aGFzaA', // N not a power of two
      'scrypt$16384$8$0$c2FsdA$aGFzaA', // zero p
      'scrypt$16384$8$1$c2FsdA$!!!', // malformed base64url
      'argon2$16384$8$1$c2FsdA$aGFzaA', // wrong algorithm
      'nonsense', // not a hash at all
    ];

    for (const hash of malformed) {
      const response = await app.request(
        'POST',
        '/admin/api/settings/import',
        { password: PASSWORD, data: snapshot({ settings: { dashboard_password_hash: hash } }) },
        cookie,
      );
      expect(response.statusCode, hash).toBe(400);
      expect(JSON.parse(response.body).error.code, hash).toBe('invalid_request');
      expect(app.repo.getSetting('dashboard_password_hash'), hash).toBe(stored);
    }

    // An empty value still means "keep the current password" instead of being refused.
    const keep = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot({ settings: { dashboard_password_hash: '' } }) },
      cookie,
    );
    expect(keep.statusCode).toBe(200);
    expect(app.repo.getSetting('dashboard_password_hash')).toBe(stored);
  });
});

/* -------------------------------------------------------------------- A4 */

describe('A4 admin probe body cap', () => {
  it('caps the probe body at upstream_response_max_bytes when set, else 8 MiB', async () => {
    const app = await buildAdminApp();
    const provider = app.repo.createProvider({
      id: 'p1',
      name: 'primary',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-provider-secret',
    });

    await probeAndRecord(app.ctx, provider, { cooldownMs: 0, log: () => {} });
    expect(upstream.maxBytes.at(-1)).toBe(DEFAULT_PROBE_MAX_BYTES);

    app.repo.setSetting('upstream_response_max_bytes', '2048');
    await probeAndRecord(app.ctx, provider, { cooldownMs: 0, log: () => {} });
    expect(upstream.maxBytes.at(-1)).toBe(2048);
  });

  it('fails the probe safely when the catalog exceeds the cap', async () => {
    upstream.handler = () => ({
      status: 200,
      body: JSON.stringify({ data: Array.from({ length: 200 }, (_, index) => ({ id: `model-${index}` })) }),
      delayMs: 0,
    });

    const probe = await probeProvider({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk' }, 1_000, 64);

    expect(probe.ok).toBe(false);
    // Client-facing message stays generic; the limit detail is server-side only.
    expect(probe.error).toBe('Upstream request failed');
    expect(probe.detail ?? '').toContain('64');
    expect(probe.models).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------- A5 */

describe('A5 import resets the derived runtime state', () => {
  it('clears the stats cache, resets the rotation cursor and prunes transfer attempts', async () => {
    const app = await buildAdminApp();
    for (const id of ['p1', 'p2', 'p3']) {
      app.repo.createProvider({ id, name: id, baseUrl: `https://${id}.example.com/v1`, apiKey: 'sk-key' });
    }
    const cookie = app.cookie();
    const exported = JSON.parse(
      (await app.request('POST', '/admin/api/settings/export', { password: PASSWORD }, cookie)).body,
    ) as Snapshot;

    // Advance the round-robin cursor so a reset is observable.
    resetRotationCursor(0);
    orderProviders(app.repo.listProviders(), Date.now(), 'round-robin');
    resetTransferAttempts();
    await app.request('POST', '/admin/api/settings/export', { password: 'nope' }, cookie);
    expect(transferAttemptCount()).toBe(1);

    const statsSpy = vi.spyOn(app.repo, 'statsOverview');
    await app.request('GET', '/admin/api/stats', undefined, cookie);
    await app.request('GET', '/admin/api/stats', undefined, cookie);
    expect(statsSpy).toHaveBeenCalledTimes(1);

    const response = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: exported },
      cookie,
    );
    expect(response.statusCode).toBe(200);

    // Rotation cursor back at index 0: the first listed provider leads again.
    const ordered = orderProviders(app.repo.listProviders(), Date.now(), 'round-robin');
    expect(ordered.candidates.map((entry) => entry.id).slice(0, 1)).toEqual(['p1']);

    // The ~2 s TTL cache must not survive the restore.
    await app.request('GET', '/admin/api/stats', undefined, cookie);
    expect(statsSpy).toHaveBeenCalledTimes(2);

    // The transfer buckets are keyed by session ids the import just revoked.
    expect(transferAttemptCount()).toBe(0);
  });
});

/* -------------------------------------------------------------------- A6 */

describe('A6 imported providers run the route validators', () => {
  it('rejects control characters, non-ASCII keys and non-http schemes', async () => {
    const app = await buildAdminApp();
    app.repo.createProvider({ id: 'kept', name: 'kept', baseUrl: 'https://kept.example.com/v1', apiKey: 'sk-kept' });
    const cookie = app.cookie();

    const cases: Array<[string, Record<string, unknown>]> = [
      ['CRLF in apiKey', { apiKey: 'sk-evil\r\nX-Injected: 1' }],
      ['non-ASCII apiKey', { apiKey: 'ключ-провайдера' }],
      ['ftp baseUrl', { baseUrl: 'ftp://api.example.com/v1' }],
      ['userinfo in baseUrl', { baseUrl: 'https://user:pass@api.example.com/v1' }],
      ['malformed baseUrl', { baseUrl: 'http://' }],
      ['non-http scheme with a public host', { baseUrl: 'ws://api.example.com/v1' }],
    ];

    for (const [label, patch] of cases) {
      const response = await app.request(
        'POST',
        '/admin/api/settings/import',
        { password: PASSWORD, data: snapshot({ providers: [providerEntry(patch)] }) },
        cookie,
      );
      expect(response.statusCode, label).toBe(400);
      expect(JSON.parse(response.body).error.code, label).toBe('invalid_request');
      expect(app.repo.getProvider('kept'), label).not.toBeNull();
      expect(app.repo.getProvider('p1'), label).toBeNull();
    }

    // A valid http(s) provider still imports.
    const accepted = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot({ providers: [providerEntry()] }) },
      cookie,
    );
    expect(accepted.statusCode).toBe(200);
    expect(app.repo.getProvider('p1')?.baseUrl).toBe('https://api.example.com/v1');
  });
});

/* -------------------------------------------------------------------- A9 */

describe('A9 bootstrap counts without materializing the catalog', () => {
  it('reports the row counts through the COUNT helpers', async () => {
    const app = await buildAdminApp();
    app.repo.createProvider({ id: 'p1', name: 'p1', baseUrl: 'https://p1.example.com/v1', apiKey: 'sk-key' });
    app.repo.upsertModel({ id: 'm1', name: 'one', providerId: 'p1' });
    app.repo.upsertModel({ id: 'm2', name: 'two', providerId: 'p1' });
    app.repo.createApiKey('laptop');
    app.repo.createApiKey('desktop');

    const listModels = vi.spyOn(app.repo, 'listModels');
    const listApiKeys = vi.spyOn(app.repo, 'listApiKeys');
    const body = JSON.parse(
      (await app.request('GET', '/admin/api/bootstrap', undefined, app.cookie())).body,
    ) as { modelCount: number; keyCount: number };

    expect(body.modelCount).toBe(2);
    expect(body.keyCount).toBe(2);
    // A9: the whole-catalog reads must be gone from this route.
    expect(listModels).not.toHaveBeenCalled();
    expect(listApiKeys).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------- A10 */

describe('A10 heartbeat memo and stats invalidation', () => {
  it('shares one recentCounts call across clients inside the memo window', async () => {
    const app = await buildAdminApp();
    app.repo.insertLog(logRow('log-1'));

    const spy = vi.spyOn(app.repo, 'recentCounts');
    const first = statsHeartbeat(app.ctx);
    const second = statsHeartbeat(app.ctx);

    expect(first.requestsLast60s).toBe(1);
    expect(second.requestsLast60s).toBe(1);
    expect(first.errorsLast60s).toBe(0);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(60_000);

    clearHeartbeatMemo();
    statsHeartbeat(app.ctx);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('invalidates the stats cache when the logs are cleared', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();
    app.repo.insertLog(logRow('log-1'));

    const statsSpy = vi.spyOn(app.repo, 'statsOverview');
    const before = JSON.parse(
      (await app.request('GET', '/admin/api/stats?window=1h', undefined, cookie)).body,
    ) as { totals: { requests: number } };
    expect(before.totals.requests).toBe(1);
    expect(statsSpy).toHaveBeenCalledTimes(1);

    const cleared = await app.request('DELETE', '/admin/api/logs', undefined, cookie);
    expect(cleared.statusCode).toBe(200);

    const after = JSON.parse(
      (await app.request('GET', '/admin/api/stats?window=1h', undefined, cookie)).body,
    ) as { totals: { requests: number } };
    // Without the invalidation the 2 s TTL would still answer 1 here.
    expect(after.totals.requests).toBe(0);
    expect(statsSpy).toHaveBeenCalledTimes(2);
  });
});

/* ------------------------------------------------------------------- A11 */

describe('A11 multi-provider sync reports a probe failure once', () => {
  it('carries the measured latency and logs the failure a single time', async () => {
    const app = await buildAdminApp();
    app.repo.createProvider({ id: 'p1', name: 'good', baseUrl: 'https://good.example.com/v1', apiKey: 'sk-key' });
    app.repo.createProvider({ id: 'p2', name: 'bad', baseUrl: 'https://bad.example.com/v1', apiKey: 'sk-key' });

    upstream.handler = (baseUrl) =>
      baseUrl.includes('bad')
        ? { status: 502, body: '{"error":"upstream secret detail"}', delayMs: 7 }
        : { status: 200, body: '{"data":[{"id":"m1"}]}', delayMs: 0 };

    const result = await syncAllEnabledProviders(app.ctx, { concurrency: 1 });
    const failed = result.providers.find((outcome) => outcome.providerId === 'p2');

    expect(failed).toBeDefined();
    expect(failed!.ok).toBe(false);
    // The real measured round-trip is reported, not a hard-coded 0.
    expect(failed!.latencyMs).toBeGreaterThan(0);
    expect(failed!.error).not.toContain('secret');
    expect(failed!.error).toBe('Upstream request failed while syncing models for provider "bad"');

    const failureLogs = app.logger.warnings.filter(
      (entry) => entry.message === 'provider model sync probe failed' || entry.message === 'provider model sync failed',
    );
    expect(failureLogs).toHaveLength(1);
    expect(failureLogs[0]!.message).toBe('provider model sync probe failed');

    // The counters were persisted exactly once by the shared failure path.
    expect(app.repo.getProvider('p2')?.failureCount).toBe(1);
    expect(app.repo.getProvider('p1')?.successCount).toBe(1);
  });
});

/* ------------------------------------------------------------------- A12 */

describe('A12 imported numbers must be integers', () => {
  it('rejects fractional and unparsable present values', async () => {
    const app = await buildAdminApp();
    app.repo.createProvider({ id: 'kept', name: 'kept', baseUrl: 'https://kept.example.com/v1', apiKey: 'sk-kept' });
    const cookie = app.cookie();

    const cases: Array<[string, Snapshot]> = [
      ['fractional contextLength', snapshot({ providers: [providerEntry()], models: [modelEntry({ contextLength: 1.9 })] })],
      [
        'fractional maxOutputTokens string',
        snapshot({ providers: [providerEntry()], models: [modelEntry({ maxOutputTokens: '128000.7' })] }),
      ],
      [
        'unparsable contextLength',
        snapshot({ providers: [providerEntry()], models: [modelEntry({ contextLength: 'lots' })] }),
      ],
      [
        'unparsable cooldownUntil',
        snapshot({ providers: [providerEntry({ cooldownUntil: 'oops' })] }),
      ],
      [
        'fractional priority',
        snapshot({ providers: [providerEntry({ priority: 1.5 })] }),
      ],
      [
        'fractional failureCount',
        snapshot({ providers: [providerEntry({ failureCount: 2.5 })] }),
      ],
    ];

    for (const [label, data] of cases) {
      const response = await app.request('POST', '/admin/api/settings/import', { password: PASSWORD, data }, cookie);
      expect(response.statusCode, label).toBe(400);
      expect(JSON.parse(response.body).error.code, label).toBe('invalid_request');
      expect(app.repo.getProvider('kept'), label).not.toBeNull();
    }
  });

  it('stores integer values unchanged', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();

    const response = await app.request(
      'POST',
      '/admin/api/settings/import',
      {
        password: PASSWORD,
        data: snapshot({
          providers: [providerEntry({ lastLatencyMs: 1234 })],
          models: [modelEntry({ contextLength: 4096, maxOutputTokens: '8192' })],
        }),
      },
      cookie,
    );

    expect(response.statusCode).toBe(200);
    expect(app.repo.getProvider('p1')?.lastLatencyMs).toBe(1234);
    const model = app.repo.getModel('m1');
    expect(model?.contextLength).toBe(4096);
    expect(model?.maxOutputTokens).toBe(8192);
  });
});

/* ------------------------------------------------------------------- A14 */

describe('A14 session touch is non-fatal and throttled after success', () => {
  it('retries after a failed write and records the throttle only on success', () => {
    const touchSession = vi.fn<() => void>();
    touchSession.mockImplementation(() => {
      throw new Error('SQLITE_BUSY');
    });
    const ctx = { repo: { touchSession }, logger: loggerFor(captureLogger()) } as unknown as AppContext;

    expect(() => touchSessionThrottled(ctx, 'session-1')).not.toThrow();
    expect(() => touchSessionThrottled(ctx, 'session-1')).not.toThrow();
    // A failed write must leave the throttle open for the next request.
    expect(touchSession).toHaveBeenCalledTimes(2);

    touchSession.mockImplementation(() => {});
    touchSessionThrottled(ctx, 'session-1');
    touchSessionThrottled(ctx, 'session-1');
    expect(touchSession).toHaveBeenCalledTimes(3);
  });

  it('does not turn an authenticated request into a 500', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();
    const touchSession = vi.spyOn(app.repo, 'touchSession').mockImplementation(() => {
      throw new Error('SQLITE_BUSY');
    });

    const response = await app.request('GET', '/admin/api/session', undefined, cookie);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).authenticated).toBe(true);
    expect(touchSession).toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------- A15 */

describe('A15 framework/internal 4xx messages are masked', () => {
  function harness(): { handler: ReturnType<typeof createAdminErrorHandler>; sent: Array<{ status: number; payload: unknown }>; reply: FastifyReply } {
    const sent: Array<{ status: number; payload: unknown }> = [];
    const ctx = { logger: { error: () => {} } } as unknown as AppContext;
    const reply = {
      status: (status: number) => ({
        send: (payload: unknown) => {
          sent.push({ status, payload });
        },
      }),
    } as unknown as FastifyReply;
    return { handler: createAdminErrorHandler(ctx), sent, reply };
  }

  it('masks a Fastify parser error and a codeless 4xx', () => {
    const { handler, sent, reply } = harness();
    const request = { url: '/admin/api/settings/import' };

    handler(
      {
        statusCode: 415,
        code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE',
        message: 'Unsupported Media Type: application/x-www-form-urlencoded at parser',
      },
      request,
      reply,
    );
    expect(sent[0]!.status).toBe(415);
    expect(sent[0]!.payload).toEqual({ error: { message: 'Invalid request', code: 'invalid_request' } });
    expect(JSON.stringify(sent[0]!.payload)).not.toContain('Media');

    sent.length = 0;
    handler({ statusCode: 413, message: 'Request body is too large (limit 1048576 bytes)' }, request, reply);
    expect(sent[0]!.payload).toEqual({ error: { message: 'Invalid request', code: 'invalid_request' } });
    expect(JSON.stringify(sent[0]!.payload)).not.toContain('1048576');
  });

  it('keeps authored HttpError text and an explicit contract code', () => {
    const { handler, sent, reply } = harness();
    const request = { url: '/admin/api/logs' };

    handler(new HttpError(404, 'log_not_found', 'Log "x" not found'), request, reply);
    expect(sent[0]!.payload).toEqual({ error: { message: 'Log "x" not found', code: 'log_not_found' } });

    // A non-FST code is part of the contract: the code survives, the internal message does not.
    sent.length = 0;
    handler({ statusCode: 404, code: 'session_not_found', message: 'row missing in sessions at 0x1' }, request, reply);
    expect(sent[0]!.payload).toEqual({ error: { message: 'Invalid request', code: 'session_not_found' } });
  });
});

/* ------------------------------------------------------------------- A16 */

describe('A16 transfer attempt buckets are pruned', () => {
  it('drops an expired bucket when a later failure is recorded', async () => {
    const app = await buildAdminApp();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const staleCookie = app.cookie();
      await app.request('POST', '/admin/api/settings/export', { password: 'nope' }, staleCookie);
      expect(transferAttemptCount()).toBe(1);

      // Past the rate-limit window: the bucket for the now-deleted session is dead.
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z').getTime() + TRANSFER_WINDOW_MS + 1_000);
      const freshCookie = app.cookie();
      await app.request('POST', '/admin/api/settings/export', { password: 'nope' }, freshCookie);

      // Only the fresh bucket remains (2 means the stale one leaked).
      expect(transferAttemptCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ------------------------------------------------------------------- A17 */

describe('A17 security headers', () => {
  const inline = "window.__theme = 'dark';";
  const shell = `<!doctype html><html><head><script>${inline}</script></head><body><div id="root"></div></body></html>`;

  it('sets the header policy and a CSP that allows the shell inline script by hash', async () => {
    const { server } = await buildServerApp(shell);
    const response = await server.inject({ method: 'GET', url: '/login' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('DENY');
    expect(response.headers['referrer-policy']).toBe('same-origin');

    const csp = String(response.headers['content-security-policy']);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    const hash = `'sha256-${createHash('sha256').update(inline, 'utf8').digest('base64')}'`;
    expect(csp).toContain(hash);
    expect(csp).toContain(`script-src 'self' ${hash}`);
    const scriptSrc = /(?:^|; )script-src ([^;]+)/.exec(csp)?.[1] ?? '';
    expect(scriptSrc).not.toContain('unsafe-inline');
    // The static shell assets are same-origin, so no third-party origin is needed.
    expect(csp).toContain("img-src 'self' data:");

    // The dashboard shell stays behind the session gate; the redirect still carries the headers.
    const dashboard = await server.inject({ method: 'GET', url: '/dashboard' });
    expect(dashboard.statusCode).toBe(302);
    expect(dashboard.headers['x-frame-options']).toBe('DENY');
  });

  it('scopes cache-control: no-store to /admin/api/*', async () => {
    const { server } = await buildServerApp(shell);
    const admin = await server.inject({ method: 'GET', url: '/admin/api/session' });
    expect(admin.statusCode).toBe(200);
    expect(admin.headers['cache-control']).toBe('no-store');

    const shellResponse = await server.inject({ method: 'GET', url: '/login' });
    expect(shellResponse.statusCode).toBe(200);
    expect(shellResponse.headers['cache-control']).toBeUndefined();

    const asset = await server.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    // No-store is scoped to the admin API; static assets keep their own caching headers.
    expect(asset.headers['cache-control']).not.toBe('no-store');
  });
});

/* ------------------------------------------------------------------- A18 */

describe('A18 activity pushes the audit prefix into SQL', () => {
  it('asks the repository for provider audit rows only', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();
    app.repo.audit('dashboard', 'provider.update', 'p1', 'name changed');
    app.repo.audit('dashboard', 'settings.update', null, 'max_retries=3');

    const prefixSpy = vi.spyOn(app.repo, 'listAuditByActionPrefix');
    const body = JSON.parse(
      (await app.request('GET', '/admin/api/activity?limit=20', undefined, cookie)).body,
    ) as { items: Array<{ type: string; title: string }> };

    expect(prefixSpy).toHaveBeenCalledWith('provider', 20);
    const titles = body.items.filter((item) => item.type === 'provider').map((item) => item.title);
    expect(titles).toContain('provider.update');
    expect(titles).not.toContain('settings.update');
    expect(body.items.some((item) => item.title === 'settings.update')).toBe(false);
  });
});

/* -------------------------------------------------------------------- P06 */

describe('P06 capped admin probe error bodies', () => {
  it('reads a non-2xx probe body through readTruncatedText with the probe cap', async () => {
    upstream.handler = () => ({ status: 500, body: 'z'.repeat(2048), delayMs: 0 });

    const probe = await probeProvider({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk' }, 1_000, 64);

    expect(probe.ok).toBe(false);
    // The unbounded `response.text()` path is gone: the body is read with the cap and the
    // returned excerpt is exactly that prefix.
    expect(upstream.truncated.at(-1)).toEqual({ maxBytes: 64, length: 64 });
    // Generic client message; the server-side detail stays bounded too.
    expect(probe.error).toBe('Upstream request failed (HTTP 500)');
    expect(probe.detail?.length ?? 0).toBeLessThanOrEqual(500);
  });

  it('never buffers more than ERROR_BODY_MAX_BYTES on the default cap', async () => {
    upstream.handler = () => ({ status: 503, body: 'z'.repeat(4096), delayMs: 0 });

    const probe = await probeProvider({ baseUrl: 'https://api.example.com/v1', apiKey: 'sk' });

    expect(probe.ok).toBe(false);
    expect(upstream.truncated.at(-1)?.maxBytes).toBe(ERROR_BODY_MAX_BYTES);
  });

  it('honors upstream_response_max_bytes for a draft provider test', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();
    app.repo.setSetting('upstream_response_max_bytes', '1024');
    upstream.handler = () => ({ status: 500, body: 'z'.repeat(4096), delayMs: 0 });

    const response = await app.request(
      'POST',
      '/admin/api/providers/test',
      { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-provider-secret' },
      cookie,
    );

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).ok).toBe(false);
    expect(upstream.truncated.at(-1)).toEqual({ maxBytes: 1024, length: 1024 });
  });
});

/* ----------------------------------------------------------------- P12(4) */

describe('P12(4) POST /admin/api/logs/prune', () => {
  const DAY_MS = 24 * 60 * 60 * 1000;

  it('removes logs older than the window, audits the prune and invalidates the stats cache', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();
    const now = Date.now();
    app.repo.insertLog({ ...logRow('old-log'), ts: now - 10 * DAY_MS });
    app.repo.insertLog({ ...logRow('recent-log'), ts: now - DAY_MS });

    // Warm the ~2 s stats TTL cache so the invalidation is observable.
    const statsSpy = vi.spyOn(app.repo, 'statsOverview');
    await app.request('GET', '/admin/api/stats', undefined, cookie);
    expect(statsSpy).toHaveBeenCalledTimes(1);

    const response = await app.request('POST', '/admin/api/logs/prune', { days: 5 }, cookie);

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).removed).toBe(1);
    expect(app.repo.getLog('old-log')).toBeNull();
    expect(app.repo.getLog('recent-log')).not.toBeNull();
    const auditRow = app.repo.listAudit(30).find((row) => row.action === 'log.prune');
    expect(auditRow?.detail).toContain('days=5 removed=1');

    await app.request('GET', '/admin/api/stats', undefined, cookie);
    expect(statsSpy).toHaveBeenCalledTimes(2);
  });

  it('rejects a days value outside 1..3650 without deleting anything', async () => {
    const app = await buildAdminApp();
    const cookie = app.cookie();
    app.repo.insertLog({ ...logRow('old-log'), ts: Date.now() - 10 * DAY_MS });

    for (const days of [0, 3651, -1, 'abc']) {
      const response = await app.request('POST', '/admin/api/logs/prune', { days }, cookie);
      expect(response.statusCode, String(days)).toBe(400);
      expect(JSON.parse(response.body).error.code, String(days)).toBe('invalid_request');
      expect(app.repo.getLog('old-log'), String(days)).not.toBeNull();
    }
  });
});
