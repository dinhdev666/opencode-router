/**
 * Coverage for the settings backup/restore API (`/admin/api/settings/export|import`):
 * password confirmation, snapshot contents, strict validation and the restore semantics
 * (logs/audit rows survive, other sessions are revoked).
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { registerAdminRoutes } from '../src/admin/index.js';
import { SESSION_COOKIE, buildSessionCookie } from '../src/admin/session.js';
import { TRANSFER_MAX_ATTEMPTS, resetTransferAttempts } from '../src/admin/transfer.js';
import type { AppConfig } from '../src/config.js';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import type { RequestLogRow } from '../src/types.js';
import { testConfig } from './helpers.js';

const PASSWORD = '123456';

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
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-transfer-'));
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

afterEach(async () => {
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

async function exportSnapshot(app: TestApp, cookie: string): Promise<{ response: LightMyRequestResponse; snapshot: Snapshot }> {
  const response = await app.request('POST', '/admin/api/settings/export', { password: PASSWORD }, cookie);
  return { response, snapshot: JSON.parse(response.body) as Snapshot };
}

describe('POST /admin/api/settings/export', () => {
  it('requires a dashboard session', async () => {
    const app = await buildApp();
    const response = await app.request('POST', '/admin/api/settings/export', { password: PASSWORD });
    expect(response.statusCode).toBe(401);
  });

  it('requires the dashboard password again', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const response = await app.request('POST', '/admin/api/settings/export', { password: 'wrong' }, cookie);
    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body).error.code).toBe('invalid_password');
    expect(app.repo.listAudit(10).some((row) => row.action === 'settings.export.denied')).toBe(true);
    expect(app.repo.listAudit(10).some((row) => row.action === 'settings.export')).toBe(false);
  });

  it('throttles repeated wrong-password attempts per session', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    resetTransferAttempts();

    for (let attempt = 0; attempt < TRANSFER_MAX_ATTEMPTS; attempt += 1) {
      const response = await app.request('POST', '/admin/api/settings/export', { password: 'nope' }, cookie);
      expect(response.statusCode).toBe(401);
    }
    const throttled = await app.request('POST', '/admin/api/settings/export', { password: 'nope' }, cookie);
    expect(throttled.statusCode).toBe(429);
    expect(JSON.parse(throttled.body).error.code).toBe('too_many_attempts');
    // Even the right password has to wait out the window once the bucket is hot.
    const correct = await app.request('POST', '/admin/api/settings/export', { password: PASSWORD }, cookie);
    expect(correct.statusCode).toBe(429);

    resetTransferAttempts();
    const afterReset = await app.request('POST', '/admin/api/settings/export', { password: PASSWORD }, cookie);
    expect(afterReset.statusCode).toBe(200);
  });

  it('exports every configuration table, secrets included, and never logs', async () => {
    const app = await buildApp();
    const provider = app.repo.createProvider({
      id: 'p1',
      name: 'primary',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-provider-secret',
    });
    app.repo.upsertModel({ id: 'm1', name: 'model one', providerId: provider.id });
    const key = app.repo.createApiKey('laptop');
    app.repo.setSetting('max_retries', '5');
    app.repo.insertLog(logRow('log-should-not-be-exported'));
    const cookie = app.cookie();

    const { response, snapshot } = await exportSnapshot(app, cookie);

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toMatch(
      /^attachment; filename="opencode-router-settings-[\dT-]+Z?\.json"$/,
    );
    expect(response.headers['cache-control']).toBe('no-store');
    expect(snapshot.kind).toBe('opencode-router.settings');
    expect(snapshot.version).toBe(1);
    expect(snapshot.app.name).toBe('OpenCode Router');
    expect(snapshot.settings.max_retries).toBe('5');
    expect(typeof snapshot.settings.dashboard_password_hash).toBe('string');
    expect(snapshot.providers).toHaveLength(1);
    expect(snapshot.providers[0]!.apiKey).toBe('sk-provider-secret');
    expect(snapshot.models).toHaveLength(1);
    expect(snapshot.apiKeys).toHaveLength(1);
    expect(snapshot.apiKeys[0]!.keyHash).toBe(key.row.keyHash);
    expect(response.body).not.toContain('log-should-not-be-exported');
    expect(app.repo.listAudit(10).some((row) => row.action === 'settings.export')).toBe(true);
  });
});

describe('POST /admin/api/settings/import', () => {
  it('restores a snapshot, keeps logs/audit rows and revokes other sessions', async () => {
    const app = await buildApp();
    app.repo.createProvider({
      id: 'p1',
      name: 'primary',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-provider-secret',
    });
    app.repo.upsertModel({ id: 'm1', name: 'model one', providerId: 'p1' });
    const key = app.repo.createApiKey('laptop');
    app.repo.setSetting('max_retries', '5');
    const cookie = app.cookie();
    const { snapshot } = await exportSnapshot(app, cookie);

    // Drift away from the snapshot.
    app.repo.deleteProvider('p1');
    app.repo.deleteAllModels();
    app.repo.deleteApiKey(key.row.id);
    app.repo.setSetting('max_retries', '1');
    app.repo.insertLog(logRow('kept-log'));
    const otherSession = app.repo.createSession({
      id: 'other-session',
      ttlMs: 60_000,
      clientIp: '127.0.0.1',
      userAgent: 'vitest',
    });
    expect(otherSession.id).toBe('other-session');

    const response = await app.request('POST', '/admin/api/settings/import', { password: PASSWORD, data: snapshot }, cookie);

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as {
      ok: boolean;
      imported: { settings: number; providers: number; models: number; apiKeys: number };
      sessionsRevoked: number;
    };
    expect(body.ok).toBe(true);
    expect(body.imported).toMatchObject({ providers: 1, models: 1, apiKeys: 1 });
    expect(body.sessionsRevoked).toBe(1);

    expect(app.repo.getProvider('p1')?.apiKey).toBe('sk-provider-secret');
    expect(app.repo.getModel('m1')).not.toBeNull();
    expect(app.repo.getApiKey(key.row.id)?.keyHash).toBe(key.row.keyHash);
    expect(app.repo.getSetting('max_retries')).toBe('5');
    // Logs and audit rows are not part of a snapshot: they survive the restore.
    expect(app.repo.getLog('kept-log')).not.toBeNull();
    expect(app.repo.listAudit(20).some((row) => row.action === 'settings.import')).toBe(true);
    // The caller's session stays valid, every other session is gone.
    expect(app.repo.getSession('other-session')).toBeNull();
    const after = await app.request('GET', '/admin/api/settings', undefined, cookie);
    expect(after.statusCode).toBe(200);
  });

  it('rejects a wrong password without touching the configuration', async () => {
    const app = await buildApp();
    app.repo.createProvider({
      id: 'p1',
      name: 'primary',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-provider-secret',
    });
    const cookie = app.cookie();
    const { snapshot } = await exportSnapshot(app, cookie);
    app.repo.deleteProvider('p1');

    const response = await app.request('POST', '/admin/api/settings/import', { password: 'nope', data: snapshot }, cookie);

    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body).error.code).toBe('invalid_password');
    expect(app.repo.listProviders()).toHaveLength(0);
  });

  it('rejects malformed snapshots without applying anything', async () => {
    const app = await buildApp();
    app.repo.createProvider({
      id: 'kept',
      name: 'kept',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-kept',
    });
    const cookie = app.cookie();
    const { snapshot } = await exportSnapshot(app, cookie);

    const cases: Array<[string, Snapshot]> = [
      ['wrong kind', { ...snapshot, kind: 'something-else' }],
      ['wrong version', { ...snapshot, version: 99 }],
      ['unknown setting', { ...snapshot, settings: { ...snapshot.settings, sneaky: '1' } }],
      ['duplicate provider id', { ...snapshot, providers: [snapshot.providers[0]!, snapshot.providers[0]!] }],
      [
        'bad key hash',
        { ...snapshot, apiKeys: [{ ...snapshot.apiKeys[0]!, keyHash: 'not-a-hash' }] },
      ],
      ['providers not an array', { ...snapshot, providers: { nope: true } as unknown as Array<Record<string, unknown>> }],
      [
        'loopback provider url',
        {
          ...snapshot,
          providers: [{ ...snapshot.providers[0]!, id: 'loop', baseUrl: 'http://127.0.0.1:20123/v1' }],
        },
      ],
    ];

    for (const [label, data] of cases) {
      const response = await app.request(
        'POST',
        '/admin/api/settings/import',
        { password: PASSWORD, data },
        cookie,
      );
      expect(response.statusCode, label).toBe(400);
      expect(JSON.parse(response.body).error.code, label).toBe('invalid_request');
      expect(app.repo.getProvider('kept'), label).not.toBeNull();
    }
    expect(app.repo.getProvider('loop')).toBeNull();
  });

  it('accepts the admin-internal settings it exports itself', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    app.repo.setSetting('models_synced_at', String(Date.now()));
    app.repo.setSetting('models_sync_provider_id', 'p1');

    const { snapshot } = await exportSnapshot(app, cookie);
    expect(snapshot.settings.models_synced_at).toBeDefined();
    expect(snapshot.settings.models_sync_provider_id).toBe('p1');

    const response = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot },
      cookie,
    );

    expect(response.statusCode).toBe(200);
    expect(app.repo.getSetting('models_sync_provider_id')).toBe('p1');
  });

  it('keeps the current password when the snapshot carries no hash', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const currentHash = app.repo.getSetting('dashboard_password_hash') ?? '';
    const { snapshot } = await exportSnapshot(app, cookie);

    const response = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: { ...snapshot, settings: { max_retries: '4' } } },
      cookie,
    );

    expect(response.statusCode).toBe(200);
    expect(app.repo.getSetting('max_retries')).toBe('4');
    expect(app.repo.getSetting('dashboard_password_hash')).toBe(currentHash);
  });
});

describe('GET /admin/api/logs/:id (minimal logging)', () => {
  it('reconstructs the single-attempt timeline for a first-attempt success', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    app.repo.insertLog(logRow('solo'));

    const response = await app.request('GET', '/admin/api/logs/solo', undefined, cookie);
    const body = JSON.parse(response.body) as {
      log: { attempts: number };
      attempts: Array<{ id: string; attempt: number; ok: boolean; providerId: string }>;
    };

    expect(response.statusCode).toBe(200);
    expect(body.log.attempts).toBe(1);
    expect(body.attempts).toHaveLength(1);
    expect(body.attempts[0]).toMatchObject({ id: 'solo:attempt-1', attempt: 1, ok: true, providerId: 'p1' });
    // Nothing was written for the stored row: the timeline is a read-time projection.
    expect(app.repo.listAttempts('solo')).toHaveLength(0);
  });
});
