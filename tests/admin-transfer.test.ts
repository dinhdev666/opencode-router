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
import { seedDefaults } from '../src/core/seed.js';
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

  it('re-exports only known settings so a legacy database re-imports its own file (P05)', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    app.repo.setSetting('max_retries', '5');
    // A database upgraded from the first release still holds the dropped row; without the
    // export filter it would ride along and `parseSettings` would reject the file.
    app.repo.setSetting('log_store_bodies', 'true');

    const { response: exported, snapshot } = await exportSnapshot(app, cookie);
    expect(exported.statusCode).toBe(200);
    expect(snapshot.settings.log_store_bodies).toBeUndefined();
    expect(snapshot.settings.max_retries).toBe('5');
    expect(typeof snapshot.settings.dashboard_password_hash).toBe('string');
    // Exporting is read-only: the leftover row survives until the boot cleanup runs.
    expect(app.repo.getSetting('log_store_bodies')).toBe('true');

    // Boot cleanup drops the unknown row and audits it.
    seedDefaults(app.ctx);
    expect(app.repo.getSetting('log_store_bodies')).toBeNull();
    const auditRow = app.repo.listAudit(30).find((row) => row.action === 'settings.unknown.removed');
    expect(auditRow?.detail).toBe('removed=1');

    // The instance's own export now re-imports cleanly.
    const response = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot },
      cookie,
    );
    expect(response.statusCode).toBe(200);
    expect(app.repo.getSetting('max_retries')).toBe('5');
    expect(app.repo.getSetting('log_store_bodies')).toBeNull();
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

/* ------------------------------------------------------------------------- C3 */

interface KeyBody {
  key: {
    id: string;
    name: string;
    rateLimitRpm: number;
    allowedModels: string[];
  };
}

/** Reads an error body without assuming its shape beyond the documented `{error}`. */
function errorOf(response: LightMyRequestResponse): { code: string; message: string } {
  const body = JSON.parse(response.body) as { error: { code: string; message: string } };
  return body.error;
}

const MODELS = ['opencode/flint-40b-free', 'opencode/hy4-flash-free'];

