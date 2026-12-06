import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import { generateApiKey, hashApiKey, hashPassword, hmacSign, verifyPassword } from '../src/util/crypto.js';
import { ApiError, isRetryableStatus, upstreamErrorFrom } from '../src/util/errors.js';
import { extractModels, normalizeProviderModel, resolveEffort } from '../src/util/models.js';
import { SseParser, formatSseJson } from '../src/util/sse.js';

let dataDir: string;
let handle: DbHandle;
let repo: Repo;

function testConfig(dir: string): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: join(dir, 'test.db'),
    logLevel: 'silent',
    bodyLimit: 1024,
    defaultDashboardPassword: '123456',
    secret: '',
    sessionTtlMs: 1000 * 60,
    webDistDir: join(dir, 'web'),
    publicUrl: null,
  };
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'okr-test-'));
  handle = openDatabase(testConfig(dataDir));
  repo = new Repo(handle.db);
});

afterEach(() => {
  handle.db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('crypto', () => {
  it('round-trips password hashes', () => {
    const hash = hashPassword('123456');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(verifyPassword('123456', hash)).toBe(true);
    expect(verifyPassword('123457', hash)).toBe(false);
    expect(verifyPassword('123456', 'garbage')).toBe(false);
  });

  it('produces okr- api keys and stable hashes', () => {
    const key = generateApiKey();
    expect(key).toMatch(/^okr-[0-9a-f]{32}$/);
    expect(hashApiKey(key)).toBe(hashApiKey(key));
    expect(hashApiKey(key)).toHaveLength(64);
  });

  it('signs payloads deterministically', () => {
    expect(hmacSign('secret', 'payload')).toBe(hmacSign('secret', 'payload'));
    expect(hmacSign('secret', 'payload')).not.toBe(hmacSign('other', 'payload'));
  });
});

describe('database bootstrap', () => {
  it('creates a persisted secret file', () => {
    expect(handle.secret).toHaveLength(64);
    expect(existsSync(join(dataDir, '.secret'))).toBe(true);
  });

  it('applies the schema idempotently', () => {
    const second = openDatabase(testConfig(dataDir));
    expect(second.secret).toBe(handle.secret);
    second.db.close();
  });
});

describe('repo: providers', () => {
  it('creates, updates and deletes providers', () => {
    const created = repo.createProvider({ id: 'p1', name: 'Primary', baseUrl: 'http://x/v1', apiKey: 'k' });
    expect(created.status).toBe('unknown');
    expect(created.enabled).toBe(true);

    const updated = repo.updateProvider('p1', { name: 'Renamed', enabled: false, priority: 5 });
    expect(updated?.name).toBe('Renamed');
    expect(updated?.enabled).toBe(false);
    expect(updated?.priority).toBe(5);

    repo.recordProviderSuccess('p1', 120);
    expect(repo.getProvider('p1')?.status).toBe('ok');
    expect(repo.getProvider('p1')?.successCount).toBe(1);

    repo.recordProviderFailure('p1', 429, 'rate limited', 60_000);
    const failed = repo.getProvider('p1')!;
    expect(failed.status).toBe('cooldown');
    expect(failed.cooldownUntil).toBeGreaterThan(Date.now());
    expect(failed.failureCount).toBe(1);

    expect(repo.deleteProvider('p1')).toBe(true);
    expect(repo.getProvider('p1')).toBeNull();
  });
});

describe('repo: models', () => {
  it('upserts, filters and deletes models', () => {
    const first = repo.upsertModel({
      id: 'a/model',
      name: 'A Model',
      source: 'sync',
      providerId: 'p1',
      reasoning: { supported: true, efforts: ['low', 'high'], defaultEffort: 'low' },
    });
    expect(first.created).toBe(true);
    expect(repo.getModel('a/model')?.reasoning.efforts).toEqual(['low', 'high']);

    const second = repo.upsertModel({ id: 'a/model', name: 'A Model v2', source: 'sync' });
    expect(second.created).toBe(false);
    expect(second.row.name).toBe('A Model v2');

    repo.upsertModel({ id: 'b/manual', source: 'manual' });
    repo.updateModel('b/manual', { enabled: false });
    expect(repo.enabledModelIds()).toEqual(['a/model']);

    expect(repo.listModels()).toHaveLength(2);
    expect(repo.deleteModel('b/manual')).toBe(true);
    expect(repo.deleteAllModels()).toBe(1);
  });
});

describe('repo: api keys', () => {
  it('stores hashes, not plaintext', () => {
    const { plaintext, row } = repo.createApiKey('laptop');
    expect(plaintext.startsWith('okr-')).toBe(true);
    expect(row.keyHash).toBe(hashApiKey(plaintext));
    expect(JSON.stringify(repo.listApiKeys())).not.toContain(plaintext);
    expect(repo.hasActiveApiKey()).toBe(true);
    expect(repo.findApiKeyByPlaintext(plaintext)?.id).toBe(row.id);

    repo.touchApiKey(row.id);
    expect(repo.getApiKey(row.id)?.requestCount).toBe(1);
    expect(repo.getApiKey(row.id)?.lastUsedAt).toBeGreaterThan(0);

    repo.updateApiKey(row.id, { enabled: false, revoked: true });
    expect(repo.hasActiveApiKey()).toBe(false);
    expect(repo.deleteApiKey(row.id)).toBe(true);
  });
});

describe('repo: logs and stats', () => {
  it('records logs, attempts and aggregates stats', () => {
    const base = {
      keyId: 'k1',
      keyName: 'e2e',
      providerId: 'p1',
      providerName: 'Primary',
      model: 'a/model',
      stream: false,
      attempts: 1,
      clientIp: '127.0.0.1',
      userAgent: 'test',
      errorCode: null,
      errorMessage: null,
      ttfbMs: 10,
    };
    repo.insertLog({
      ...base,
      id: 'r1',
      ts: Date.now(),
      surface: 'chat',
      status: 200,
      ok: true,
      latencyMs: 100,
      inputTokens: 10,
      outputTokens: 20,
      totalTokens: 30,
      reasoningTokens: 5,
      cachedTokens: 2,
    });
    repo.insertLog({
      ...base,
      id: 'r2',
      ts: Date.now() + 1,
      surface: 'messages',
      status: 429,
      ok: false,
      latencyMs: 50,
      errorCode: 'rate_limit_error',
      errorMessage: 'slow down',
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      reasoningTokens: 0,
      cachedTokens: 0,
    });
    repo.insertAttempt({
      id: 'a1',
      requestId: 'r2',
      ts: Date.now(),
      providerId: 'p1',
      providerName: 'Primary',
      attempt: 1,
      status: 429,
      ok: false,
      errorCode: 'rate_limit_error',
      errorMessage: 'slow down',
      latencyMs: 50,
    });

    const all = repo.listLogs({ limit: 10 });
    expect(all.total).toBe(2);
    expect(all.rows[0]?.id).toBe('r2');
    expect(repo.listLogs({ ok: true }).total).toBe(1);
    expect(repo.listLogs({ surface: 'messages' }).total).toBe(1);
    expect(repo.listLogs({ search: 'slow' }).total).toBe(1);
    expect(repo.listAttempts('r2')).toHaveLength(1);

    const stats = repo.statsOverview(3_600_000, 60_000, 2);
    expect(stats.totals.requests).toBe(2);
    expect(stats.totals.errors).toBe(1);
    expect(stats.totals.tokensTotal).toBe(30);
    expect(stats.totals.reasoningTokens).toBe(5);
    expect(stats.activeRequests).toBe(2);
    expect(stats.byModel[0]?.model).toBe('a/model');
    expect(stats.bySurface).toHaveLength(2);
    expect(stats.recentErrors).toHaveLength(1);

    expect(repo.clearLogs()).toBe(2);
    expect(repo.listLogs({ limit: 10 }).total).toBe(0);
  });
});

describe('repo: settings and sessions', () => {
  it('exposes defaults and overrides', () => {
    expect(repo.getSetting('rotation_strategy')).toBe('round-robin');
    expect(repo.getInt('max_retries', 1)).toBe(3);
    repo.setSetting('max_retries', '5');
    expect(repo.getInt('max_retries', 1)).toBe(5);
    repo.setSetting('auto_sync_models', 'false');
    expect(repo.getBool('auto_sync_models')).toBe(false);
    expect(repo.allSettings().dashboard_password_hash).toBe('');
  });

  it('manages sessions lifecycle', () => {
    const session = repo.createSession({ id: 's1', ttlMs: 1000, clientIp: '127.0.0.1', userAgent: 'test' });
    expect(session.expiresAt).toBeGreaterThan(Date.now());
    repo.touchSession('s1');
    expect(repo.getSession('s1')).not.toBeNull();
    expect(repo.listSessions()).toHaveLength(1);
    repo.deleteSession('s1');
    expect(repo.getSession('s1')).toBeNull();
  });

  it('writes audit entries', () => {
    repo.audit('dashboard', 'provider.create', 'p1', null);
    expect(repo.listAudit(5)[0]?.action).toBe('provider.create');
  });
});

describe('sse parser', () => {
  it('parses frames split across chunks', () => {
    const parser = new SseParser();
    expect(parser.push('event: message_start\ndata: {"a":1}\n')).toHaveLength(0);
    const frames = parser.push('\nevent: ping\ndata: {"b":2}\n\n');
    expect(frames).toHaveLength(2);
    expect(frames[0]?.event).toBe('message_start');
    expect(JSON.parse(frames[0]!.data)).toEqual({ a: 1 });
    expect(frames[1]?.event).toBe('ping');
  });

  it('handles [DONE] and multi-line data', () => {
    const parser = new SseParser();
    const frames = parser.push('data: line1\ndata: line2\n\ndata: [DONE]\n\n');
    expect(frames).toHaveLength(2);
    expect(frames[0]?.data).toBe('line1\nline2');
    expect(frames[1]?.data).toBe('[DONE]');
  });

  it('formats outgoing frames', () => {
    expect(formatSseJson('stats', { ok: true })).toBe('event: stats\ndata: {"ok":true}\n\n');
  });
});

describe('model normalization', () => {
  it('normalizes provider model payloads', () => {
    const payload = {
      object: 'list',
      data: [
        {
          id: 'opencode/flint-40b-free',
          name: 'Flint 40B Free',
          context_length: 262144,
          max_output_tokens: 65536,
          capabilities: { tools: true, input: ['text', 'image'], output: ['text'], temperature: true },
          reasoning: { supported: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'medium' },
        },
        { id: 'broken' },
        'nope',
      ],
    };
    const models = extractModels(payload);
    expect(models).toHaveLength(2);
    expect(models[0]?.contextLength).toBe(262144);
    expect(models[0]?.reasoning.efforts).toContain('xhigh');
    expect(models[1]?.capabilities.input).toEqual(['text']);
    expect(normalizeProviderModel(null)).toBeNull();
    expect(normalizeProviderModel({ name: 'no id' })).toBeNull();
  });

  it('resolves reasoning efforts to supported values', () => {
    expect(resolveEffort('high', ['low', 'medium', 'high'])).toBe('high');
    expect(resolveEffort('xhigh', ['low', 'high', 'max'])).toBe('high');
    expect(resolveEffort('minimal', ['none', 'high'])).toBe('none');
    expect(resolveEffort(null, ['low', 'high'])).toBe('low');
    expect(resolveEffort(null, [])).toBeNull();
  });
});

describe('errors', () => {
  it('maps statuses and retryability', () => {
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(503)).toBe(true);
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(401)).toBe(false);
  });

  it('builds upstream errors from provider payloads', () => {
    const openai = upstreamErrorFrom(429, JSON.stringify({ error: { message: 'rate limited', code: 'rpm' } }), 'p1');
    expect(openai.status).toBe(429);
    expect(openai.type).toBe('rate_limit_error');
    expect(openai.message).toBe('rate limited');
    expect(openai.code).toBe('rpm');

    const anthropic = upstreamErrorFrom(
      400,
      JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad model' } }),
      'p1',
    );
    expect(anthropic.message).toBe('bad model');
    expect(anthropic.status).toBe(400);

    const plain = upstreamErrorFrom(500, 'gateway exploded', 'p1');
    expect(plain.status).toBe(500);
    expect(plain.message).toContain('gateway exploded');
  });

  it('serializes errors per API surface', () => {
    const error = new ApiError('invalid_request_error', 'bad', { code: 'x' });
    expect(error.toJSON('chat')).toMatchObject({ error: { message: 'bad', code: 'x' } });
    expect(error.toJSON('messages')).toMatchObject({ type: 'error', error: { type: 'invalid_request_error', message: 'bad' } });
  });
});
