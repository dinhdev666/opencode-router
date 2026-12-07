import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';

let db: TestDb;
let app: FastifyInstance;
let origin: string;
let apiKey: string;

async function buildApp(): Promise<void> {
  app = Fastify({ logger: false });
  const ctx: AppContext = {
    config: testConfig(db.dataDir),
    db: db.handle,
    repo: db.repo,
    events: new EventBus(),
    logger: app.log,
    startedAt: Date.now(),
  };
  await registerGatewayRoutes(app, ctx);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
}

function gatewayFetch(path: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${origin}${path}`, { headers: { authorization: `Bearer ${apiKey}`, ...headers } });
}

beforeEach(async () => {
  db = createTestDb('okr-models-surface-');
  db.repo.upsertModel({ id: 'test/model', name: 'Test Model' });
  apiKey = db.repo.createApiKey('tests').plaintext;
  await buildApp();
});

afterEach(async () => {
  await app.close();
  db.cleanup();
});

describe('surface-aware /v1/models (G22)', () => {
  it('G22: answers the Anthropic shape when anthropic-version is present', async () => {
    const response = await gatewayFetch('/v1/models', { 'anthropic-version': '2023-06-01' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data?: Array<Record<string, unknown>>;
      first_id?: string;
      last_id?: string;
      has_more?: boolean;
      has_next_page?: boolean;
      object?: string;
    };
    expect(body.object).toBeUndefined();
    expect(body.data).toHaveLength(1);
    const model = body.data![0]!;
    expect(model.type).toBe('model');
    expect(model.id).toBe('test/model');
    expect(model.display_name).toBe('Test Model');
    expect(typeof model.created_at).toBe('string');
    expect(body.first_id).toBe('test/model');
    expect(body.last_id).toBe('test/model');
    expect(body.has_more).toBe(false);
    expect(body.has_next_page).toBe(false);
    expect(response.headers.get('x-opencode-router-request-id')).toBeTruthy();

    // One log row per client request, Anthropic shape included.
    expect(db.repo.listLogs({}).total).toBe(1);
  });

  it('G22: answers the Anthropic single-model object', async () => {
    const response = await gatewayFetch('/v1/models/test/model', { 'anthropic-version': '2023-06-01' });
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.type).toBe('model');
    expect(body.id).toBe('test/model');
    expect(body.display_name).toBe('Test Model');
    expect(body.object).toBeUndefined();
  });

  it('G22: keeps the OpenAI shape without the header', async () => {
    const response = await gatewayFetch('/v1/models');
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      object?: string;
      data?: Array<Record<string, unknown>>;
      first_id?: string | null;
    };
    expect(body.object).toBe('list');
    expect(body.data![0]!.object).toBe('model');
    expect(body.data![0]!.owned_by).toBe('opencode-router');
    expect(body.first_id).toBeUndefined();
  });
});