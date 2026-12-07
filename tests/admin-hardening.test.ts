/**
 * Route/unit coverage for the Stream B2 hardening items:
 * B-05 sync prune guard, B-06 multi-provider sync, B-08 probe dispose, B-09
 * timestamp finiteness, B-10 dangling sync provider, B-11 apiKey validation,
 * B-12 SSRF ranges, B-13 shared probe SSRF guard, B-14 login global cap,
 * B-15 CSRF guard, B-16 limit validation, B-17 activeRequests consistency,
 * B-18 search bound and B-20 `/admin/api/diagnostics`.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, chmodSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type FastifyReply, type LightMyRequestResponse } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const upstream = vi.hoisted(() => ({
  status: 200,
  payload: { object: 'list', data: [{ id: 'm1' }, { id: 'm2' }] } as unknown,
  textThrows: false,
  calls: [] as Array<{ baseUrl: string; apiKey: string; path: string }>,
  disposed: 0,
  byBaseUrl: null as null | ((baseUrl: string) => { status: number; payload: unknown }),
}));

vi.mock('../src/util/upstream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/util/upstream.js')>();
  return {
    ...actual,
    upstreamFetch: async (request: { baseUrl: string; apiKey: string; path: string }) => {
      upstream.calls.push({ baseUrl: request.baseUrl, apiKey: request.apiKey, path: request.path });
      const override = upstream.byBaseUrl?.(request.baseUrl);
      const status = override ? override.status : upstream.status;
      const payload = override ? override.payload : upstream.payload;
      const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      return {
        status,
        ok: status >= 200 && status < 300,
        headers: new Headers({ 'content-type': 'application/json' }),
        response: {
          headers: new Headers({ 'content-type': 'application/json' }),
          text: async () => {
            if (upstream.textThrows) throw new Error('socket closed while reading');
            return body;
          },
          json: async () => JSON.parse(body),
          // A4: the admin probe now reads through the bounded path (`readJsonBody`
          // streams `response.body`), so the fixture must model a real `Response`.
          body: new ReadableStream({
            start(controller) {
              if (upstream.textThrows) {
                controller.error(new Error('socket closed while reading'));
                return;
              }
              controller.enqueue(new TextEncoder().encode(body));
              controller.close();
            },
          }),
        },
        dispose: () => {
          upstream.disposed += 1;
        },
        abort: () => {},
        abortReason: null,
      };
    },
  };
});

import {
  LOGIN_GLOBAL_MAX_ATTEMPTS,
  LOGIN_MAX_ATTEMPTS,
  checkLoginRateLimit,
  recordLoginFailure,
  resetLoginAttempts,
} from '../src/admin/auth.js';
import { createAdminErrorHandler, registerAdminRoutes } from '../src/admin/index.js';
import { SESSION_COOKIE, buildSessionCookie } from '../src/admin/session.js';
import { clearStatsCache } from '../src/admin/stats.js';
import { probeProvider, probeAndRecord } from '../src/admin/sync.js';
import {
  HttpError,
  MAX_API_KEY_LENGTH,
  assertApiKey,
  assertPublicProviderUrl,
  asTimestamp,
} from '../src/admin/util.js';
import type { AppConfig } from '../src/config.js';
import { decActiveRequests, incActiveRequests, type AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import { SCHEMA_VERSION } from '../src/db/schema.js';
import type { ProviderRow, RequestLogRow } from '../src/types.js';
import { provider, testConfig } from './helpers.js';

interface TestApp {
  app: FastifyInstance;
  ctx: AppContext;
  repo: Repo;
  handle: DbHandle;
  dataDir: string;
  cookie(): string;
  login(password?: string): Promise<string>;
  request(
    method: string,
    url: string,
    payload?: unknown,
    cookie?: string,
    headers?: Record<string, string>,
  ): Promise<LightMyRequestResponse>;
  json<T>(
    method: string,
    url: string,
    payload?: unknown,
    cookie?: string,
    headers?: Record<string, string>,
  ): Promise<T>;
  close(): Promise<void>;
}

async function buildAdminApp(configOverrides: Partial<AppConfig> = {}): Promise<TestApp> {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-hardening-'));
  const config: AppConfig = { ...testConfig(dataDir), bodyLimit: 64 * 1024, ...configOverrides };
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
    headers?: Record<string, string>,
  ): Promise<LightMyRequestResponse> =>
    app.inject({
      method: method as 'GET',
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      ...(cookie === undefined && headers === undefined
        ? {}
        : { headers: { ...(cookie === undefined ? {} : { cookie }), ...(headers ?? {}) } }),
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
    async json<T>(
      method: string,
      url: string,
      payload?: unknown,
      cookie?: string,
      headers?: Record<string, string>,
    ): Promise<T> {
      const response = await request(method, url, payload, cookie, headers);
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
  clearStatsCache();
  upstream.status = 200;
  upstream.payload = { object: 'list', data: [{ id: 'm1' }, { id: 'm2' }] };
  upstream.textThrows = false;
  upstream.calls = [];
  upstream.disposed = 0;
  upstream.byBaseUrl = null;
  app = await buildAdminApp();
});

afterEach(async () => {
  await app.close();
});

function seedProvider(id = 'p1', baseUrl = 'https://api.example.com/v1'): ProviderRow {
  return app.repo.createProvider({ id, name: id.toUpperCase(), baseUrl, apiKey: 'stored-secret-key' });
}

/* ------------------------------------------------------------------- B-05 */

