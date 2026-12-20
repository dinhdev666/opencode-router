/**
 * B-14: one strict model-metadata contract for manual routes, snapshot import and
 * provider-catalog sync. Covers consistent rejections, max-sized/non-ASCII round-trip
 * and hostile upstream entries that must never persist blank/control/malformed data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SNAPSHOT_KIND, SNAPSHOT_VERSION } from '../../src/admin/transfer.js';
import {
  MAX_CAPABILITY_ENTRIES,
  MAX_CAPABILITY_VALUE_CHARS,
  normalizeProviderModel,
} from '../../src/util/models.js';
import type { ModelCapabilities, ModelReasoning } from '../../src/types.js';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';

const upstream = vi.hoisted(() => ({
  payload: { object: 'list', data: [] as unknown[] } as unknown,
}));

vi.mock('../../src/util/upstream.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/upstream.js')>();
  return {
    ...actual,
    upstreamFetch: async () => {
      const body = JSON.stringify(upstream.payload);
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

const PASSWORD = '123456';
const apps: AdminTestApp[] = [];

async function buildApp(): Promise<AdminTestApp> {
  const app = await createAdminApp({ prefix: 'okr-b14-', bodyLimit: 4 * 1024 * 1024 });
  apps.push(app);
  return app;
}

beforeEach(() => {
  upstream.payload = { object: 'list', data: [] };
});

afterEach(async () => {
  while (apps.length > 0) await apps.pop()!.close();
});

function snapshotWithModels(models: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    exportedAt: Date.now(),
    app: { name: 'OpenCode Router', version: '1.0.0' },
    settings: {},
    providers: [],
    models,
    apiKeys: [],
  };
}

describe('B-14 shared strict metadata validation', () => {
  it('rejects the same malformed capabilities/reasoning on the route and on import', async () => {
    const app = await buildApp();
    app.repo.upsertModel({ id: 'kept', name: 'Kept', source: 'manual' });
    const cookie = app.cookie();
    const invalid: Array<[string, Record<string, unknown>]> = [
      ['non-string capability entry', { capabilities: { input: ['text', 42] } }],
      [
        'more than 16 capability entries',
        {
          capabilities: {
            input: Array.from({ length: MAX_CAPABILITY_ENTRIES + 1 }, (_, index) => `m${index}`),
          },
        },
      ],
      ['over-long capability value', { capabilities: { input: ['x'.repeat(MAX_CAPABILITY_VALUE_CHARS + 1)] } }],
      ['control character in capability value', { capabilities: { input: ['bad\u0001'] } }],
      ['non-boolean capability flag', { capabilities: { tools: 'yes' } }],
      ['non-array capabilities list', { capabilities: { input: 'text' } }],
      ['unknown reasoning effort', { reasoning: { efforts: ['low', 'ultra'] } }],
      ['non-string reasoning effort', { reasoning: { efforts: ['low', 42] } }],
      ['more than 16 reasoning efforts', { reasoning: { efforts: Array.from({ length: 17 }, () => 'low') } }],
      ['defaultEffort not advertised', { reasoning: { efforts: ['low'], defaultEffort: 'high' } }],
      ['unknown defaultEffort', { reasoning: { efforts: ['low'], defaultEffort: 'ultra' } }],
      ['non-boolean supported flag', { reasoning: { efforts: ['low'], supported: 'yes' } }],
    ];

    for (const [label, patch] of invalid) {
      const route = await app.request('POST', '/admin/api/models', { id: 'bad-model', ...patch }, cookie);
      expect(route.statusCode, `route: ${label}`).toBe(400);
      expect(JSON.parse(route.body).error.code, `route: ${label}`).toBe('invalid_request');
      expect(app.repo.getModel('bad-model'), `route wrote: ${label}`).toBeNull();

      const entry = { id: 'bad-model', name: 'Bad', ...patch };
      const imported = await app.request(
        'POST',
        '/admin/api/settings/import',
        { password: PASSWORD, data: snapshotWithModels([entry]) },
        cookie,
      );
      expect(imported.statusCode, `import: ${label}`).toBe(400);
      expect(JSON.parse(imported.body).error.code, `import: ${label}`).toBe('invalid_request');
      expect(app.repo.getModel('kept'), `import changed state: ${label}`).not.toBeNull();
      expect(app.repo.getModel('bad-model'), `import wrote: ${label}`).toBeNull();
    }
  });

  it('round-trips max-sized non-ASCII metadata from route create through export and import', async () => {
    const app = await buildApp();
    const cookie = app.cookie();
    const capabilities: ModelCapabilities = {
      tools: true,
      input: Array.from({ length: MAX_CAPABILITY_ENTRIES }, (_, index) =>
        (`mô-đun-${index}-${'â'.repeat(MAX_CAPABILITY_VALUE_CHARS)}`).slice(0, MAX_CAPABILITY_VALUE_CHARS),
      ),
      output: Array.from({ length: MAX_CAPABILITY_ENTRIES }, (_, index) =>
        (`đầu-ra-${index}-${'ư'.repeat(MAX_CAPABILITY_VALUE_CHARS)}`).slice(0, MAX_CAPABILITY_VALUE_CHARS),
      ),
      temperature: false,
    };
    const reasoning: ModelReasoning = {
      supported: true,
      efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'medium',
    };
    expect(new Set(capabilities.input).size).toBe(MAX_CAPABILITY_ENTRIES);
    expect(capabilities.input.every((entry) => entry.length === MAX_CAPABILITY_VALUE_CHARS)).toBe(true);

    const id = 'mô-hình/ảnh-😀';
    const created = await app.request(
      'POST',
      '/admin/api/models',
      {
        id,
        name: 'Mô hình ảnh 😀',
        contextLength: 131_072,
        maxOutputTokens: 32_768,
        capabilities,
        reasoning,
      },
      cookie,
    );
    expect(created.statusCode).toBe(200);
    const stored = JSON.parse(created.body).model as {
      capabilities: ModelCapabilities;
      reasoning: ModelReasoning;
    };
    expect(stored.capabilities).toEqual(capabilities);
    expect(stored.reasoning).toEqual(reasoning);

    const exported = await app.request('POST', '/admin/api/settings/export', { password: PASSWORD }, cookie);
    expect(exported.statusCode).toBe(200);
    const snapshot = JSON.parse(exported.body) as {
      models: Array<{ id: string; capabilities: ModelCapabilities; reasoning: ModelReasoning; contextLength: number }>;
    };
    const exportedModel = snapshot.models.find((model) => model.id === id);
    expect(exportedModel?.capabilities).toEqual(capabilities);
    expect(exportedModel?.reasoning).toEqual(reasoning);

    const fresh = await buildApp();
    const freshCookie = fresh.cookie();
    const imported = await fresh.request(
      'POST',
      '/admin/api/settings/import',
      { password: PASSWORD, data: snapshot },
      freshCookie,
    );
    expect(imported.statusCode).toBe(200);
    const restored = fresh.repo.getModel(id);
    expect(restored?.capabilities).toEqual(capabilities);
    expect(restored?.reasoning).toEqual(reasoning);
    expect(restored?.contextLength).toBe(131_072);
    expect(restored?.maxOutputTokens).toBe(32_768);
    expect(restored?.name).toBe('Mô hình ảnh 😀');
  });

  it('trims, dedupes and canonicalizes valid metadata identically on the route', async () => {
    const app = await buildApp();
    const response = await app.request(
      'POST',
      '/admin/api/models',
      {
        id: 'trim/model',
        capabilities: { input: [' text ', 'text', 'image', 'image'], output: [' text '] },
        reasoning: { efforts: [' high ', 'high', 'low', 'low'], defaultEffort: ' high ' },
      },
      app.cookie(),
    );
    expect(response.statusCode).toBe(200);
    const model = JSON.parse(response.body).model as {
      capabilities: ModelCapabilities;
      reasoning: ModelReasoning;
    };
    expect(model.capabilities.input).toEqual(['text', 'image']);
    expect(model.capabilities.output).toEqual(['text']);
    expect(model.reasoning).toEqual({ supported: true, efforts: ['high', 'low'], defaultEffort: 'high' });
  });
});

describe('B-14 provider normalization', () => {
  it('drops blank/control/over-long ids and malformed numeric metadata', () => {
    expect(normalizeProviderModel({ id: '   ' })).toBeNull();
    expect(normalizeProviderModel({ id: 'bad\nid' })).toBeNull();
    expect(normalizeProviderModel({ id: '  good/id  ', name: ' bad\u0001name ' })).toEqual({
      id: 'good/id',
      name: 'good/id',
      contextLength: null,
      maxOutputTokens: null,
      capabilities: { tools: true, input: ['text'], output: ['text'], temperature: true },
      reasoning: { supported: false, efforts: [], defaultEffort: null },
    });
    const numeric = normalizeProviderModel({
      id: 'num/model',
      context_length: '1e6',
      max_output_tokens: '12abc',
    });
    expect(numeric?.contextLength).toBeNull();
    expect(numeric?.maxOutputTokens).toBeNull();
    const safe = normalizeProviderModel({ id: 'num2/model', contextLength: '4096', maxOutputTokens: 2048 });
    expect(safe?.contextLength).toBe(4096);
    expect(safe?.maxOutputTokens).toBe(2048);
    for (const bad of [-1, 1.9, Number.MAX_SAFE_INTEGER + 1, '1.9', '12abc', '1e6', true, {}]) {
      const model = normalizeProviderModel({ id: 'x/model', contextLength: bad, maxOutputTokens: bad });
      expect(model?.contextLength, String(bad)).toBeNull();
      expect(model?.maxOutputTokens, String(bad)).toBeNull();
    }
  });

  it('persists only canonical metadata from a hostile upstream catalog', async () => {
    const app = await buildApp();
    app.repo.createProvider({
      id: 'p1',
      name: 'Primary',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'stored-secret',
    });
    upstream.payload = {
      object: 'list',
      data: [
        { id: '  bad\nid  ' },
        { id: '   ' },
        { id: 42 },
        {
          id: 'ok/model',
          name: ' bad\u0001name ',
          context_length: '1e6',
          max_output_tokens: '12abc',
          capabilities: {
            tools: 'yes',
            input: ['text', 7, 'text', 'bad\u0001', 'image', 'x'.repeat(40)],
            output: ['text'],
          },
          reasoning: {
            supported: true,
            efforts: ['high', 'bogus', 5, 'high', ' high '],
            default_effort: 'ultra',
          },
        },
        {
          id: ' spaced/model ',
          name: ' Spaced Name ',
          context_length: '4096',
          max_output_tokens: '2048',
          reasoning: { efforts: ['low'], default_effort: 'low' },
        },
        {
          id: 'neg/model',
          context_length: -5,
          max_output_tokens: 1.9,
          reasoning: { supported: 'yes', efforts: ['low'], defaultEffort: 'medium' },
        },
      ],
    };

    const response = await app.request(
      'POST',
      '/admin/api/providers/p1/sync-models',
      undefined,
      app.cookie(),
    );
    expect(response.statusCode).toBe(200);
    const models = app.repo.listModels();
    expect(models.map((model) => model.id).sort()).toEqual(['neg/model', 'ok/model', 'spaced/model']);
    for (const model of models) {
      expect(model.id.trim()).toBe(model.id);
      expect(model.name.trim()).toBe(model.name);
      expect(model.id).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(model.name).not.toMatch(/[\u0000-\u001f\u007f]/);
    }

    const ok = app.repo.getModel('ok/model')!;
    expect(ok.name).toBe('ok/model');
    expect(ok.contextLength).toBeNull();
    expect(ok.maxOutputTokens).toBeNull();
    expect(ok.capabilities).toEqual({
      tools: true,
      temperature: true,
      input: ['text', 'image'],
      output: ['text'],
    });
    expect(ok.reasoning).toEqual({ supported: true, efforts: ['high'], defaultEffort: null });

    const spaced = app.repo.getModel('spaced/model')!;
    expect(spaced.name).toBe('Spaced Name');
    expect(spaced.contextLength).toBe(4096);
    expect(spaced.maxOutputTokens).toBe(2048);
    expect(spaced.reasoning).toEqual({ supported: true, efforts: ['low'], defaultEffort: 'low' });

    const neg = app.repo.getModel('neg/model')!;
    expect(neg.contextLength).toBeNull();
    expect(neg.maxOutputTokens).toBeNull();
    expect(neg.reasoning).toEqual({ supported: true, efforts: ['low'], defaultEffort: null });
  });
});
