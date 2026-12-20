import { afterEach, describe, expect, it } from 'vitest';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';

const apps: AdminTestApp[] = [];

async function buildApp(): Promise<AdminTestApp> {
  const app = await createAdminApp({ prefix: 'okr-key-expiry-admin-' });
  apps.push(app);
  return app;
}

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
});

interface KeyBody {
  key: { id: string; name: string; expiresAt: number | null; enabled: boolean };
  plaintext?: string;
}

describe('admin API key expiry (F-01)', () => {
  it('creates and edits a key with a future expiry and can clear it with null', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const future = Date.now() + 3_600_000;

    const created = await app.request(
      'POST',
      '/admin/api/keys',
      { name: 'expiring', expiresAt: future },
      cookie,
    );
    expect(created.statusCode, created.body).toBe(200);
    const key = (JSON.parse(created.body) as KeyBody).key;
    expect(key.expiresAt).toBe(future);

    const iso = new Date(future + 60_000).toISOString();
    const patched = await app.request('PATCH', `/admin/api/keys/${key.id}`, { expiresAt: iso }, cookie);
    expect(patched.statusCode, patched.body).toBe(200);
    expect((JSON.parse(patched.body) as KeyBody).key.expiresAt).toBe(Date.parse(iso));

    const cleared = await app.request('PATCH', `/admin/api/keys/${key.id}`, { expiresAt: null }, cookie);
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect((JSON.parse(cleared.body) as KeyBody).key.expiresAt).toBeNull();

    const listed = await app.request('GET', '/admin/api/keys', undefined, cookie);
    expect(listed.body).toContain('"expiresAt":null');
  });

  it('rejects malformed and past deadlines on create/update', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    for (const expiresAt of ['not-a-date', -1, Date.now() - 1_000, 1.5]) {
      const response = await app.request('POST', '/admin/api/keys', { name: 'bad-expiry', expiresAt }, cookie);
      expect(response.statusCode, String(expiresAt)).toBe(400);
    }
    const created = await app.request('POST', '/admin/api/keys', { name: 'ok' }, cookie);
    const id = (JSON.parse(created.body) as KeyBody).key.id;
    const past = await app.request('PATCH', `/admin/api/keys/${id}`, { expiresAt: Date.now() - 5 }, cookie);
    expect(past.statusCode).toBe(400);
  });

  it('round-trips expiry through snapshot export/import and treats omitted legacy values as never-expiring', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const future = Date.now() + 86_400_000;
    await app.request('POST', '/admin/api/keys', { name: 'expiring', expiresAt: future }, cookie);

    const exported = await app.request(
      'POST',
      '/admin/api/settings/export',
      { password: '123456' },
      cookie,
    );
    expect(exported.statusCode, exported.body).toBe(200);
    const snapshot = JSON.parse(exported.body) as {
      settings: Record<string, string>;
      providers: unknown[];
      models: unknown[];
      apiKeys: Array<Record<string, unknown>>;
    };
    expect(snapshot.apiKeys[0]!.expiresAt).toBe(future);

    const legacyKeys = snapshot.apiKeys.map(({ expiresAt: _expiresAt, ...rest }) => rest);
    const imported = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: '123456', data: { ...snapshot, apiKeys: legacyKeys } },
      cookie,
    );
    expect(imported.statusCode, imported.body).toBe(200);
    expect(app.repo.listApiKeys()[0]?.expiresAt).toBeNull();
  });
});