describe('B-05 sync prune guard', () => {
  it('keeps the synced catalog when the upstream body is unrecognized', async () => {
    seedProvider();
    app.repo.upsertModel({ id: 'sync-1', providerId: 'p1', source: 'sync' });
    app.repo.upsertModel({ id: 'manual-1' });
    app.repo.setSetting('models_synced_at', '1111');
    app.repo.setSetting('models_sync_provider_id', 'p1');

    for (const payload of [{}, '<html>not json</html>', { data: null }]) {
      upstream.payload = payload;
      const body = await app.json<{ added: number; removed: number; warning?: string }>(
        'POST',
        '/admin/api/models/sync',
        { providerId: 'p1' },
        app.cookie(),
      );
      expect(body.added).toBe(0);
      expect(body.removed).toBe(0);
      expect(body.warning).toContain('no recognizable model list');
    }
    expect(app.repo.listModels().map((model) => model.id).sort()).toEqual(['manual-1', 'sync-1']);
    expect(app.repo.getSetting('models_synced_at')).toBe('1111');
  });

  it('prunes the catalog for an explicit empty model array', async () => {
    seedProvider();
    app.repo.upsertModel({ id: 'sync-1', providerId: 'p1', source: 'sync' });
    app.repo.upsertModel({ id: 'manual-1' });

    upstream.payload = { data: [] };
    const body = await app.json<{ removed: number; warning?: string }>(
      'POST',
      '/admin/api/models/sync',
      { providerId: 'p1' },
      app.cookie(),
    );
    expect(body.warning).toBeUndefined();
    expect(body.removed).toBe(1);
    expect(app.repo.listModels().map((model) => model.id)).toEqual(['manual-1']);
    expect(app.repo.getSetting('models_synced_at')).not.toBeNull();
  });
});

/* ------------------------------------------------------------------- B-06 */

describe('B-06 multi-provider sync', () => {
  it('syncs every enabled provider and reports per-provider results', async () => {
    seedProvider('p1', 'https://p1.example.com/v1');
    seedProvider('p2', 'https://p2.example.com/v1');
    upstream.byBaseUrl = (baseUrl) =>
      baseUrl.includes('p1')
        ? { status: 200, payload: { data: [{ id: 'm-p1' }] } }
        : { status: 200, payload: { data: [{ id: 'm-p2' }] } };

    const body = await app.json<{
      providers: Array<{ providerId: string; ok: boolean; added: number }>;
      added: number;
    }>('POST', '/admin/api/models/sync', undefined, app.cookie());

    expect(body.providers).toHaveLength(2);
    expect(body.providers.map((entry) => entry.providerId).sort()).toEqual(['p1', 'p2']);
    expect(body.providers.every((entry) => entry.ok)).toBe(true);
    expect(body.added).toBe(2);
    expect(app.repo.listModels().map((model) => model.id).sort()).toEqual(['m-p1', 'm-p2']);
    // A multi-provider sync cannot attribute the catalog to one provider.
    const models = await app.json<{ syncProviderId: string | null }>('GET', '/admin/api/models', undefined, app.cookie());
    expect(models.syncProviderId).toBeNull();
  });

  it('keeps the other providers when one sync fails', async () => {
    seedProvider('p1', 'https://p1.example.com/v1');
    seedProvider('p2', 'https://p2.example.com/v1');
    upstream.byBaseUrl = (baseUrl) =>
      baseUrl.includes('p1')
        ? { status: 200, payload: { data: [{ id: 'm-p1' }] } }
        : { status: 500, payload: 'boom: internals' };

    const body = await app.json<{
      providers: Array<{ providerId: string; ok: boolean; error: string | null }>;
    }>('POST', '/admin/api/models/sync', undefined, app.cookie());
    const p1 = body.providers.find((entry) => entry.providerId === 'p1');
    const p2 = body.providers.find((entry) => entry.providerId === 'p2');
    expect(p1?.ok).toBe(true);
    expect(p2?.ok).toBe(false);
    expect(p2?.error).not.toContain('boom');
    expect(app.repo.listModels().map((model) => model.id)).toEqual(['m-p1']);
  });
});

