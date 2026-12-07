/**
 * Route-level coverage for the admin API changes: login brute-force guard
 * (FEAT-08), settings validate-then-apply (AD-06), provider SSRF/origin/cooldown
 * (AD-01/AD-04/AD-07/GW-15), bulk model writes (AD-05), audit attribution
 * (FEAT-05), the SSE stream guards (AD-10), the sync guards (AD-03/FEAT-09) and
 * the server-side `/index.html` shell gate.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOGIN_GLOBAL_MAX_ATTEMPTS,
  LOGIN_MAX_ATTEMPTS,
  checkLoginRateLimit,
  recordLoginFailure,
  resetLoginAttempts,
} from '../src/admin/auth.js';
import { registerAdminRoutes } from '../src/admin/index.js';
import { SESSION_COOKIE, buildSessionCookie } from '../src/admin/session.js';
import { registerStatsRoutes } from '../src/admin/stats.js';
import {
  EVENTS_HEARTBEAT_MS,
  MAX_EVENTS_STREAMS,
  acquireEventStream,
  activeEventStreamCount,
  eventStreamAuthorized,
  releaseEventStream,
  resetEventStreams,
} from '../src/admin/stats.js';
import type { AppConfig } from '../src/config.js';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import { buildServer } from '../src/server.js';
import type { SessionRow } from '../src/types.js';
import { testConfig } from './helpers.js';

/* ------------------------------------------------------------------ upstream mock */

const upstream = vi.hoisted(() => ({
  status: 200,
  payload: { object: 'list', data: [{ id: 'm1' }, { id: 'm2' }] } as unknown,
  calls: [] as Array<{ baseUrl: string; apiKey: string; path: string }>,
}));

vi.mock('../src/util/upstream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/util/upstream.js')>();
  return {
    ...actual,
    upstreamFetch: async (request: { baseUrl: string; apiKey: string; path: string }) => {
      upstream.calls.push({ baseUrl: request.baseUrl, apiKey: request.apiKey, path: request.path });
      const body = typeof upstream.payload === 'string' ? upstream.payload : JSON.stringify(upstream.payload);
      return {
        status: upstream.status,
        ok: upstream.status >= 200 && upstream.status < 300,
        headers: new Headers({ 'content-type': 'application/json' }),
        response: new Response(body, { status: upstream.status, headers: { 'content-type': 'application/json' } }),
        dispose: () => {},
        abort: () => {},
        abortReason: null,
      };
    },
  };
});

/* ----------------------------------------------------------------------- harness */

interface TestApp {
  app: FastifyInstance;
  ctx: AppContext;
  repo: Repo;
  handle: DbHandle;
  dataDir: string;
  /** A valid signed session cookie for direct route calls. */
  cookie(): string;
  /** Real `/login` round-trip; returns the cookie header value. */
  login(password?: string): Promise<string>;
  request(method: string, url: string, payload?: unknown, cookie?: string): Promise<LightMyRequestResponse>;
  json<T>(method: string, url: string, payload?: unknown, cookie?: string): Promise<T>;
  close(): Promise<void>;
}

