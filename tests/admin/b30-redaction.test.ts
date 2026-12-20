/**
 * B-30: provider URLs may carry userinfo/query-string tokens. Provider create/update
 * audits and draft/sync probe logs must use `redactUrl` and never include the raw URL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';

/**
 * Non-2xx with an empty body makes the default upstream error text name the provider
 * URL, which is exactly the path that leaked query-string tokens into server logs.
 */
vi.mock('../../src/util/upstream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/upstream.js')>();
  return {
    ...actual,
    upstreamFetch: async () => {
      const response = new Response('', { status: 500, headers: { 'content-type': 'application/json' } });
      return {
        status: 500,
        ok: false,
        headers: response.headers,
        response,
        dispose: () => {},
        abort: () => {},
        abortReason: null,
      };
    },
  };
});

let app: AdminTestApp;
let warn: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  app = await createAdminApp({ prefix: 'okr-b30-', bodyLimit: 4 * 1024 * 1024 });
  warn = vi.fn();
  app.ctx.logger = {
    warn,
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
    silent: vi.fn(),
    level: 'silent',
    child: () => app.ctx.logger,
  } as never;
});

afterEach(async () => {
  await app.close();
});

function auditDetail(action: string): string {
  return app.repo.listAudit(50).find((row) => row.action === action)?.detail ?? '';
}

describe('B-30 provider URL redaction', () => {
  it('redacts create/update audit details and draft probe logs', async () => {
    const cookie = app.cookie();
    const created = await app.request(
      'POST',
      '/admin/api/providers',
      {
        id: 'p1',
        name: 'Primary',
        baseUrl: 'https://api.example.com/v1?api_key=create-secret',
        apiKey: 'sk-provider-secret',
      },
      cookie,
    );
    expect(created.statusCode).toBe(200);
    const createDetail = auditDetail('provider.create');
    expect(createDetail).toContain('https://api.example.com/v1');
    expect(createDetail).not.toContain('create-secret');
    expect(createDetail).not.toContain('api_key');
    expect(createDetail).not.toContain('sk-provider-secret');

    const updated = await app.request(
      'PATCH',
      '/admin/api/providers/p1',
      { baseUrl: 'https://api.example.com/v2?token=update-secret' },
      cookie,
    );
    expect(updated.statusCode).toBe(200);
    const updateDetail = auditDetail('provider.update');
    expect(updateDetail).toContain('https://api.example.com/v2');
    expect(updateDetail).not.toContain('update-secret');
    expect(updateDetail).not.toContain('token=');

    warn.mockClear();
    const draft = await app.request(
      'POST',
      '/admin/api/providers/test',
      {
        baseUrl: 'https://api.example.com/v1?api_key=draft-secret',
        apiKey: 'sk-draft-provider-secret',
      },
      cookie,
    );
    expect(draft.statusCode).toBe(200);
    expect(JSON.parse(draft.body).ok).toBe(false);
    const draftLog = warn.mock.calls.find((call) => call[1] === 'provider draft test failed');
    expect(draftLog).toBeDefined();
    expect((draftLog![0] as { baseUrl: string }).baseUrl).toBe('https://api.example.com/v1');
    const draftText = JSON.stringify(draftLog);
    expect(draftText).not.toContain('draft-secret');
    expect(draftText).not.toContain('api_key');
    expect(draftText).not.toContain('sk-draft-provider-secret');
  });

  it('redacts the stored provider URL in sync-failure server logs', async () => {
    app.repo.createProvider({
      id: 'p1',
      name: 'Query Provider',
      baseUrl: 'https://api.example.com/v1?access_token=sync-secret',
      apiKey: 'sk-sync-provider-secret',
    });
    const cookie = app.cookie();
    warn.mockClear();

    const response = await app.request('POST', '/admin/api/providers/p1/sync-models', undefined, cookie);
    expect(response.statusCode).toBe(502);
    expect(JSON.parse(response.body).error.code).toBe('sync_failed');
    const probeLog = warn.mock.calls.find((call) => call[1] === 'provider model sync probe failed');
    expect(probeLog).toBeDefined();
    const logText = JSON.stringify(probeLog);
    expect(logText).toContain('https://api.example.com/v1');
    expect(logText).not.toContain('sync-secret');
    expect(logText).not.toContain('access_token');
    expect(logText).not.toContain('sk-sync-provider-secret');
  });
});