describe('C3: POST /admin/api/keys limits', () => {
  it('returns both fields on every read path and defaults to unlimited / all models', async () => {
    const app = await buildApp();
    const cookie = app.cookie();

    const created = await app.request('POST', '/admin/api/keys', { name: 'laptop' }, cookie);
    expect(created.statusCode, created.body).toBe(200);
    expect((JSON.parse(created.body) as KeyBody).key).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });

    const list = await app.request('GET', '/admin/api/keys', undefined, cookie);
    const listed = JSON.parse(list.body) as { keys: KeyBody['key'][] };
    expect(listed.keys).toHaveLength(1);
    expect(listed.keys[0]).toMatchObject({ name: 'laptop', rateLimitRpm: 0, allowedModels: [] });
    // The plaintext (or any hash material) is still never part of a key view.
    expect(list.body).not.toContain('keyHash');
    expect(list.body).not.toContain('plaintext');
  });

  it('accepts the rpm boundaries 0..100000 and stores the exact numbers', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    for (const rateLimitRpm of [0, 1, 100_000]) {
      const response = await app.request(
        'POST',
        '/admin/api/keys',
        { name: `key-${rateLimitRpm}`, rateLimitRpm },
        cookie,
      );
      expect(response.statusCode, `rpm ${rateLimitRpm}: ${response.body}`).toBe(200);
      expect((JSON.parse(response.body) as KeyBody).key.rateLimitRpm).toBe(rateLimitRpm);
    }
    // A numeric string is accepted by the shared integer validator and canonicalized.
    const stringy = await app.request('POST', '/admin/api/keys', { name: 'stringy', rateLimitRpm: '60' }, cookie);
    expect(stringy.statusCode, stringy.body).toBe(200);
    expect((JSON.parse(stringy.body) as KeyBody).key.rateLimitRpm).toBe(60);
  });

  it('refuses an out-of-range, fractional or non-numeric budget and echoes no rejected value', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const cases: unknown[] = [100_001, -1, 1.5, 'lots', Number.POSITIVE_INFINITY, true, null, {}];
    for (const rateLimitRpm of cases) {
      const response = await app.request('POST', '/admin/api/keys', { name: 'bad', rateLimitRpm }, cookie);
      expect(response.statusCode, `rpm ${String(rateLimitRpm)}: ${response.body}`).toBe(400);
      const error = errorOf(response);
      expect(error.code).toBe('invalid_request');
      // The rejected value must not come back in the message (no echo, no stack trace).
      expect(error.message).not.toContain('100001');
      expect(error.message).not.toContain('1.5');
      expect(error.message).not.toContain('lots');
      expect(error.message).not.toMatch(/\bat .*\.ts:\d+/);
    }
    expect(app.repo.listApiKeys()).toHaveLength(0);
  });

  it('accepts 200 exact model ids, collapses duplicates and rejects 201', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const many = Array.from({ length: 200 }, (_, index) => `model/${index}`);

    const ok = await app.request(
      'POST',
      '/admin/api/keys',
      { name: 'many', rateLimitRpm: 10, allowedModels: many },
      cookie,
    );
    expect(ok.statusCode, ok.body).toBe(200);
    expect((JSON.parse(ok.body) as KeyBody).key.allowedModels).toEqual(many);

    const tooMany = await app.request(
      'POST',
      '/admin/api/keys',
      { name: 'too-many', allowedModels: [...many, 'model/extra'] },
      cookie,
    );
    expect(tooMany.statusCode).toBe(400);
    expect(errorOf(tooMany).code).toBe('invalid_request');

    const duplicate = await app.request(
      'POST',
      '/admin/api/keys',
      { name: 'dup', allowedModels: [...MODELS, MODELS[0]!, MODELS[1]!] },
      cookie,
    );
    expect(duplicate.statusCode, duplicate.body).toBe(200);
    expect((JSON.parse(duplicate.body) as KeyBody).key.allowedModels).toEqual(MODELS);
  });

  it('refuses malformed allowlist entries without echoing the rejected id', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const oversized = 'm'.repeat(201);
    const cases: Array<[string, unknown]> = [
      ['not an array', 'model/a'],
      ['non-string entry', ['model/a', 7]],
      ['empty id', ['']],
      ['whitespace-only id', ['   ']],
      ['control characters', ['model/a\u0000b']],
      ['newline in id', ['model/a\nb']],
      ['oversized id', [oversized]],
    ];
    for (const [label, allowedModels] of cases) {
      const response = await app.request('POST', '/admin/api/keys', { name: 'bad', allowedModels }, cookie);
      expect(response.statusCode, `${label}: ${response.body}`).toBe(400);
      expect(errorOf(response).code, label).toBe('invalid_request');
      expect(response.body, label).not.toContain(oversized);
      expect(response.body, label).not.toContain('model/a');
    }
    expect(app.repo.listApiKeys()).toHaveLength(0);
  });
});

describe('C3: PATCH /admin/api/keys/:id limits', () => {
  it('sets, keeps and clears both fields independently', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const created = await app.request('POST', '/admin/api/keys', { name: 'laptop' }, cookie);
    const id = (JSON.parse(created.body) as KeyBody).key.id;

    const limits = await app.request(
      'PATCH',
      `/admin/api/keys/${id}`,
      { rateLimitRpm: 120, allowedModels: MODELS },
      cookie,
    );
    expect(limits.statusCode, limits.body).toBe(200);
    expect((JSON.parse(limits.body) as KeyBody).key).toMatchObject({ rateLimitRpm: 120, allowedModels: MODELS });

    // A rename-only PATCH must not reset the limits.
    const renamed = await app.request('PATCH', `/admin/api/keys/${id}`, { name: 'renamed' }, cookie);
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect((JSON.parse(renamed.body) as KeyBody).key).toMatchObject({
      name: 'renamed',
      rateLimitRpm: 120,
      allowedModels: MODELS,
    });

    // An explicit empty array clears the allowlist; rpm 0 goes back to unlimited.
    const cleared = await app.request(
      'PATCH',
      `/admin/api/keys/${id}`,
      { rateLimitRpm: 0, allowedModels: [] },
      cookie,
    );
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect((JSON.parse(cleared.body) as KeyBody).key).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });

    // The stored row is what the next GET returns.
    const list = await app.request('GET', '/admin/api/keys', undefined, cookie);
    expect((JSON.parse(list.body) as { keys: KeyBody['key'][] }).keys[0]).toMatchObject({
      rateLimitRpm: 0,
      allowedModels: [],
    });
  });

  it('refuses invalid limits on PATCH and leaves the stored row untouched', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const created = await app.request(
      'POST',
      '/admin/api/keys',
      { name: 'laptop', rateLimitRpm: 30, allowedModels: MODELS },
      cookie,
    );
    const id = (JSON.parse(created.body) as KeyBody).key.id;

    for (const patch of [
      { rateLimitRpm: 100_001 },
      { rateLimitRpm: -1 },
      { rateLimitRpm: 2.5 },
      { allowedModels: 'model/a' },
      { allowedModels: ['m'.repeat(201)] },
      { allowedModels: Array.from({ length: 201 }, (_, index) => `model/${index}`) },
    ]) {
      const response = await app.request('PATCH', `/admin/api/keys/${id}`, patch, cookie);
      expect(response.statusCode, `${JSON.stringify(patch).slice(0, 60)}: ${response.body}`).toBe(400);
      expect(errorOf(response).code).toBe('invalid_request');
    }
    expect(app.repo.getApiKey(id)).toMatchObject({ rateLimitRpm: 30, allowedModels: MODELS });
    expect(app.repo.updateApiKey('missing', { rateLimitRpm: 1 })).toBeNull();
  });
});