async function buildAdminApp(configOverrides: Partial<AppConfig> = {}): Promise<TestApp> {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-admin-'));
  const config: AppConfig = { ...testConfig(dataDir), ...configOverrides };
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

  const request = async (
    method: string,
    url: string,
    payload?: unknown,
    cookie?: string,
  ): Promise<LightMyRequestResponse> =>
    app.inject({
      method: method as 'GET',
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      ...(cookie === undefined ? {} : { headers: { cookie } }),
    });

  return {
    app,
    ctx,
    repo,
    handle,
    dataDir,
    cookie(): string {
      const session = repo.createSession({
        id: randomUUID(),
        ttlMs: config.sessionTtlMs,
        clientIp: '127.0.0.1',
        userAgent: 'vitest',
      });
      return `${SESSION_COOKIE}=${buildSessionCookie(ctx.db.secret, session.id, session.expiresAt)}`;
    },
    async login(password = '123456'): Promise<string> {
      const response = await request('POST', '/admin/api/login', { password });
      const cookie = response.cookies.find((item) => item.name === SESSION_COOKIE);
      if (!cookie) throw new Error(`login failed: ${response.statusCode} ${response.body}`);
      return `${SESSION_COOKIE}=${cookie.value}`;
    },
    request,
    async json<T>(method: string, url: string, payload?: unknown, cookie?: string): Promise<T> {
      const response = await request(method, url, payload, cookie);
      return JSON.parse(response.body) as T;
    },
    async close(): Promise<void> {
      await app.close();
      handle.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

let app: TestApp;

beforeEach(async () => {
  resetLoginAttempts();
  resetEventStreams();
  upstream.status = 200;
  upstream.payload = { object: 'list', data: [{ id: 'm1' }, { id: 'm2' }] };
  upstream.calls = [];
  app = await buildAdminApp();
});

afterEach(async () => {
  await app.close();
});

/* ------------------------------------------------------------------------ login */

describe('login brute-force guard (FEAT-08)', () => {
  it('limits per IP after LOGIN_MAX_ATTEMPTS failures', () => {
    for (let index = 0; index < LOGIN_MAX_ATTEMPTS; index += 1) recordLoginFailure('10.0.0.1');
    const hit = checkLoginRateLimit('10.0.0.1');
    expect(hit?.scope).toBe('ip');
    expect(hit?.retryAfterMs).toBeGreaterThan(0);
    expect(checkLoginRateLimit('10.0.0.2')).toBeNull();
  });

  it('limits globally across many IPs', () => {
    for (let index = 0; index < LOGIN_GLOBAL_MAX_ATTEMPTS; index += 1) {
      recordLoginFailure(`10.0.${Math.floor(index / 250)}.${index % 250}`);
    }
    const hit = checkLoginRateLimit('198.51.100.7');
    expect(hit?.scope).toBe('global');
    expect(hit?.retryAfterMs).toBeGreaterThan(0);
  });

  it('returns 429 + retry-after from the route and blocks even a correct password', async () => {
    for (let index = 0; index < LOGIN_MAX_ATTEMPTS; index += 1) {
      const failed = await app.request('POST', '/admin/api/login', { password: 'wrong' });
      expect(failed.statusCode).toBe(401);
    }
    const limited = await app.request('POST', '/admin/api/login', { password: '123456' });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBeDefined();
    const body = JSON.parse(limited.body) as { error: { code: string; retryAfter: number } };
    expect(body.error.code).toBe('too_many_attempts');
    expect(body.error.retryAfter).toBeGreaterThanOrEqual(1);
    expect(Number(limited.headers['retry-after'])).toBe(body.error.retryAfter);
  });

  it('clears the per-IP counter after a successful login', async () => {
    for (let index = 0; index < 3; index += 1) {
      await app.request('POST', '/admin/api/login', { password: 'wrong' });
    }
    expect(checkLoginRateLimit('127.0.0.1')).toBeNull();
    const ok = await app.request('POST', '/admin/api/login', { password: '123456' });
    expect(ok.statusCode).toBe(200);
    expect(checkLoginRateLimit('127.0.0.1')).toBeNull();
  });
});

/* --------------------------------------------------------------------- settings */

describe('PATCH /settings (AD-06, audit_retention_days, stream_idle_timeout_ms)', () => {
  it('rejects the whole patch when one value is invalid', async () => {
    const cookie = app.cookie();
    const response = await app.request('PATCH', '/admin/api/settings', { max_retries: '5', request_timeout_ms: 999 }, cookie);
    expect(response.statusCode).toBe(400);
    expect(app.repo.getSetting('max_retries')).toBe('3');
    expect(app.repo.getSetting('request_timeout_ms')).toBe('600000');
  });

  it('applies every valid entry in one transaction and reports ignored keys', async () => {
    const cookie = app.cookie();
    const body = await app.json<{ changed: string[]; ignored: string[]; settings: Record<string, string> }>(
      'PATCH',
      '/admin/api/settings',
      { max_retries: '5', audit_retention_days: '30', stream_idle_timeout_ms: '60000', nope: '1' },
      cookie,
    );
    expect(body.changed.sort()).toEqual(['audit_retention_days', 'max_retries', 'stream_idle_timeout_ms']);
    expect(body.ignored).toEqual(['nope']);
    expect(app.repo.getSetting('max_retries')).toBe('5');
    expect(app.repo.getSetting('audit_retention_days')).toBe('30');
    expect(app.repo.getSetting('stream_idle_timeout_ms')).toBe('60000');
    expect(body.settings.stream_idle_timeout_ms).toBe('60000');
  });

  it('validates both new ranges', async () => {
    const cookie = app.cookie();
    for (const payload of [
      { audit_retention_days: '0' },
      { audit_retention_days: '3651' },
      { stream_idle_timeout_ms: '999' },
      { stream_idle_timeout_ms: '3600001' },
    ]) {
      const response = await app.request('PATCH', '/admin/api/settings', payload, cookie);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    const ok = await app.request('PATCH', '/admin/api/settings', { stream_idle_timeout_ms: '1000' }, cookie);
    expect(ok.statusCode).toBe(200);
    expect(app.repo.getSetting('stream_idle_timeout_ms')).toBe('1000');
    expect(app.repo.getSetting('audit_retention_days')).toBe('90');
  });

  it('rejects control characters in upstream_user_agent', async () => {
    const cookie = app.cookie();
    const response = await app.request('PATCH', '/admin/api/settings', { upstream_user_agent: 'ok\r\nX-Evil: 1' }, cookie);
    expect(response.statusCode).toBe(400);
    expect(app.repo.getSetting('upstream_user_agent')).toBe('opencode-router/1.0');
  });
});

describe('audit attribution (FEAT-05)', () => {
  it('records the session id as actor and the client IP in the detail', async () => {
    const cookie = await app.login();
    const patched = await app.request('PATCH', '/admin/api/settings', { max_retries: '4' }, cookie);
    expect(patched.statusCode).toBe(200);
    const body = await app.json<{
      items: Array<{ action: string; actor: string; detail: string | null; target: string | null }>;
    }>('GET', '/admin/api/audit?limit=20', undefined, cookie);
    const entry = body.items.find((item) => item.action === 'settings.update');
    expect(entry, 'settings.update audit entry missing').toBeDefined();
    expect(entry!.actor).toMatch(/^session:/);
    expect(entry!.detail).toContain('ip=127.0.0.1');
    expect(entry!.detail).toContain('changed=max_retries');
    const login = body.items.find((item) => item.action === 'auth.login');
    // A3: the public login route has `adminSession === null`, so the actor must be
    // passed explicitly — otherwise the row cannot be tied to the session it created.
    expect(login?.actor).toMatch(/^session:/);
    expect(login?.actor).toBe(`session:${login?.target}`);
    expect(login?.actor).not.toBe('dashboard');
  });
});

/* -------------------------------------------------------------------- providers */

describe('providers', () => {
  function seedProvider(id = 'p1', baseUrl = 'https://api.example.com/v1'): void {
    app.repo.createProvider({ id, name: 'Primary', baseUrl, apiKey: 'stored-secret-key' });
  }

  it('resets a stale cooldown when baseUrl, apiKey or enabled changes (AD-07)', async () => {
    seedProvider();
    const cookie = app.cookie();

    app.repo.recordProviderFailure('p1', 429, 'rate limited', 60_000);
    expect(app.repo.getProvider('p1')?.status).toBe('cooldown');
    const patched = await app.request('PATCH', '/admin/api/providers/p1', { apiKey: 'rotated-key' }, cookie);
    expect(patched.statusCode).toBe(200);
    expect(app.repo.getProvider('p1')?.status).toBe('unknown');
    expect(app.repo.getProvider('p1')?.cooldownUntil).toBeNull();

    app.repo.recordProviderFailure('p1', 429, 'rate limited', 60_000);
    const priority = await app.request('PATCH', '/admin/api/providers/p1', { priority: 5 }, cookie);
    expect(priority.statusCode).toBe(200);
    expect(app.repo.getProvider('p1')?.status).toBe('cooldown');
    expect(app.repo.getProvider('p1')?.cooldownUntil).toBeGreaterThan(Date.now());
  });

  it('rejects control characters in name and id (GW-10)', async () => {
    const cookie = app.cookie();
    for (const payload of [
      { name: 'bad\r\nname', baseUrl: 'https://api.example.com/v1', apiKey: 'k' },
      { name: 'ok', id: 'bad\nid', baseUrl: 'https://api.example.com/v1', apiKey: 'k' },
    ]) {
      const response = await app.request('POST', '/admin/api/providers', payload, cookie);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    seedProvider();
    const patch = await app.request('PATCH', '/admin/api/providers/p1', { name: 'x\ry' }, cookie);
    expect(patch.statusCode).toBe(400);
  });

  it('never returns the raw provider key (AD-08)', async () => {
    seedProvider();
    const body = await app.json<{ providers: Array<{ apiKeyMasked: string }> }>('GET', '/admin/api/providers', undefined, app.cookie());
    expect(JSON.stringify(body)).not.toContain('stored-secret-key');
    expect(body.providers[0]?.apiKeyMasked).toBe('st...ey');
  });

  it('deletes a provider together with its synced models (AD-02)', async () => {
    seedProvider();
    app.repo.upsertModel({ id: 'sync-1', providerId: 'p1', source: 'sync' });
    app.repo.upsertModel({ id: 'sync-2', providerId: 'p1', source: 'sync' });
    app.repo.upsertModel({ id: 'manual' });
    const body = await app.json<{ ok: boolean; modelsRemoved: number }>('DELETE', '/admin/api/providers/p1', undefined, app.cookie());
    expect(body).toEqual({ ok: true, modelsRemoved: 2 });
    expect(app.repo.getProvider('p1')).toBeNull();
    expect(app.repo.listModels().map((model) => model.id)).toEqual(['manual']);
  });

  it('reuses a stored key only for the stored origin (AD-04)', async () => {
    seedProvider();
    const cookie = app.cookie();

    const sameOrigin = await app.json<{ ok: boolean; models: number }>(
      'POST',
      '/admin/api/providers/test',
      { id: 'p1', baseUrl: 'https://api.example.com/v2' },
      cookie,
    );
    expect(sameOrigin.ok).toBe(true);
    expect(upstream.calls[0]?.apiKey).toBe('stored-secret-key');

    upstream.calls = [];
    const crossOrigin = await app.request(
      'POST',
      '/admin/api/providers/test',
      { id: 'p1', baseUrl: 'https://evil.example.com/v1' },
      cookie,
    );
    expect(crossOrigin.statusCode).toBe(400);
    expect((JSON.parse(crossOrigin.body) as { error: { code: string } }).error.code).toBe('api_key_required');
    expect(upstream.calls).toHaveLength(0);

    const explicit = await app.request(
      'POST',
      '/admin/api/providers/test',
      { id: 'p1', baseUrl: 'https://evil.example.com/v1', apiKey: 'explicit' },
      cookie,
    );
    expect(explicit.statusCode).toBe(200);
    expect(upstream.calls[0]?.apiKey).toBe('explicit');
  });

  it('rejects a stored provider whose URL points at a private host (AD-01/GW-12)', async () => {
    app.repo.createProvider({ id: 'legacy', name: 'Legacy', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k' });
    const cookie = app.cookie();
    const test = await app.request('POST', '/admin/api/providers/legacy/test', undefined, cookie);
    expect(test.statusCode).toBe(400);
    const res = await app.request('POST', '/admin/api/providers', { name: 'x', baseUrl: 'https://user:pass@api.example.com/v1', apiKey: 'k' }, cookie);
    expect(res.statusCode).toBe(400);
  });
});

/* ----------------------------------------------------------------------- models */

describe('models', () => {
  function seedModels(count: number): string[] {
    const ids = Array.from({ length: count }, (_, index) => `m-${index}`);
    for (const id of ids) app.repo.upsertModel({ id });
    return ids;
  }

  it('applies a bulk action atomically with one statement (AD-05)', async () => {
    seedModels(3);
    const cookie = app.cookie();
    const disabled = await app.json<{ updated: number }>(
      'POST',
      '/admin/api/models/bulk',
      { action: 'disable', ids: ['m-0', 'm-1', 'missing'] },
      cookie,
    );
    expect(disabled.updated).toBe(2);
    expect(app.repo.enabledModelIds()).toEqual(['m-2']);

    const deleted = await app.json<{ updated: number }>(
      'POST',
      '/admin/api/models/bulk',
      { action: 'delete', ids: ['m-0', 'm-2'] },
      cookie,
    );
    expect(deleted.updated).toBe(2);
    expect(app.repo.listModels().map((model) => model.id)).toEqual(['m-1']);
  });

  it('rejects more than MAX ids without touching the database', async () => {
    // The shared fixture uses a tiny bodyLimit; the cap test needs a realistic one.
    const large = await buildAdminApp({ bodyLimit: 4 * 1024 * 1024 });
    try {
      for (const id of ['m-0', 'm-1']) large.repo.upsertModel({ id });
      const ids = Array.from({ length: 1_001 }, (_, index) => `m-${index}`);
      const response = await large.request('POST', '/admin/api/models/bulk', { action: 'delete', ids }, large.cookie());
      expect(response.statusCode).toBe(400);
      expect((JSON.parse(response.body) as { error: { message: string } }).error.message).toContain('at most 1000');
      expect(large.repo.listModels()).toHaveLength(2);
    } finally {
      await large.close();
    }
  });
});

/* ------------------------------------------------------------------ sync guards */

describe('model sync (AD-03, FEAT-09)', () => {
  it('refuses a private provider URL from both sync entry points', async () => {
    app.repo.createProvider({ id: 'private', name: 'Private', baseUrl: 'http://10.0.0.5/v1', apiKey: 'k' });
    const cookie = app.cookie();
    const direct = await app.request('POST', '/admin/api/providers/private/sync-models', undefined, cookie);
    expect(direct.statusCode).toBe(400);
    expect((JSON.parse(direct.body) as { error: { code: string } }).error.code).toBe('invalid_request');
    const global = await app.request('POST', '/admin/api/models/sync', { providerId: 'private' }, cookie);
    expect(global.statusCode).toBe(400);
    expect(upstream.calls).toHaveLength(0);
  });

  it('returns a client-safe 502 message instead of upstream internals (FEAT-09)', async () => {
    app.repo.createProvider({ id: 'p1', name: 'Primary', baseUrl: 'https://api.example.com/v1', apiKey: 'k' });
    const cookie = app.cookie();
    upstream.status = 500;
    upstream.payload = 'boom: sqlite detail';
    const response = await app.request('POST', '/admin/api/models/sync', { providerId: 'p1' }, cookie);
    expect(response.statusCode).toBe(502);
    const body = JSON.parse(response.body) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('sync_failed');
    expect(body.error.message).toBe('Upstream request failed while syncing models for provider "Primary"');
    expect(body.error.message).not.toContain('boom');
    expect(body.error.message).not.toContain('api.example.com');
  });

  it('syncs upstream models and stores the sync timestamp', async () => {
    app.repo.createProvider({ id: 'p1', name: 'Primary', baseUrl: 'https://api.example.com/v1', apiKey: 'k' });
    const body = await app.json<{ added: number; updated: number; removed: number; total: number }>(
      'POST',
      '/admin/api/models/sync',
      { providerId: 'p1' },
      app.cookie(),
    );
    expect(body).toEqual({ added: 2, updated: 0, removed: 0, total: 2, providerId: 'p1', syncedAt: expect.any(Number), latencyMs: expect.any(Number) });
    expect(app.repo.listModels().map((model) => model.id).sort()).toEqual(['m1', 'm2']);
  });
});

/* ------------------------------------------------------------------------- SSE */

describe('SSE stream guards (AD-10)', () => {
  it('bounds concurrent streams and releases the slot', () => {
    resetEventStreams();
    for (let index = 0; index < MAX_EVENTS_STREAMS; index += 1) {
      expect(acquireEventStream()).toBe(true);
    }
    expect(acquireEventStream()).toBe(false);
    expect(activeEventStreamCount()).toBe(MAX_EVENTS_STREAMS);
    releaseEventStream();
    expect(acquireEventStream()).toBe(true);
    resetEventStreams();
    expect(activeEventStreamCount()).toBe(0);
  });

  it('survives a throwing socket write before cleanup is assigned (AD-10 TDZ guard)', async () => {
    const handlers = new Map<string, (request: unknown, reply: unknown) => Promise<void>>();
    const scope = {
      get: (path: string, handler: (request: unknown, reply: unknown) => Promise<void>) => handlers.set(path, handler),
    } as unknown as FastifyInstance;
    const noop = (): void => {};
    const ctx = {
      repo: { recentCounts: () => ({ requests: 0, errors: 0 }) },
      events: { onRequestStart: () => noop, onRequestEnd: () => noop, onProvider: () => noop },
    } as unknown as AppContext;
    registerStatsRoutes(scope, ctx);
    const handler = handlers.get('/events');
    expect(handler).toBeDefined();

    let onClose: (() => void) | undefined;
    const raw = {
      writeHead: () => {},
      flushHeaders: () => {},
      write: () => {
        throw new Error('socket gone');
      },
      once: () => {},
      off: () => {},
      end: () => {},
    };
    const request = {
      adminSession: null,
      raw: {
        on: (event: string, listener: () => void) => {
          if (event === 'close') onClose = listener;
        },
      },
    };
    const reply = { hijack: () => {}, raw };

    resetEventStreams();
    // Before the fix this rejected with `TypeError: cleanup is not a function`.
    await expect(handler!(request, reply)).resolves.toBeUndefined();
    expect(activeEventStreamCount()).toBe(1);
    onClose?.();
    expect(activeEventStreamCount()).toBe(0);
  });

  it('drops authorization when the session row disappears or expires', () => {
    const now = Date.now();
    const session: SessionRow = {
      id: 's1',
      createdAt: now,
      expiresAt: now + 60_000,
      lastSeenAt: now,
      clientIp: null,
      userAgent: null,
    };
    const live = { repo: { getSession: (id: string) => (id === 's1' ? session : null) } } as unknown as AppContext;
    expect(eventStreamAuthorized(live, session)).toBe(true);
    expect(eventStreamAuthorized(live, null)).toBe(false);
    expect(eventStreamAuthorized(live, { ...session, expiresAt: now - 1 })).toBe(false);

    const revoked = { repo: { getSession: () => null } } as unknown as AppContext;
    expect(eventStreamAuthorized(revoked, session)).toBe(false);
  });

  it('G4: survives a throwing heartbeat and closes the stream after three failures', async () => {
    const handlers = new Map<string, (request: unknown, reply: unknown) => Promise<void>>();
    const scope = {
      get: (path: string, handler: (request: unknown, reply: unknown) => Promise<void>) => handlers.set(path, handler),
    } as unknown as FastifyInstance;
    const noop = (): void => {};
    const warnings: unknown[] = [];
    let failHeartbeat = false;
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
        recentCounts: () => {
          if (failHeartbeat) throw new Error('database is locked');
          return { requests: 0, errors: 0 };
        },
      },
      events: { onRequestStart: () => noop, onRequestEnd: () => noop, onProvider: () => noop },
      logger: { warn: (...args: unknown[]) => warnings.push(args), error: () => {}, info: () => {}, debug: () => {} },
    } as unknown as AppContext;
    registerStatsRoutes(scope, ctx);
    const handler = handlers.get('/events');
    expect(handler).toBeDefined();

    let onClose: (() => void) | undefined;
    const raw = {
      writeHead: () => {},
      flushHeaders: () => {},
      write: () => true,
      once: () => {},
      off: () => {},
      end: () => {},
    };
    const request = {
      adminSession: session,
      raw: {
        on: (event: string, listener: () => void) => {
          if (event === 'close') onClose = listener;
        },
      },
    };
    const reply = { hijack: () => {}, raw };

    vi.useFakeTimers();
    try {
      resetEventStreams();
      // Before the fix the first heartbeat throw escaped the interval callback and
      // became an uncaught exception; the test would fail before reaching these
      // assertions.
      await handler!(request, reply);
      expect(activeEventStreamCount()).toBe(1);
      // The database starts failing while the stream is live.
      failHeartbeat = true;

      await vi.advanceTimersByTimeAsync(EVENTS_HEARTBEAT_MS);
      await vi.advanceTimersByTimeAsync(EVENTS_HEARTBEAT_MS);
      // Two tolerated failures: the stream is still open and nothing escaped.
      expect(warnings).toHaveLength(2);
      expect(activeEventStreamCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(EVENTS_HEARTBEAT_MS);
      expect(warnings).toHaveLength(3);
      expect(activeEventStreamCount()).toBe(0);

      // The interval is cleared, so no further heartbeat runs and no slot leaks.
      await vi.advanceTimersByTimeAsync(EVENTS_HEARTBEAT_MS * 5);
      expect(warnings).toHaveLength(3);
      expect(activeEventStreamCount()).toBe(0);
      expect(onClose).toBeDefined();
    } finally {
      vi.useRealTimers();
      resetEventStreams();
    }
  });

  it('answers 503 past the cap and frees the slot on disconnect', async () => {
    await app.app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const cookie = app.cookie();
    resetEventStreams();
    for (let index = 0; index < MAX_EVENTS_STREAMS - 1; index += 1) acquireEventStream();

    const first = http.get({ host: '127.0.0.1', port, path: '/admin/api/events', headers: { cookie } });
    const [firstResponse] = (await once(first, 'response')) as [http.IncomingMessage];
    expect(firstResponse.statusCode).toBe(200);
    firstResponse.resume();
    expect(activeEventStreamCount()).toBe(MAX_EVENTS_STREAMS);

    const second = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = http.get({ host: '127.0.0.1', port, path: '/admin/api/events', headers: { cookie } }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      });
      request.on('error', reject);
    });
    expect(second.status).toBe(503);
    expect((JSON.parse(second.body) as { error: { code: string } }).error.code).toBe('too_many_streams');

    first.destroy();
    const deadline = Date.now() + 2_000;
    while (activeEventStreamCount() > MAX_EVENTS_STREAMS - 1 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(activeEventStreamCount()).toBe(MAX_EVENTS_STREAMS - 1);
    resetEventStreams();
  });
});

/* ------------------------------------------------------------- server shell gate */

describe('server dashboard shell gate', () => {
  let dataDir: string;
  let ctx: AppContext;
  let server: FastifyInstance;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'okr-shell-'));
    const webDist = join(dataDir, 'web');
    mkdirSync(join(webDist, 'assets'), { recursive: true });
    writeFileSync(join(webDist, 'index.html'), '<!doctype html><html><body id="shell">shell</body></html>');
    writeFileSync(join(webDist, 'assets', 'app.js'), 'console.log("app")');
    const config = { ...testConfig(dataDir), webDistDir: webDist };
    const handle = openDatabase(config);
    ctx = {
      config,
      db: handle,
      repo: new Repo(handle.db),
      events: new EventBus(),
      logger: null as never,
      startedAt: Date.now(),
    };
    server = await buildServer(ctx);
  });

  afterEach(async () => {
    await server.close();
    ctx.db.db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('never serves the shell without a session', async () => {
    const direct = await server.inject({ method: 'GET', url: '/index.html' });
    expect(direct.statusCode).toBe(302);
    expect(direct.headers.location).toBe('/login');

    const dashboard = await server.inject({ method: 'GET', url: '/dashboard' });
    expect(dashboard.statusCode).toBe(302);
    expect(dashboard.headers.location).toBe('/login');

    const root = await server.inject({ method: 'GET', url: '/' });
    expect(root.statusCode).toBe(302);
    expect(root.headers.location).toBe('/dashboard');

    // The login shell and its assets stay reachable without a session.
    const login = await server.inject({ method: 'GET', url: '/login' });
    expect(login.statusCode).toBe(200);
    expect(login.body).toContain('id="shell"');
    expect(login.headers['content-type']).toContain('text/html');
    const asset = await server.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
  });

  it('serves the shell for a valid session', async () => {
    const session = ctx.repo.createSession({ id: randomUUID(), ttlMs: 60_000, clientIp: null, userAgent: null });
    const cookie = `${SESSION_COOKIE}=${buildSessionCookie(ctx.db.secret, session.id, session.expiresAt)}`;
    const index = await server.inject({ method: 'GET', url: '/index.html', headers: { cookie } });
    expect(index.statusCode).toBe(200);
    expect(index.body).toContain('id="shell"');
    const dashboard = await server.inject({ method: 'GET', url: '/dashboard/overview', headers: { cookie } });
    expect(dashboard.statusCode).toBe(200);
    expect(dashboard.body).toContain('id="shell"');
  });
});
