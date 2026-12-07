import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { EventBus, type ProviderEvent } from '../src/core/events.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import {
  MODEL_OWNER_AFFINITY_MAX_ENTRIES,
  MODEL_OWNER_AFFINITY_TTL_MS,
  learnedModelOwner,
  modelAffinitySize,
  rememberModelOwner,
  resetModelAffinity,
} from '../src/gateway/proxy.js';
import { resetRotationCursor } from '../src/gateway/rotation.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';

interface MockRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

interface MockUpstream {
  baseUrl: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

type MockHandler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>;

const upstreams: MockUpstream[] = [];

/** Loopback mock provider on an ephemeral port (never a fixed port). */
async function startUpstream(handler: MockHandler): Promise<MockUpstream> {
  const requests: MockRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({ url: req.url ?? '', headers: req.headers, body });
      void handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const upstream: MockUpstream = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  upstreams.push(upstream);
  return upstream;
}

function jsonResponse(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length) });
  res.end(body);
}

/** The 404 envelope a provider that does not serve the model answers with. */
function modelNotFound(res: ServerResponse): void {
  jsonResponse(res, 404, { error: { message: 'model not found', code: 'model_not_found' } });
}

const MODEL = 'test/model';
const CHAT = '/v1/chat/completions';

let db: TestDb;
let app: FastifyInstance;
let ctx: AppContext;
let origin: string;
let apiKey: string;
let providerEvents: ProviderEvent[];

async function buildApp(): Promise<void> {
  const cfg = testConfig(db.dataDir);
  app = Fastify({ logger: false, bodyLimit: cfg.bodyLimit });
  ctx = {
    config: cfg,
    db: db.handle,
    repo: db.repo,
    events: new EventBus(),
    logger: app.log,
    startedAt: Date.now(),
  };
  await registerGatewayRoutes(app, ctx);
  await app.listen({ port: 0, host: '127.0.0.1' });
  origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  providerEvents = [];
  ctx.events.onProvider((event) => providerEvents.push(event));
}

function addProvider(id: string, baseUrl: string, priority: number): void {
  db.repo.createProvider({ id, name: id, baseUrl, apiKey: 'sk-provider', priority });
}

function gatewayFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${apiKey}`);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${origin}${path}`, { ...init, headers });
}

const chatBody = (): string =>
  JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }] });

beforeEach(async () => {
  db = createTestDb('okr-mismatch-');
  apiKey = db.repo.createApiKey('tests').plaintext;
  // A priority rotation with the owner last forces the *first* request onto a non-owner,
  // which is exactly the rotation the mismatch failover has to survive.
  db.repo.setSetting('rotation_strategy', 'priority');
  resetModelAffinity();
  resetRotationCursor(0);
  await buildApp();
});

afterEach(async () => {
  await app.close();
  db.cleanup();
  resetModelAffinity();
  for (const upstream of upstreams.splice(0)) await upstream.close();
});

describe('G3 learned affinity map', () => {
  it('G3: remembers an owner for the TTL and expires it afterwards', () => {
    const now = 1_000_000;
    rememberModelOwner('m', 'p', now);
    expect(learnedModelOwner('m', now)).toBe('p');
    expect(learnedModelOwner('m', now + MODEL_OWNER_AFFINITY_TTL_MS - 1)).toBe('p');
    expect(learnedModelOwner('m', now + MODEL_OWNER_AFFINITY_TTL_MS)).toBeNull();
    expect(modelAffinitySize(now + MODEL_OWNER_AFFINITY_TTL_MS)).toBe(0);
  });

  it('G3: prunes expired entries on write and caps the tracked size', () => {
    const now = 1_000_000;
    rememberModelOwner('stale', 'p', now);
    // The next write prunes the entry that expired in between instead of keeping it.
    rememberModelOwner('fresh', 'p', now + MODEL_OWNER_AFFINITY_TTL_MS + 1);
    expect(modelAffinitySize(now + MODEL_OWNER_AFFINITY_TTL_MS + 1)).toBe(1);
    expect(learnedModelOwner('stale', now + MODEL_OWNER_AFFINITY_TTL_MS + 1)).toBeNull();

    const later = now + MODEL_OWNER_AFFINITY_TTL_MS + 1;
    for (let index = 0; index < MODEL_OWNER_AFFINITY_MAX_ENTRIES + 25; index += 1) {
      rememberModelOwner(`m-${index}`, 'p', later);
    }
    expect(modelAffinitySize(later)).toBe(MODEL_OWNER_AFFINITY_MAX_ENTRIES);
    // The oldest entries (including the pre-existing one) were evicted first.
    expect(learnedModelOwner('fresh', later)).toBeNull();
    expect(learnedModelOwner(`m-${MODEL_OWNER_AFFINITY_MAX_ENTRIES + 24}`, later)).toBe('p');
  });
});

