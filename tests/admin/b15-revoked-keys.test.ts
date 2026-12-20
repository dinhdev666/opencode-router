/**
 * B-15: enabling or rotating a revoked gateway key must not report an unusable
 * credential as usable. Both mutations answer the documented `409 key_revoked`.
 * Rotation of a disabled (but not revoked) key remains supported.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';

let app: AdminTestApp;

beforeEach(async () => {
  app = await createAdminApp({ prefix: 'okr-b15-', bodyLimit: 4 * 1024 * 1024 });
});

afterEach(async () => {
  await app.close();
});

interface KeyResponse {
  key: { id: string; enabled: boolean; revokedAt: number | null; keyPrefix: string; keySuffix: string };
  plaintext?: string;
}

async function createKey(name = 'key'): Promise<KeyResponse> {
  const response = await app.request('POST', '/admin/api/keys', { name }, app.cookie());
  expect(response.statusCode).toBe(200);
  return JSON.parse(response.body) as KeyResponse;
}

async function revokeKey(id: string): Promise<KeyResponse> {
  const response = await app.request('POST', `/admin/api/keys/${id}/revoke`, undefined, app.cookie());
  expect(response.statusCode).toBe(200);
  return JSON.parse(response.body) as KeyResponse;
}

describe('B-15 revoked key lifecycle', () => {
  it('refuses to enable a revoked key with 409 key_revoked', async () => {
    const created = await createKey('revoked-key');
    const revoked = await revokeKey(created.key.id);
    expect(revoked.key.revokedAt).not.toBeNull();
    expect(revoked.key.enabled).toBe(false);

    const enabled = await app.request(
      'PATCH',
      `/admin/api/keys/${created.key.id}`,
      { enabled: true, name: 'still-revoked' },
      app.cookie(),
    );
    expect(enabled.statusCode).toBe(409);
    const body = JSON.parse(enabled.body) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('key_revoked');
    expect(app.repo.getApiKey(created.key.id)).toMatchObject({
      enabled: false,
      revokedAt: revoked.key.revokedAt,
      name: 'revoked-key',
    });

    // A non-enabling patch on a revoked row still works (the UI can rename it).
    const rename = await app.request(
      'PATCH',
      `/admin/api/keys/${created.key.id}`,
      { name: 'renamed-revoked' },
      app.cookie(),
    );
    expect(rename.statusCode).toBe(200);
    expect(app.repo.getApiKey(created.key.id)?.name).toBe('renamed-revoked');
  });

  it('refuses to rotate a revoked key with 409 key_revoked and keeps its hash', async () => {
    const created = await createKey('revoked-rotate');
    const before = app.repo.getApiKey(created.key.id)!;
    await revokeKey(created.key.id);

    const response = await app.request(
      'POST',
      `/admin/api/keys/${created.key.id}/rotate`,
      undefined,
      app.cookie(),
    );
    expect(response.statusCode).toBe(409);
    const body = JSON.parse(response.body) as { error: { code: string }; plaintext?: string };
    expect(body.error.code).toBe('key_revoked');
    expect(body.plaintext).toBeUndefined();
    const after = app.repo.getApiKey(created.key.id)!;
    expect(after.keyHash).toBe(before.keyHash);
    expect(after.revokedAt).not.toBeNull();
  });

  it('still rotates a disabled non-revoked key and returns a usable plaintext', async () => {
    const created = await createKey('disabled-rotate');
    const disabled = await app.request(
      'PATCH',
      `/admin/api/keys/${created.key.id}`,
      { enabled: false },
      app.cookie(),
    );
    expect(disabled.statusCode).toBe(200);

    const rotated = await app.request(
      'POST',
      `/admin/api/keys/${created.key.id}/rotate`,
      undefined,
      app.cookie(),
    );
    expect(rotated.statusCode).toBe(200);
    const body = JSON.parse(rotated.body) as KeyResponse;
    expect(body.plaintext).toBeTruthy();
    expect(body.plaintext).not.toBe(created.plaintext);
    expect(body.key.revokedAt).toBeNull();
    expect(app.repo.findApiKeyByPlaintext(body.plaintext!)?.id).toBe(created.key.id);
    expect(app.repo.findApiKeyByPlaintext(created.plaintext!)).toBeNull();

    const enabled = await app.request(
      'PATCH',
      `/admin/api/keys/${created.key.id}`,
      { enabled: true },
      app.cookie(),
    );
    expect(enabled.statusCode).toBe(200);
    expect(app.repo.getApiKey(created.key.id)?.enabled).toBe(true);
  });

  it('rotates a valid key while keeping its identity and invalidating the old secret', async () => {
    const created = await createKey('valid-rotate');
    const rotated = await app.request(
      'POST',
      `/admin/api/keys/${created.key.id}/rotate`,
      undefined,
      app.cookie(),
    );
    expect(rotated.statusCode).toBe(200);
    const body = JSON.parse(rotated.body) as KeyResponse;
    expect(body.key.id).toBe(created.key.id);
    expect(body.plaintext).toBeTruthy();
    expect(app.repo.findApiKeyByPlaintext(body.plaintext!)?.id).toBe(created.key.id);
    expect(app.repo.findApiKeyByPlaintext(created.plaintext!)).toBeNull();
    expect(app.repo.getApiKey(created.key.id)?.revokedAt).toBeNull();
    expect(app.repo.getApiKey(created.key.id)?.enabled).toBe(true);
  });
});
