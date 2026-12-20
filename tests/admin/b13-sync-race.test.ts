/**
 * B-13: an in-flight model sync must lose to a provider delete or snapshot import that
 * completes during the upstream probe. The write transaction re-checks the provider
 * row and the process-level catalog generation before touching models/settings.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SNAPSHOT_KIND, SNAPSHOT_VERSION } from '../../src/admin/transfer.js';
import type { ModelCapabilities, ModelReasoning } from '../../src/types.js';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';

const upstream = vi.hoisted(() => ({
  delay: false,
  calls: 0,
  pending: [] as Array<() => void>,
}));

vi.mock('../../src/util/upstream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/upstream.js')>();
  return {
    ...actual,
    upstreamFetch: async () => {
      upstream.calls += 1;
      if (upstream.delay) {
        await new Promise<void>((resolve) => {
          upstream.pending.push(resolve);
        });
      }
      const body = JSON.stringify({ object: 'list', data: [{ id: 'ghost/model' }] });
      const response = new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      return {
        status: 200,
        ok: true,
        headers: response.headers,
        response,
        dispose: () => {},
        abort: () => {},
        abortReason: null,
      };
    },
  };
});

async function waitForProbe(count = 1): Promise<void> {
  for (let attempt = 0; attempt < 2_000; attempt += 1) {
    if (upstream.pending.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error('upstream probe was never started');
}

function releaseProbes(): void {
  while (upstream.pending.length > 0) upstream.pending.shift()!();
}

let app: AdminTestApp;

beforeEach(async () => {
  upstream.delay = false;
  upstream.calls = 0;
  upstream.pending = [];
  app = await createAdminApp({ prefix: 'okr-b13-', bodyLimit: 4 * 1024 * 1024 });
});

afterEach(async () => {
  releaseProbes();
  await app.close();
});

describe('B-13 model sync races', () => {
  it('does not resurrect models or the sync setting when the provider is deleted during a slow probe', async () => {
    app.repo.createProvider({
      id: 'p1',
      name: 'Primary',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'stored-secret',
    });
    app.repo.setSetting('models_sync_provider_id', 'p1');
    app.repo.setSetting('models_synced_at', '111');
    const cookie = app.cookie();
    upstream.delay = true;

    const syncPromise = app.request('POST', '/admin/api/providers/p1/sync-models', undefined, cookie);
    await waitForProbe();
    const deleted = await app.request('DELETE', '/admin/api/providers/p1', undefined, cookie);
    expect(deleted.statusCode).toBe(200);

    releaseProbes();
    const sync = await syncPromise;
    expect(sync.statusCode).toBe(409);
    expect((JSON.parse(sync.body) as { error: { code: string } }).error.code).toBe('config_changed');

    expect(app.repo.getProvider('p1')).toBeNull();
    expect(app.repo.listModels()).toEqual([]);
    expect(app.repo.getSetting('models_sync_provider_id')).toBe('');
    expect(app.repo.getSetting('models_synced_at')).toBe('111');
  });

  it('cannot overwrite a snapshot imported while the sync probe was in flight', async () => {
    app.repo.createProvider({
      id: 'p1',
      name: 'Primary',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'stored-secret',
    });
    app.repo.setSetting('models_sync_provider_id', 'p1');
    const cookie = app.cookie();
    upstream.delay = true;

    const syncPromise = app.request('POST', '/admin/api/providers/p1/sync-models', undefined, cookie);
    await waitForProbe();

    const capabilities: ModelCapabilities = { tools: true, input: ['text'], output: ['text'], temperature: true };
    const reasoning: ModelReasoning = { supported: false, efforts: [], defaultEffort: null };
    const snapshot = {
      kind: SNAPSHOT_KIND,
      version: SNAPSHOT_VERSION,
      exportedAt: Date.now(),
      app: { name: 'OpenCode Router', version: '1.0.0' },
      settings: { models_synced_at: '222', models_sync_provider_id: 'restored' },
      providers: [
        {
          id: 'p2',
          name: 'Restored',
          baseUrl: 'https://restored.example.com/v1',
          apiKey: 'stored-secret',
          enabled: true,
          priority: 100,
          status: 'ok',
        },
      ],
      models: [
        {
          id: 'restored/model',
          name: 'Restored Model',
          providerId: 'p2',
          contextLength: 8192,
          maxOutputTokens: 1024,
          capabilities,
          reasoning,
          enabled: true,
          source: 'sync',
        },
      ],
      apiKeys: [],
    };
    const imported = await app.request(
      'POST',
      '/admin/api/settings/import',
      { password: '123456', data: snapshot },
      cookie,
    );
    expect(imported.statusCode).toBe(200);

    releaseProbes();
    const sync = await syncPromise;
    expect(sync.statusCode).toBe(409);
    expect((JSON.parse(sync.body) as { error: { code: string } }).error.code).toBe('config_changed');

    expect(app.repo.listModels().map((model) => model.id)).toEqual(['restored/model']);
    expect(app.repo.getProvider('p1')).toBeNull();
    expect(app.repo.getProvider('p2')).not.toBeNull();
    expect(app.repo.getSetting('models_sync_provider_id')).toBe('restored');
    expect(app.repo.getSetting('models_synced_at')).toBe('222');
  });
});