/* ------------------------------------------------------------------- B-08 */

describe('B-08 probe dispose', () => {
  it('disposes the upstream response when the body read throws', async () => {
    upstream.status = 200;
    upstream.textThrows = true;
    const probe = await probeProvider({ baseUrl: 'https://api.example.com/v1', apiKey: 'k' });
    expect(probe.ok).toBe(false);
    expect(upstream.disposed).toBe(1);
  });
});

/* ------------------------------------------------------------------- B-09 */

describe('B-09 timestamp finiteness', () => {
  it('rejects overflowing digit strings and numeric values', () => {
    expect(asTimestamp('1'.repeat(400))).toBeNull();
    expect(asTimestamp('99999999999999999999')).toBeNull();
    expect(asTimestamp(Number.MAX_VALUE)).toBeNull();
    expect(asTimestamp(-5)).toBeNull();
  });

  it('still parses a valid epoch ms and ISO date', () => {
    expect(asTimestamp(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(asTimestamp('1700000000000')).toBe(1_700_000_000_000);
    expect(asTimestamp('2026-01-02T03:04:05Z')).toBe(Date.parse('2026-01-02T03:04:05Z'));
  });

  it('returns 400 from /logs for an out-of-range ?since=', async () => {
    const cookie = app.cookie();
    for (const value of ['99999999999999999999', '1'.repeat(400)]) {
      const response = await app.request('GET', `/admin/api/logs?since=${value}`, undefined, cookie);
      expect(response.statusCode, value).toBe(400);
      expect((JSON.parse(response.body) as { error: { code: string } }).error.code).toBe('invalid_request');
    }
    const ok = await app.request('GET', '/admin/api/logs?since=1700000000000', undefined, cookie);
    expect(ok.statusCode).toBe(200);
  });
});

/* ------------------------------------------------------------------- B-10 */

describe('B-10 dangling sync provider id', () => {
  it('clears models_sync_provider_id when its provider is deleted', async () => {
    seedProvider();
    app.repo.upsertModel({ id: 'sync-1', providerId: 'p1', source: 'sync' });
    app.repo.setSetting('models_synced_at', '2222');
    app.repo.setSetting('models_sync_provider_id', 'p1');

    const deleted = await app.request('DELETE', '/admin/api/providers/p1', undefined, app.cookie());
    expect(deleted.statusCode).toBe(200);
    const models = await app.json<{ syncProviderId: string | null }>('GET', '/admin/api/models', undefined, app.cookie());
    expect(models.syncProviderId).toBeNull();
    // Deleting an unrelated provider must not clear the current sync provider id.
    seedProvider('p2');
    seedProvider('p3');
    app.repo.setSetting('models_sync_provider_id', 'p2');
    const unrelated = await app.request('DELETE', '/admin/api/providers/p3', undefined, app.cookie());
    expect(unrelated.statusCode).toBe(200);
    const after = await app.json<{ syncProviderId: string | null }>('GET', '/admin/api/models', undefined, app.cookie());
    expect(after.syncProviderId).toBe('p2');
  });
});

/* ------------------------------------------------------------------- B-11 */

describe('B-11 apiKey validation', () => {
  it('rejects control, non-ASCII, empty and over-long keys without echoing them', async () => {
    const cookie = app.cookie();
    const payloads: Array<{ apiKey: string; label: string }> = [
      { apiKey: 'SECRET-CONTROL\u0001', label: 'control' },
      { apiKey: 'SECRET-LATIN-\u00e9', label: 'latin-1' },
      { apiKey: 'SECRET\nNEWLINE', label: 'newline' },
      { apiKey: '', label: 'empty' },
    ];
    for (const { apiKey, label } of payloads) {
      const response = await app.request(
        'POST',
        '/admin/api/providers',
        { name: 'p', baseUrl: 'https://api.example.com/v1', apiKey },
        cookie,
      );
      expect(response.statusCode, label).toBe(400);
      expect(response.body).not.toContain('SECRET');
    }
    expect(app.repo.listProviders()).toHaveLength(0);

    // Over-long keys are rejected by the route (harness body limit is 64 KiB).
    const longResponse = await app.request(
      'POST',
      '/admin/api/providers',
      { name: 'p', baseUrl: 'https://api.example.com/v1', apiKey: 'k'.repeat(MAX_API_KEY_LENGTH + 1) },
      cookie,
    );
    expect(longResponse.statusCode).toBe(400);
    expect(longResponse.body).not.toContain('kkkk');
    expect(() => assertApiKey('k'.repeat(MAX_API_KEY_LENGTH + 1))).toThrow(HttpError);
    expect(MAX_API_KEY_LENGTH).toBe(4096);
  });

  it('accepts a normal key on create and patch', async () => {
    const cookie = app.cookie();
    const created = await app.request(
      'POST',
      '/admin/api/providers',
      { id: 'p', name: 'p', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-normal-key-123' },
      cookie,
    );
    expect(created.statusCode).toBe(200);
    expect(app.repo.getProvider('p')?.apiKey).toBe('sk-normal-key-123');

    const patched = await app.request('PATCH', '/admin/api/providers/p', { apiKey: 'sk-rotated-key-456' }, cookie);
    expect(patched.statusCode).toBe(200);
    expect(app.repo.getProvider('p')?.apiKey).toBe('sk-rotated-key-456');

    const rejected = await app.request('PATCH', '/admin/api/providers/p', { apiKey: 'bad\u00e9key' }, cookie);
    expect(rejected.statusCode).toBe(400);
    expect(app.repo.getProvider('p')?.apiKey).toBe('sk-rotated-key-456');
  });
});

/* ------------------------------------------------------------------- B-12 */

describe('B-12 SSRF ranges', () => {
  const blockedUrls = [
    'http://100.64.0.1/v1', // CGNAT / Tailscale
    'http://100.127.255.254/v1',
    'http://192.0.0.5/v1', // IETF protocol assignments
    'http://198.18.0.1/v1', // benchmarking
    'http://198.19.255.255/v1',
    'http://[::]/v1', // unspecified
    'http://[64:ff9b::1]/v1', // NAT64
    'http://[2002::1]/v1', // 6to4
    // Previously blocked ranges must stay blocked.
    'http://127.0.0.1/v1',
    'http://10.0.0.5/v1',
    'http://172.16.0.5/v1',
    'http://192.168.1.5/v1',
    'http://169.254.1.5/v1',
    'http://0.0.0.0/v1',
    'http://[::1]/v1',
    'http://[fc00::1]/v1',
    'http://[fe80::1]/v1',
  ];

  it('blocks the new CGNAT, IETF, benchmarking and IPv6 ranges', () => {
    for (const url of blockedUrls) {
      expect(() => assertPublicProviderUrl(url, false), url).toThrow(HttpError);
      try {
        assertPublicProviderUrl(url, false);
      } catch (error) {
        expect((error as HttpError).code).toBe('invalid_request');
      }
    }
  });

  it('keeps public addresses allowed and the escape hatch working', () => {
    for (const url of ['https://8.8.8.8/v1', 'https://1.1.1.1/v1', 'https://[2606:4700:4700::1111]/v1', 'https://api.example.com/v1']) {
      expect(() => assertPublicProviderUrl(url, false), url).not.toThrow();
    }
    expect(() => assertPublicProviderUrl('http://127.0.0.1/v1', true)).not.toThrow();
  });
});

/* ------------------------------------------------------------------- B-13 */

describe('B-13 shared probe SSRF guard', () => {
  it('refuses to probe a private stored provider and records no failure', async () => {
    const recorded: string[] = [];
    const ctx = {
      config: { providerAllowPrivateHosts: false },
      repo: {
        recordProviderFailure: (...args: unknown[]) => {
          recorded.push(String(args[0]));
        },
        recordProviderSuccess: () => {},
      },
      events: { emitProvider: () => {} },
      logger: { warn: () => {} },
    } as unknown as AppContext;
    const row = provider('legacy', { baseUrl: 'http://127.0.0.1:9/v1' });

    await expect(probeAndRecord(ctx, row, { cooldownMs: 0, log: () => {} })).rejects.toThrow(HttpError);
    expect(upstream.calls).toHaveLength(0);
    expect(recorded).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------- B-14 */

describe('B-14 login global cap', () => {
  it('keeps the raised global cap well above the per-IP cap', () => {
    expect(LOGIN_MAX_ATTEMPTS).toBe(10);
    expect(LOGIN_GLOBAL_MAX_ATTEMPTS).toBe(500);
  });

  it('lets the operator log in after 50 failures from distinct IPs', async () => {
    for (let index = 0; index < 50; index += 1) recordLoginFailure(`198.51.100.${index}`);
    // The per-IP counter for the dashboard IP is untouched and the global cap holds.
    expect(checkLoginRateLimit('203.0.113.9')).toBeNull();
    const response = await app.request('POST', '/admin/api/login', { password: '123456' });
    expect(response.statusCode).toBe(200);
  });

  it('still blocks a single IP after 10 failures', async () => {
    for (let index = 0; index < LOGIN_MAX_ATTEMPTS; index += 1) {
      const failed = await app.request('POST', '/admin/api/login', { password: 'wrong' });
      expect(failed.statusCode).toBe(401);
    }
    expect(checkLoginRateLimit('127.0.0.1')?.scope).toBe('ip');
    const response = await app.request('POST', '/admin/api/login', { password: '123456' });
    expect(response.statusCode).toBe(429);
  });
});

/* ------------------------------------------------------------------- B-15 */

describe('B-15 CSRF guard', () => {
  it('rejects a cross-origin Origin on a session-authenticated mutation', async () => {
    const cookie = app.cookie();
    const response = await app.request('PATCH', '/admin/api/settings', { max_retries: '7' }, cookie, {
      origin: 'https://evil.example.com',
    });
    expect(response.statusCode).toBe(403);
    expect((JSON.parse(response.body) as { error: { code: string } }).error.code).toBe('cross_site_request');
    // No state change.
    expect(app.repo.getSetting('max_retries')).toBe('3');
  });

  it('rejects Sec-Fetch-Site: cross-site', async () => {
    const cookie = app.cookie();
    const response = await app.request('PATCH', '/admin/api/settings', { max_retries: '7' }, cookie, {
      'sec-fetch-site': 'cross-site',
    });
    expect(response.statusCode).toBe(403);
    expect(app.repo.getSetting('max_retries')).toBe('3');
  });

  it('allows same-origin, absent Origin and same-origin Sec-Fetch-Site', async () => {
    const cookie = app.cookie();
    const sameOrigin = await app.request('PATCH', '/admin/api/settings', { max_retries: '4' }, cookie, {
      host: 'router.test',
      origin: 'http://router.test',
    });
    expect(sameOrigin.statusCode).toBe(200);

    const absent = await app.request('PATCH', '/admin/api/settings', { max_retries: '5' }, cookie);
    expect(absent.statusCode).toBe(200);

    const sameSite = await app.request('PATCH', '/admin/api/settings', { max_retries: '6' }, cookie, {
      'sec-fetch-site': 'same-origin',
    });
    expect(sameSite.statusCode).toBe(200);
    expect(app.repo.getSetting('max_retries')).toBe('6');
  });

  it('keeps POST /admin/api/login reachable cross-site', async () => {
    const response = await app.request('POST', '/admin/api/login', { password: '123456' }, undefined, {
      origin: 'https://some-login-page.example',
      'sec-fetch-site': 'cross-site',
    });
    expect(response.statusCode).toBe(200);
  });

  it('trusts PUBLIC_URL over the Host header when configured', async () => {
    const behindProxy = await buildAdminApp({ publicUrl: 'https://router.example.com' });
    try {
      const cookie = behindProxy.cookie();
      const response = await behindProxy.request('PATCH', '/admin/api/settings', { max_retries: '8' }, cookie, {
        host: '10.0.0.5:20125',
        origin: 'https://router.example.com',
      });
      expect(response.statusCode).toBe(200);
      expect(behindProxy.repo.getSetting('max_retries')).toBe('8');
    } finally {
      await behindProxy.close();
    }
  });
});

/* ------------------------------------------------------------------- B-16 */

describe('B-16 limit validation', () => {
  it('rejects junk limits on /audit and /activity', async () => {
    const cookie = app.cookie();
    for (const path of ['/admin/api/audit', '/admin/api/activity']) {
      for (const limit of ['abc', '-1', '0', '1000']) {
        const response = await app.request('GET', `${path}?limit=${limit}`, undefined, cookie);
        expect(response.statusCode, `${path}?limit=${limit}`).toBe(400);
      }
      const ok = await app.request('GET', `${path}?limit=20`, undefined, cookie);
      expect(ok.statusCode).toBe(200);
      const absent = await app.request('GET', path, undefined, cookie);
      expect(absent.statusCode).toBe(200);
    }
  });
});

/* ------------------------------------------------------------------- B-17 */

describe('B-17 activeRequests consistency', () => {
  it('reports cache-independent activeRequests in the body and health', async () => {
    const cookie = app.cookie();
    // Prime the 2 s aggregate cache.
    const first = await app.json<{ activeRequests: number; health: { activeRequests: number } }>(
      'GET',
      '/admin/api/stats',
      undefined,
      cookie,
    );
    const base = first.activeRequests;
    expect(first.health.activeRequests).toBe(base);

    incActiveRequests();
    try {
      // A cache hit must still report the live counter in both fields.
      const cached = await app.json<{ activeRequests: number; health: { activeRequests: number } }>(
        'GET',
        '/admin/api/stats?window=1h',
        undefined,
        cookie,
      );
      expect(cached.activeRequests).toBe(base + 1);
      expect(cached.health.activeRequests).toBe(base + 1);
    } finally {
      decActiveRequests();
      clearStatsCache();
    }
  });
});

/* ------------------------------------------------------------------- B-18 */

function logRow(overrides: Partial<RequestLogRow> & { id: string }): RequestLogRow {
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

describe('B-18 log search/model filters', () => {
  it('matches `model` case-insensitively on a substring with a consistent total', async () => {
    const now = Date.now();
    app.repo.insertLog(logRow({ id: 'm1', ts: now - 3_000, model: 'opencode/flint-40b-free' }));
    app.repo.insertLog(logRow({ id: 'm2', ts: now - 2_000, model: 'OPENCODE/Flint-Large' }));
    app.repo.insertLog(logRow({ id: 'm3', ts: now - 1_000, model: 'other/model' }));

    const cookie = app.cookie();
    const lower = await app.json<{ logs: Array<{ id: string }>; total: number }>(
      'GET',
      '/admin/api/logs?model=flint',
      undefined,
      cookie,
    );
    expect(lower.total).toBe(2);
    expect(lower.logs.map((row) => row.id).sort()).toEqual(['m1', 'm2']);

    const paged = await app.json<{ logs: Array<{ id: string }>; total: number }>(
      'GET',
      '/admin/api/logs?model=flint&limit=1',
      undefined,
      cookie,
    );
    expect(paged.total).toBe(2);
    expect(paged.logs).toHaveLength(1);
  });

  it('treats % and _ in the model filter as literals', async () => {
    app.repo.insertLog(logRow({ id: 'pct', model: 'vendor/a%b' }));
    app.repo.insertLog(logRow({ id: 'plain', model: 'vendor/axb' }));
    const body = await app.json<{ logs: Array<{ id: string }>; total: number }>(
      'GET',
      '/admin/api/logs?model=a%25b',
      undefined,
      app.cookie(),
    );
    expect(body.total).toBe(1);
    expect(body.logs[0]?.id).toBe('pct');
  });

  it('rejects an over-long search term', async () => {
    const cookie = app.cookie();
    const response = await app.request('GET', `/admin/api/logs?search=${'a'.repeat(201)}`, undefined, cookie);
    expect(response.statusCode).toBe(400);
    expect((JSON.parse(response.body) as { error: { message: string } }).error.message).toContain('at most 200');
    const ok = await app.request('GET', `/admin/api/logs?search=${'a'.repeat(200)}`, undefined, cookie);
    expect(ok.statusCode).toBe(200);
  });
});

/* ------------------------------------------------- upstream_response_max_bytes */

describe('upstream_response_max_bytes validation', () => {
  it('accepts exactly 0 (unlimited) or 1024..1073741824', async () => {
    const cookie = app.cookie();
    for (const value of ['1024', '1073741824', '0']) {
      const response = await app.request('PATCH', '/admin/api/settings', { upstream_response_max_bytes: value }, cookie);
      expect(response.statusCode, value).toBe(200);
      expect(app.repo.getSetting('upstream_response_max_bytes')).toBe(value);
    }
    for (const value of ['1', '1023', '1073741825', '-1', 'abc']) {
      const response = await app.request('PATCH', '/admin/api/settings', { upstream_response_max_bytes: value }, cookie);
      expect(response.statusCode, value).toBe(400);
      const body = JSON.parse(response.body) as { error: { code: string } };
      expect(body.error.code, value).toBe('invalid_request');
    }
    // The last successful write is untouched by the rejected patches.
    expect(app.repo.getSetting('upstream_response_max_bytes')).toBe('0');
  });
});

/* ------------------------------------------------------------------- A1 */

describe('A1 admin error handler', () => {
  interface Sent {
    status: number;
    payload: unknown;
  }

  function harness(): {
    handler: ReturnType<typeof createAdminErrorHandler>;
    errors: unknown[];
    sent: Sent[];
    reply: FastifyReply;
  } {
    const errors: unknown[] = [];
    const sent: Sent[] = [];
    const ctx = {
      logger: { error: (...args: unknown[]) => errors.push(args) },
    } as unknown as AppContext;
    const reply = {
      status: (status: number) => ({
        send: (payload: unknown) => {
          sent.push({ status, payload });
        },
      }),
    } as unknown as FastifyReply;
    return { handler: createAdminErrorHandler(ctx), errors, sent, reply };
  }

  it('maps a Fastify validation error to the generic 400 without schema text', () => {
    const { handler, sent, reply } = harness();
    const request = { url: '/admin/api/logs?limit=abc' };

    const error = {
      statusCode: 400,
      code: 'FST_ERR_VALIDATION',
      validation: [{ instancePath: '/limit', message: 'must match pattern "^[0-9]+$"' }],
      message: 'params/id must be string; schema: {"type":"string","minLength":1}',
    };
    handler(error, request, reply);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.status).toBe(400);
    expect(sent[0]!.payload).toEqual({ error: { message: 'Invalid request', code: 'invalid_request' } });
    // The failing schema text must never reach the client.
    expect(JSON.stringify(sent[0]!.payload)).not.toContain('schema');
    expect(JSON.stringify(sent[0]!.payload)).not.toContain('minLength');

    // A bare `validation` array (no Fastify code) is detected the same way.
    sent.length = 0;
    handler({ statusCode: 400, validation: [], message: 'body must have required property X' }, request, reply);
    expect(sent[0]!.payload).toEqual({ error: { message: 'Invalid request', code: 'invalid_request' } });
  });

  it('still masks an unexpected 5xx as internal_error and keeps HttpError messages', () => {
    const { handler, errors, sent, reply } = harness();
    const request = { url: '/admin/api/stats' };

    handler(new Error('sqlite: disk I/O error at /data/test.db'), request, reply);
    expect(sent[0]!.status).toBe(500);
    expect(sent[0]!.payload).toEqual({ error: { message: 'Internal server error', code: 'internal_error' } });
    expect(JSON.stringify(sent[0]!.payload)).not.toContain('sqlite');
    expect(errors).toHaveLength(1);

    // HttpError messages are authored for clients and are returned as is.
    sent.length = 0;
    handler(new HttpError(400, 'invalid_request', 'limit must be between 1 and 500'), request, reply);
    expect(sent[0]!.status).toBe(400);
    expect(sent[0]!.payload).toEqual({
      error: { message: 'limit must be between 1 and 500', code: 'invalid_request' },
    });
  });
});

/* ------------------------------------------------------------------- A5 */

describe.skipIf(process.platform === 'win32')('A5 rotated signing secret permissions', () => {
  it('re-applies 0o600 to a pre-existing .secret created with 0o644', async () => {
    expect((process.env.ROUTER_SECRET ?? '').trim()).toBe('');
    const dataDir = mkdtempSync(join(tmpdir(), 'okr-rotate-'));
    const config: AppConfig = { ...testConfig(dataDir), bodyLimit: 64 * 1024 };
    const handle = openDatabase(config);
    try {
      // The file already exists (and stays open in the handle), so the `mode` only
      // applies at creation and the looser bits survive the rotation unless the
      // route re-applies them.
      const secretPath = join(dataDir, '.secret');
      expect(statSync(secretPath).mode & 0o777).toBe(0o600);
      writeFileSync(secretPath, 'pre-existing-secret');
      chmodSync(secretPath, 0o644);
      expect(statSync(secretPath).mode & 0o777).toBe(0o644);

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

      const session = repo.createSession({
        id: randomUUID(),
        ttlMs: config.sessionTtlMs,
        clientIp: '127.0.0.1',
        userAgent: 'vitest',
      });
      const cookie = `${SESSION_COOKIE}=${buildSessionCookie(handle.secret, session.id, session.expiresAt)}`;
      const response = await app.inject({
        method: 'POST',
        url: '/admin/api/settings/rotate-secret',
        headers: { cookie },
      });
      expect(response.statusCode).toBe(200);
      expect(statSync(secretPath).mode & 0o777).toBe(0o600);
      await app.close();
    } finally {
      handle.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------------- B-20 */

describe('B-20 GET /admin/api/diagnostics', () => {
  it('requires a dashboard session', async () => {
    const response = await app.request('GET', '/admin/api/diagnostics');
    expect(response.statusCode).toBe(401);
    expect((JSON.parse(response.body) as { error: { code: string } }).error.code).toBe('unauthorized');
  });

  it('returns the documented shape with the expected warnings on a fresh database', async () => {
    const body = await app.json<{
      scheduler: Record<string, unknown>;
      storage: Record<string, unknown>;
      checks: Array<{ id: string; status: string; detail: string }>;
    }>('GET', '/admin/api/diagnostics', undefined, app.cookie());

    expect(Object.keys(body).sort()).toEqual(['checks', 'scheduler', 'storage']);
    expect(body.scheduler).toEqual({
      running: false,
      lastSyncAt: null,
      lastSyncError: null,
      nextSyncInMs: null,
      lastRecoveryAt: null,
    });
    expect(body.storage).toMatchObject({
      dbPath: expect.any(String),
      walSizeBytes: expect.any(Number),
      dbSizeBytes: expect.any(Number),
      busyTimeoutMs: expect.any(Number),
      logRows: 0,
      attemptRows: 0,
      sessionRows: expect.any(Number),
      oldestLogTs: null,
    });
    expect(body.storage.dbSizeBytes as number).toBeGreaterThan(0);

    expect(body.checks.map((check) => check.id)).toEqual([
      'password.default',
      'providers.enabled',
      'keys.active',
      'models.enabled',
      'version.schema',
      'clock.skew',
      'providers.cooldown',
    ]);
    const statuses = Object.fromEntries(body.checks.map((check) => [check.id, check.status]));
    expect(statuses).toEqual({
      'password.default': 'warn',
      'providers.enabled': 'warn',
      'keys.active': 'warn',
      'models.enabled': 'warn',
      'version.schema': 'ok',
      'clock.skew': 'ok',
      'providers.cooldown': 'ok',
    });
    expect(body.checks.every((check) => check.detail.length > 0)).toBe(true);

    // No secret material is part of the report.
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('dashboard_password_hash');
    expect(serialized).not.toContain(app.ctx.db.secret);
  });

  it('warns when the data file is missing a required table', async () => {
    app.ctx.db.db.exec('DROP TABLE models');
    const body = await app.json<{ checks: Array<{ id: string; status: string; detail: string }> }>(
      'GET',
      '/admin/api/diagnostics',
      undefined,
      app.cookie(),
    );
    const schemaCheck = body.checks.find((check) => check.id === 'version.schema');
    expect(schemaCheck?.status).toBe('warn');
    expect(schemaCheck?.detail).toContain('models');
  });

  it('warns when the data file declares a different schema generation', async () => {
    app.ctx.db.db.exec('PRAGMA user_version = 99');
    try {
      const body = await app.json<{ checks: Array<{ id: string; status: string; detail: string }> }>(
        'GET',
        '/admin/api/diagnostics',
        undefined,
        app.cookie(),
      );
      const schemaCheck = body.checks.find((check) => check.id === 'version.schema');
      expect(schemaCheck?.status).toBe('warn');
      expect(schemaCheck?.detail).toContain('99');
    } finally {
      app.ctx.db.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
  });
});