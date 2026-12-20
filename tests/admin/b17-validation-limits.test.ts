/**
 * B-17 strict admin input validation (settings/prune/model integers, stats window,
 * repeated `format`, ignored-key cap) and I-04 small route body limits for
 * authenticated admin mutations (import stays 16 MiB, credentials 4 KiB).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ADMIN_CREDENTIAL_BODY_LIMIT,
  ADMIN_IMPORT_BODY_LIMIT,
  ADMIN_MUTATION_BODY_LIMIT,
  MAX_IGNORED_SETTING_KEYS,
  MAX_SETTINGS_PATCH_KEYS,
} from '../../src/admin/util.js';
import { SNAPSHOT_KIND, SNAPSHOT_VERSION } from '../../src/admin/transfer.js';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';
import { logRow } from '../support/fixtures.js';

const PASSWORD = '123456';
const apps: AdminTestApp[] = [];

async function buildApp(): Promise<AdminTestApp> {
  // A media-sized global limit proves the per-route limits, not the test fixture, reject.
  const app = await createAdminApp({ prefix: 'okr-b17-', bodyLimit: 4 * 1024 * 1024 });
  apps.push(app);
  return app;
}

beforeEach(() => {
  apps.length = 0;
});

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
});

function errorCode(response: { body: string }): string {
  return (JSON.parse(response.body) as { error: { code: string } }).error.code;
}

describe('B-17 strict integer validation', () => {
  it('rejects fractional and non-canonical numeric settings without truncating', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const invalid: Array<Record<string, unknown>> = [
      { max_retries: 2.9 },
      { max_retries: '2.9' },
      { max_retries: '1e1' },
      { max_retries: '5abc' },
      { request_timeout_ms: '1e4' },
      { request_timeout_ms: 1000.5 },
      { log_retention_days: 1.5 },
      { provider_cooldown_ms: '1.5' },
      { audit_retention_days: '3.0' },
      { stream_idle_timeout_ms: '60000.1' },
      { upstream_response_max_bytes: 2048.5 },
    ];
    for (const payload of invalid) {
      const response = await app.request('PATCH', '/admin/api/settings', payload, cookie);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      expect(errorCode(response), JSON.stringify(payload)).toBe('invalid_request');
    }
    expect(app.repo.getSetting('max_retries')).toBe('3');
    expect(app.repo.getSetting('request_timeout_ms')).toBe('600000');
    expect(app.repo.getSetting('log_retention_days')).toBe('3');
    expect(app.repo.getSetting('audit_retention_days')).toBe('90');

    const ok = await app.request(
      'PATCH',
      '/admin/api/settings',
      { max_retries: '4', log_retention_days: 7, provider_cooldown_ms: '30000' },
      cookie,
    );
    expect(ok.statusCode).toBe(200);
    expect(app.repo.getSetting('max_retries')).toBe('4');
    expect(app.repo.getSetting('log_retention_days')).toBe('7');
    expect(app.repo.getSetting('provider_cooldown_ms')).toBe('30000');
  });

  it('rejects fractional/junk prune days and keeps valid integers working', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const DAY = 24 * 60 * 60 * 1000;
    app.repo.insertLog({ ...logRow('old-log'), ts: Date.now() - 10 * DAY });

    for (const days of [2.9, '1.9', '1e2', '1e1', '5abc', 5.0001]) {
      const response = await app.request('POST', '/admin/api/logs/prune', { days }, cookie);
      expect(response.statusCode, String(days)).toBe(400);
      expect(errorCode(response), String(days)).toBe('invalid_request');
      expect(app.repo.getLog('old-log'), String(days)).not.toBeNull();
    }
    const ok = await app.request('POST', '/admin/api/logs/prune', { days: '5' }, cookie);
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).removed).toBe(1);
    expect(app.repo.getLog('old-log')).toBeNull();
  });

  it('rejects fractional/junk/unsafe model numeric metadata on create and PATCH', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    app.repo.upsertModel({ id: 'existing', name: 'Existing', source: 'manual' });
    const badValues: unknown[] = [1.9, '128000.7', '1e6', '12abc', -1, '-5', Number.MAX_SAFE_INTEGER + 1];

    for (const field of ['contextLength', 'maxOutputTokens'] as const) {
      for (const value of badValues) {
        const created = await app.request('POST', '/admin/api/models', { id: 'bad/model', [field]: value }, cookie);
        expect(created.statusCode, `create ${field}=${String(value)}`).toBe(400);
        expect(errorCode(created), `create ${field}=${String(value)}`).toBe('invalid_request');
        expect(app.repo.getModel('bad/model'), `create ${field}=${String(value)}`).toBeNull();

        const patched = await app.request('PATCH', '/admin/api/models/existing', { [field]: value }, cookie);
        expect(patched.statusCode, `patch ${field}=${String(value)}`).toBe(400);
        expect(app.repo.getModel('existing')?.[field], `patch ${field}=${String(value)}`).toBeNull();
      }
    }

    const ok = await app.request(
      'POST',
      '/admin/api/models',
      { id: 'good/model', contextLength: '4096', maxOutputTokens: 8192 },
      cookie,
    );
    expect(ok.statusCode).toBe(200);
    expect(app.repo.getModel('good/model')).toMatchObject({ contextLength: 4096, maxOutputTokens: 8192 });
    const patched = await app.request(
      'PATCH',
      '/admin/api/models/good/model',
      { contextLength: 8192, maxOutputTokens: '16384' },
      cookie,
    );
    expect(patched.statusCode).toBe(200);
    expect(app.repo.getModel('good/model')).toMatchObject({ contextLength: 8192, maxOutputTokens: 16384 });
  });
});

describe('B-17 stats window and log export format', () => {
  it('rejects unknown or repeated stats windows with 400 and accepts the documented set', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    for (const value of ['bogus', '', '1H', '2h', '30d%20', '__proto__', 'constructor']) {
      const response = await app.request('GET', `/admin/api/stats?window=${value}`, undefined, cookie);
      expect(response.statusCode, value).toBe(400);
      expect(errorCode(response), value).toBe('invalid_request');
    }
    const repeated = await app.request('GET', '/admin/api/stats?window=1h&window=6h', undefined, cookie);
    expect(repeated.statusCode).toBe(400);
    for (const value of ['1h', '6h', '24h', '7d', '30d']) {
      const response = await app.request('GET', `/admin/api/stats?window=${value}`, undefined, cookie);
      expect(response.statusCode, value).toBe(200);
      expect(JSON.parse(response.body).window, value).toBe(value);
    }
    const defaulted = await app.request('GET', '/admin/api/stats', undefined, cookie);
    expect(defaulted.statusCode).toBe(200);
    expect(JSON.parse(defaulted.body).window).toBe('1h');
  });

  it('rejects a repeated format parameter on log export', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    for (const query of ['format=json&format=csv', 'format=json&format=json', 'format=csv&format=json']) {
      const response = await app.request('GET', `/admin/api/logs/export?${query}`, undefined, cookie);
      expect(response.statusCode, query).toBe(400);
      expect(errorCode(response), query).toBe('invalid_request');
    }
    const csv = await app.request('GET', '/admin/api/logs/export?format=csv', undefined, cookie);
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    const json = await app.request('GET', '/admin/api/logs/export?format=json', undefined, cookie);
    expect(json.statusCode).toBe(200);
    const bad = await app.request('GET', '/admin/api/logs/export?format=xml', undefined, cookie);
    expect(bad.statusCode).toBe(400);
  });
});

describe('I-04 small admin mutation body limits and ignored-key cap', () => {
  it('rejects oversized authenticated JSON mutations with 413 before handlers run', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const big = 'x'.repeat(ADMIN_MUTATION_BODY_LIMIT + 1024);
    const cases: Array<{ method: string; url: string; payload: Record<string, unknown>; label: string }> = [
      {
        method: 'POST',
        url: '/admin/api/providers',
        payload: { name: 'p', baseUrl: 'https://api.example.com/v1', apiKey: 'k', pad: big },
        label: 'provider create',
      },
      {
        method: 'PATCH',
        url: '/admin/api/settings',
        payload: { max_retries: '4', pad: big },
        label: 'settings patch',
      },
      { method: 'POST', url: '/admin/api/models', payload: { id: 'm', name: 'm', pad: big }, label: 'model create' },
      { method: 'POST', url: '/admin/api/keys', payload: { name: 'k', pad: big }, label: 'key create' },
      { method: 'POST', url: '/admin/api/logs/prune', payload: { days: 5, pad: big }, label: 'log prune' },
      { method: 'POST', url: '/admin/api/models/sync', payload: { pad: big }, label: 'model sync' },
    ];
    for (const entry of cases) {
      const response = await app.request(entry.method, entry.url, entry.payload, cookie);
      expect(response.statusCode, entry.label).toBe(413);
    }
    expect(app.repo.listProviders()).toEqual([]);
    expect(app.repo.listModels()).toEqual([]);
    expect(app.repo.listApiKeys()).toEqual([]);
    expect(app.repo.getSetting('max_retries')).toBe('3');

    // Normal-sized payloads on the same routes are still accepted.
    const provider = await app.request(
      'POST',
      '/admin/api/providers',
      { name: 'p', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-normal-key' },
      cookie,
    );
    expect(provider.statusCode).toBe(200);
    const settings = await app.request('PATCH', '/admin/api/settings', { max_retries: '4' }, cookie);
    expect(settings.statusCode).toBe(200);
    const model = await app.request('POST', '/admin/api/models', { id: 'm', name: 'm' }, cookie);
    expect(model.statusCode).toBe(200);
    const key = await app.request('POST', '/admin/api/keys', { name: 'k' }, cookie);
    expect(key.statusCode).toBe(200);
    const prune = await app.request('POST', '/admin/api/logs/prune', { days: 5 }, cookie);
    expect(prune.statusCode).toBe(200);
  });

  it('keeps credentials at 4 KiB and the snapshot import at 16 MiB', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const oversizedCredential = await app.request(
      'POST',
      '/admin/api/settings/export',
      { password: PASSWORD, pad: 'x'.repeat(ADMIN_CREDENTIAL_BODY_LIMIT + 1024) },
      cookie,
    );
    expect(oversizedCredential.statusCode).toBe(413);
    const oversizedPassword = await app.request(
      'POST',
      '/admin/api/settings/password',
      { currentPassword: PASSWORD, newPassword: 'newpass', pad: 'x'.repeat(ADMIN_CREDENTIAL_BODY_LIMIT + 1024) },
      cookie,
    );
    expect(oversizedPassword.statusCode).toBe(413);

    // Larger than the 64 KiB mutation limit and than the 4 KiB credential limit, but
    // well inside the 16 MiB import cap: the valid snapshot must still import.
    expect(ADMIN_IMPORT_BODY_LIMIT).toBe(16 * 1024 * 1024);
    const snapshot = {
      kind: SNAPSHOT_KIND,
      version: SNAPSHOT_VERSION,
      exportedAt: Date.now(),
      app: { name: 'OpenCode Router', version: '1.0.0' },
      settings: {},
      providers: [],
      models: [],
      apiKeys: [],
      padding: 'p'.repeat(100 * 1024),
    };
    const imported = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot },
      cookie,
    );
    expect(imported.statusCode).toBe(200);
    expect(JSON.parse(imported.body).ok).toBe(true);
  });

  it('caps ignored setting keys and never echoes oversized unknown-key input', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    expect(MAX_SETTINGS_PATCH_KEYS).toBeGreaterThan(MAX_IGNORED_SETTING_KEYS);

    const many = Object.fromEntries(
      Array.from({ length: MAX_IGNORED_SETTING_KEYS + 1 }, (_, index) => [`unknown_${index}`, '1']),
    );
    const tooMany = await app.request('PATCH', '/admin/api/settings', { max_retries: '4', ...many }, cookie);
    expect(tooMany.statusCode).toBe(413);
    expect(errorCode(tooMany)).toBe('payload_too_large');
    expect(tooMany.body).not.toContain('unknown_0');
    expect(app.repo.getSetting('max_retries')).toBe('3');

    const longKey = `k_${'z'.repeat(20_000)}`;
    const tooLong = await app.request('PATCH', '/admin/api/settings', { [longKey]: '1' }, cookie);
    expect(tooLong.statusCode).toBe(413);
    expect(errorCode(tooLong)).toBe('payload_too_large');
    expect(tooLong.body).not.toContain('z'.repeat(64));
    expect(tooLong.body.length).toBeLessThan(512);

    const tooManyKeys = Object.fromEntries(
      Array.from({ length: MAX_SETTINGS_PATCH_KEYS + 1 }, (_, index) => [`extra_${index}`, '1']),
    );
    const overCount = await app.request('PATCH', '/admin/api/settings', tooManyKeys, cookie);
    expect(overCount.statusCode).toBe(413);
    expect(overCount.body).not.toContain('extra_0');

    // Small unknown-key patches keep the documented `ignored` echo.
    const small = await app.request('PATCH', '/admin/api/settings', { max_retries: '4', nope: '1' }, cookie);
    expect(small.statusCode).toBe(200);
    expect(JSON.parse(small.body).ignored).toEqual(['nope']);
    expect(app.repo.getSetting('max_retries')).toBe('4');
  });
});
