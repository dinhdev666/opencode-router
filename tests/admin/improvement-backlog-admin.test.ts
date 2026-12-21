import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOGIN_MAX_ATTEMPTS,
  resetLoginAttempts,
} from '../../src/admin/auth.js';
import { resetTransferAttempts, TRANSFER_MAX_ATTEMPTS } from '../../src/admin/transfer.js';
import { hashPassword } from '../../src/util/crypto.js';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';

const apps: AdminTestApp[] = [];
const servers: Array<() => Promise<void>> = [];

async function appWith(prefix: string, options: Parameters<typeof createAdminApp>[0] = {}): Promise<AdminTestApp> {
  const app = await createAdminApp({ prefix, ...options });
  apps.push(app);
  return app;
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}/v1`;
}

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
  for (const close of servers.splice(0)) await close();
  resetLoginAttempts();
  resetTransferAttempts();
});

describe('BUG-02 concurrent login brute-force guard', () => {
  it('reserves attempts before awaiting scrypt so a burst is bounded', async () => {
    const app = await appWith('okr-login-race-');
    app.repo.setSetting('dashboard_password_hash', hashPassword('123456'));
    resetLoginAttempts();
    const responses = await Promise.all(
      Array.from({ length: 30 }, () => app.request('POST', '/admin/api/login', { password: 'wrong' })),
    );
    const limited = responses.filter((response) => response.statusCode === 429);
    const failed = responses.filter((response) => response.statusCode === 401);
    expect(limited.length).toBeGreaterThan(0);
    expect(failed.length).toBeLessThanOrEqual(LOGIN_MAX_ATTEMPTS);
  });
});

describe('BUG-03 concurrent transfer/password-change throttles', () => {
  it('bounds concurrent snapshot-password guesses per session', async () => {
    const app = await appWith('okr-transfer-race-');
    app.repo.setSetting('dashboard_password_hash', hashPassword('123456'));
    const cookie = app.cookie();
    resetTransferAttempts();
    const responses = await Promise.all(
      Array.from({ length: 24 }, () =>
        app.request('POST', '/admin/api/settings/export', { password: 'wrong' }, cookie),
      ),
    );
    expect(responses.filter((response) => response.statusCode === 429).length).toBeGreaterThan(0);
    expect(responses.filter((response) => response.statusCode === 401).length).toBeLessThanOrEqual(
      TRANSFER_MAX_ATTEMPTS,
    );
  });

  it('bounds concurrent current-password guesses on password change', async () => {
    const app = await appWith('okr-password-race-');
    app.repo.setSetting('dashboard_password_hash', hashPassword('123456'));
    const cookie = app.cookie();
    resetTransferAttempts();
    const responses = await Promise.all(
      Array.from({ length: 24 }, () =>
        app.request(
          'POST',
          '/admin/api/settings/password',
          { currentPassword: 'wrong', newPassword: 'new-password' },
          cookie,
        ),
      ),
    );
    expect(responses.filter((response) => response.statusCode === 429).length).toBeGreaterThan(0);
    expect(responses.filter((response) => response.statusCode === 400).length).toBeLessThanOrEqual(
      TRANSFER_MAX_ATTEMPTS,
    );
  });
});

describe('BUG-10 stale provider sync after PATCH', () => {
  it('rejects the stale sync result when the provider connection changed mid-probe', async () => {
    const app = await appWith('okr-sync-race-', { config: { providerAllowPrivateHosts: true } });
    const cookie = app.cookie();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const oldUrl = await listen((_req, res) => {
      markStarted();
      void gate.then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'old/model' }] }));
      });
    });
    const newUrl = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'new/model' }] }));
    });
    app.repo.createProvider({ id: 'p1', name: 'p1', baseUrl: oldUrl, apiKey: 'old-key' });

    const syncPromise = app.request('POST', '/admin/api/providers/p1/sync-models', {}, cookie);
    await started;
    const patched = await app.request(
      'PATCH',
      '/admin/api/providers/p1',
      { baseUrl: newUrl, apiKey: 'new-key' },
      cookie,
    );
    expect(patched.statusCode).toBe(200);
    release();
    const sync = await syncPromise;
    expect(sync.statusCode).toBe(409);
    expect(JSON.parse(sync.body).error.code).toBe('config_changed');
    expect(app.repo.listModels()).toHaveLength(0);
    const provider = app.repo.getProvider('p1')!;
    expect(provider.status).toBe('unknown');
    expect(provider.successCount).toBe(0);
  });
});

describe('BUG-44 malformed catalog entries do not prune the catalog', () => {
  it('keeps synced rows when the upstream array contains only invalid entries', async () => {
    const app = await appWith('okr-sync-malformed-', { config: { providerAllowPrivateHosts: true } });
    const cookie = app.cookie();
    const baseUrl = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{}, { id: '   ' }, { name: 'no-id' }] }));
    });
    app.repo.createProvider({ id: 'p1', name: 'p1', baseUrl, apiKey: 'k' });
    app.repo.upsertModel({ id: 'kept/model', providerId: 'p1', source: 'sync' });
    const response = await app.request('POST', '/admin/api/providers/p1/sync-models', {}, cookie);
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as { warning?: string; removed: number };
    expect(body.warning).toBeTruthy();
    expect(body.removed).toBe(0);
    expect(app.repo.getModel('kept/model')).not.toBeNull();
  });
});

describe('BUG-13 snapshot export guard against unimportable backups', () => {
  it('refuses to export more keys than its own import limit accepts', async () => {
    const app = await appWith('okr-export-cap-', { bodyLimit: 16 * 1024 * 1024 });
    for (let index = 0; index < 1001; index += 1) app.repo.createApiKey(`k${index}`);
    const cookie = app.cookie();
    const response = await app.request('POST', '/admin/api/settings/export', { password: '123456' }, cookie);
    expect(response.statusCode).toBe(413);
    expect(JSON.parse(response.body).error.code).toBe('payload_too_large');
  });
});

describe('BUG-14 diagnostics survives a missing settings table', () => {
  it('returns a report with a schema warning instead of 500', async () => {
    const app = await appWith('okr-diag-missing-');
    const cookie = app.cookie();
    app.handle.db.exec('DROP TABLE settings');
    const response = await app.request('GET', '/admin/api/diagnostics', undefined, cookie);
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as { checks: Array<{ id: string; status: string }> };
    expect(body.checks.find((check) => check.id === 'version.schema')?.status).toBe('warn');
  });
});

describe('BUG-38 fractional expiry is rejected', () => {
  it('refuses a fractional epoch timestamp', async () => {
    const app = await appWith('okr-expiry-fraction-');
    const cookie = app.cookie();
    const response = await app.request(
      'POST',
      '/admin/api/keys',
      { name: 'fraction', expiresAt: Date.now() + 60_000.5 },
      cookie,
    );
    expect(response.statusCode).toBe(400);
    expect(app.repo.listApiKeys()).toHaveLength(0);
  });
});

describe('BUG-40 non-string providerId is a validation error', () => {
  it('does not turn a present invalid providerId into sync-all', async () => {
    const app = await appWith('okr-provider-id-type-');
    const cookie = app.cookie();
    const response = await app.request('POST', '/admin/api/models/sync', { providerId: 123 }, cookie);
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body).error.code).toBe('invalid_request');
  });
});

describe('BUG-37 snapshot cross-record invariants', () => {
  it('rejects dangling synced-model ownership and enabled+revoked keys', async () => {
    const app = await appWith('okr-snapshot-invariants-', { bodyLimit: 4 * 1024 * 1024 });
    const cookie = app.cookie();
    const exported = await app.request('POST', '/admin/api/settings/export', { password: '123456' }, cookie);
    expect(exported.statusCode).toBe(200);
    const base = JSON.parse(exported.body) as Record<string, unknown>;
    const withDanglingModel = {
      ...base,
      models: [
        {
          id: 'm1',
          name: 'M1',
          providerId: 'missing-provider',
          contextLength: null,
          maxOutputTokens: null,
          capabilities: { tools: true, input: ['text'], output: ['text'], temperature: true },
          reasoning: { supported: false, efforts: [], defaultEffort: null },
          enabled: true,
          source: 'sync',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    };
    const dangling = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: '123456', data: withDanglingModel },
      cookie,
    );
    expect(dangling.statusCode).toBe(400);

    const withRevokedEnabledKey = {
      ...base,
      apiKeys: [
        {
          id: 'k1',
          name: 'key',
          keyHash: 'a'.repeat(64),
          keyPrefix: 'okr-1234',
          keySuffix: 'abcd',
          enabled: true,
          requestCount: 0,
          lastUsedAt: null,
          createdAt: 1,
          revokedAt: 2,
          rateLimitRpm: 0,
          allowedModels: [],
          expiresAt: null,
        },
      ],
    };
    const revoked = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: '123456', data: withRevokedEnabledKey },
      cookie,
    );
    expect(revoked.statusCode).toBe(400);
  });
});

describe('FEAT-05 encrypted backup envelope', () => {
  it('exports an encrypted envelope and restores it with the dashboard password', async () => {
    const app = await appWith('okr-encrypted-backup-', { bodyLimit: 4 * 1024 * 1024 });
    const cookie = app.cookie();
    app.repo.createProvider({ id: 'p1', name: 'p1', baseUrl: 'https://p1.example.com/v1', apiKey: 'secret' });
    const exported = await app.request(
      'POST',
      '/admin/api/settings/export',
      { password: '123456', encrypt: true },
      cookie,
    );
    expect(exported.statusCode).toBe(200);
    const envelope = JSON.parse(exported.body) as Record<string, unknown>;
    expect(envelope.kind).toBe('opencode-router.settings.encrypted');
    expect(JSON.stringify(envelope)).not.toContain('secret');
    const imported = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: '123456', data: envelope },
      cookie,
    );
    expect(imported.statusCode).toBe(200);
  });
});