describe('G3 mismatch failover with learned owner affinity', () => {
  it('G3: a non-owner 404 fails over to the owner, learns it, and the next request starts there', async () => {
    const nonOwnerA = await startUpstream((_req, res) => modelNotFound(res));
    const nonOwnerB = await startUpstream((_req, res) => modelNotFound(res));
    const owner = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'owner-ok' }));
    addProvider('other-a', nonOwnerA.baseUrl, 1);
    addProvider('other-b', nonOwnerB.baseUrl, 2);
    addProvider('owner', owner.baseUrl, 3);
    db.repo.upsertModel({ id: MODEL, name: 'Synced Model', providerId: 'owner', source: 'sync' });

    const first = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(first.status).toBe(200);
    expect(((await first.json()) as { id: string }).id).toBe('owner-ok');
    // The mismatch costs exactly one extra attempt: the owner is moved to the front of
    // the remaining candidates, so `other-b` is never called.
    expect(first.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(first.headers.get('x-opencode-router-provider')).toBe('owner');
    expect(nonOwnerB.requests).toHaveLength(0);

    // A provider that does not serve the model is healthy: no cooldown, no event, no
    // failure counter — only its `request_attempts` row.
    const failed = db.repo.getProvider('other-a')!;
    expect(failed.cooldownUntil).toBeNull();
    expect(failed.status).toBe('unknown');
    expect(failed.failureCount).toBe(0);
    expect(providerEvents.filter((event) => event.providerId === 'other-a')).toEqual([]);

    // Exactly one request log row, describing both attempts.
    const logs = db.repo.listLogs({}).rows;
    expect(logs).toHaveLength(1);
    expect(logs[0]!.attempts).toBe(2);
    expect(db.repo.listAttempts(logs[0]!.id).map((attempt) => attempt.status)).toEqual([404, 200]);

    // The affinity was learned…
    expect(learnedModelOwner(MODEL)).toBe('owner');
    expect(modelAffinitySize()).toBe(1);

    // …so the next request reaches the owner first and needs a single attempt.
    const second = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(second.status).toBe(200);
    await second.json();
    expect(second.headers.get('x-opencode-router-attempts')).toBe('1');
    expect(second.headers.get('x-opencode-router-provider')).toBe('owner');
    expect(nonOwnerA.requests).toHaveLength(1);
    expect(nonOwnerB.requests).toHaveLength(0);
    expect(owner.requests).toHaveLength(2);
    expect(db.repo.listLogs({}).rows).toHaveLength(2);
  });

  it('G3: two providers that both serve a synced model keep pure rotation (no affinity)', async () => {
    const first = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'a-ok' }));
    const second = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'b-ok' }));
    addProvider('a', first.baseUrl, 1);
    addProvider('b', second.baseUrl, 2);
    db.repo.upsertModel({ id: MODEL, name: 'Synced Model', providerId: 'a', source: 'sync' });
    db.repo.setSetting('rotation_strategy', 'round-robin');
    resetRotationCursor(0);

    const one = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(one.status).toBe(200);
    expect(one.headers.get('x-opencode-router-provider')).toBe('a');
    expect(one.headers.get('x-opencode-router-attempts')).toBe('1');

    const two = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(two.status).toBe(200);
    await two.json();
    // Without an observed mismatch the second provider still gets its round-robin turn:
    // the sync owner must not pin the model to the syncing provider.
    expect(two.headers.get('x-opencode-router-provider')).toBe('b');
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(1);
    expect(modelAffinitySize()).toBe(0);
  });

  it('G3: every candidate exhausted after mismatches keeps the 404 model_not_found shape', async () => {
    const nonOwner = await startUpstream((_req, res) => modelNotFound(res));
    addProvider('other', nonOwner.baseUrl, 1);
    // The owner is not even enabled/registered: the mismatch cannot be recovered, so the
    // client must get what a fatal 404 produced before mismatch failover existed.
    db.repo.upsertModel({ id: MODEL, name: 'Synced Model', providerId: 'missing-owner', source: 'sync' });

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: { type?: string; code?: string; message?: string } };
    expect(body.error?.code).toBe('model_not_found');
    expect(body.error?.code).not.toBe('all_providers_failed');
    // OpenAI-shaped surface: a not_found_error type is rendered as invalid_request_error.
    expect(body.error?.type).toBe('invalid_request_error');
    expect(body.error?.message).toBe('model not found');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('1');

    const logs = db.repo.listLogs({}).rows;
    expect(logs).toHaveLength(1);
    expect(logs[0]!.status).toBe(404);
    expect(logs[0]!.errorCode).toBe('model_not_found');
    expect(logs[0]!.attempts).toBe(1);
    expect(logs[0]!.providerId).toBe('other');
  });

  it('G3: mismatch failover stays bounded by maxRetries', async () => {
    const nonOwner = await startUpstream((_req, res) => modelNotFound(res));
    const owner = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'owner-ok' }));
    addProvider('other', nonOwner.baseUrl, 1);
    addProvider('owner', owner.baseUrl, 2);
    db.repo.upsertModel({ id: MODEL, name: 'Synced Model', providerId: 'owner', source: 'sync' });
    // One attempt allowed: the 404 is not retried past the budget, so the owner is never
    // reached and the client still gets the 404 envelope.
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error?: { code?: string } }).error?.code).toBe('model_not_found');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('1');
    expect(nonOwner.requests).toHaveLength(1);
    expect(owner.requests).toHaveLength(0);
    expect(db.repo.listLogs({}).rows).toHaveLength(1);
  });

  it('G3: a 404 from the owner itself stays fatal', async () => {
    const nonOwner = await startUpstream((_req, res) => modelNotFound(res));
    const owner = await startUpstream((_req, res) => modelNotFound(res));
    addProvider('other', nonOwner.baseUrl, 1);
    addProvider('owner', owner.baseUrl, 2);
    db.repo.upsertModel({ id: MODEL, name: 'Synced Model', providerId: 'owner', source: 'sync' });

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('model_not_found');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(response.headers.get('x-opencode-router-provider')).toBe('owner');
    expect(db.repo.listLogs({}).rows).toHaveLength(1);
    // The owner answered 404 too, but the mismatch did prove the non-owner is wrong.
    expect(learnedModelOwner(MODEL)).toBe('owner');
  });

  it('G3: a manual model with a provider id never learns and stays fatal on the first 404', async () => {
    const nonOwner = await startUpstream((_req, res) => modelNotFound(res));
    const owner = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'owner-ok' }));
    addProvider('other', nonOwner.baseUrl, 1);
    addProvider('owner', owner.baseUrl, 2);
    db.repo.upsertModel({ id: MODEL, name: 'Manual Model', providerId: 'owner', source: 'manual' });

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(404);
    expect(response.headers.get('x-opencode-router-attempts')).toBe('1');
    expect(owner.requests).toHaveLength(0);
    expect(modelAffinitySize()).toBe(0);
  });
});