describe('C3: snapshot import/export carries the key limits', () => {
  it('exports both fields and re-imports them unchanged, through the same validators', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const created = await app.request(
      'POST',
      '/admin/api/keys',
      { name: 'laptop', rateLimitRpm: 120, allowedModels: MODELS },
      cookie,
    );
    expect(created.statusCode, created.body).toBe(200);

    const { snapshot } = await exportSnapshot(app, cookie);
    expect(snapshot.apiKeys).toHaveLength(1);
    expect(snapshot.apiKeys[0]).toMatchObject({ name: 'laptop', rateLimitRpm: 120, allowedModels: MODELS });

    // Drift away from the snapshot, then restore it.
    const id = (JSON.parse(created.body) as KeyBody).key.id;
    app.repo.updateApiKey(id, { rateLimitRpm: 0, allowedModels: [] });
    const imported = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot },
      cookie,
    );
    expect(imported.statusCode, imported.body).toBe(200);
    expect(app.repo.getApiKey(id)).toMatchObject({ rateLimitRpm: 120, allowedModels: MODELS });

    // A re-export matches the original snapshot for both fields: stable round-trip.
    const { snapshot: again } = await exportSnapshot(app, cookie);
    expect(again.apiKeys[0]).toMatchObject({ rateLimitRpm: 120, allowedModels: MODELS });
  });

  it('refuses an imported snapshot with limits the routes would reject', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const created = await app.request(
      'POST',
      '/admin/api/keys',
      { name: 'laptop', rateLimitRpm: 60, allowedModels: MODELS },
      cookie,
    );
    const id = (JSON.parse(created.body) as KeyBody).key.id;
    const { snapshot } = await exportSnapshot(app, cookie);

    const broken = [
      { ...snapshot.apiKeys[0]!, rateLimitRpm: 100_001 },
      { ...snapshot.apiKeys[0]!, rateLimitRpm: 1.5 },
      { ...snapshot.apiKeys[0]!, allowedModels: 'model/a' },
      { ...snapshot.apiKeys[0]!, allowedModels: Array.from({ length: 201 }, (_, index) => `model/${index}`) },
      { ...snapshot.apiKeys[0]!, allowedModels: ['m'.repeat(201)] },
      { ...snapshot.apiKeys[0]!, allowedModels: ['model/a\u0000b'] },
    ];
    for (const apiKey of broken) {
      const response = await app.request(
        'POST',
        '/admin/api/settings/import',
        { password: PASSWORD, data: { ...snapshot, apiKeys: [apiKey] } },
        cookie,
      );
      expect(response.statusCode, response.body).toBe(400);
      expect(errorOf(response).code).toBe('invalid_request');
      // The rejected snapshot changed nothing.
      expect(app.repo.getApiKey(id)).toMatchObject({ rateLimitRpm: 60, allowedModels: MODELS });
    }
  });

  it('accepts a pre-C3 snapshot whose keys omit the fields (unlimited / all models)', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    await app.request('POST', '/admin/api/keys', { name: 'laptop' }, cookie);
    const { snapshot } = await exportSnapshot(app, cookie);

    const legacyKeys = snapshot.apiKeys.map((key) => {
      const { rateLimitRpm: _rpm, allowedModels: _models, ...rest } = key;
      return rest;
    });
    const response = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: { ...snapshot, apiKeys: legacyKeys } },
      cookie,
    );
    expect(response.statusCode, response.body).toBe(200);
    expect(app.repo.listApiKeys()[0]).toMatchObject({ rateLimitRpm: 0, allowedModels: [] });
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
