import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb, type TestDb } from '../helpers.js';
import { buildGatewayApp, gatewayFetch } from '../support/gateway-app.js';

let db: TestDb;
let app: FastifyInstance;
let origin: string;

beforeEach(async () => {
  db = createTestDb('okr-key-expiry-');
  db.repo.upsertModel({ id: 'test/model', name: 'Test Model' });
  ({ app, origin } = await buildGatewayApp({ db }));
});

afterEach(async () => {
  await app.close();
  db.cleanup();
});

describe('gateway API key expiry (F-01)', () => {
  it('rejects an expired key with 401 key_expired and keeps an unexpired key working', async () => {
    const expired = db.repo.createApiKey('expired', { expiresAt: Date.now() - 1_000 });
    const active = db.repo.createApiKey('active', { expiresAt: Date.now() + 60_000 });

    const denied = await gatewayFetch(origin, expired.plaintext, '/v1/models');
    expect(denied.status).toBe(401);
    const body = (await denied.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('key_expired');

    const allowed = await gatewayFetch(origin, active.plaintext, '/v1/models');
    expect(allowed.status).toBe(200);
    await allowed.json();

    // Expiry is an authentication rejection and still writes one log row.
    const logs = db.repo.listLogs({}).rows;
    expect(logs).toHaveLength(2);
    expect(logs.some((row) => row.status === 401 && row.errorCode === 'key_expired')).toBe(true);
  });
});
