import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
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

function jsonResponse(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length), ...headers });
  res.end(body);
}

async function waitFor<T>(fn: () => T | null | undefined | false, label: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

let db: TestDb;
let app: FastifyInstance;
let ctx: AppContext;
let origin: string;
let apiKey: string;

async function buildApp(): Promise<void> {
  app = Fastify({ logger: false, bodyLimit: testConfig(db.dataDir).bodyLimit });
  ctx = {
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

function addProvider(id: string, baseUrl: string, priority: number): void {
  db.repo.createProvider({ id, name: id, baseUrl, apiKey: 'sk-provider', priority });
}

function gatewayFetch(path: string, init: RequestInit = {}, key = apiKey): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${key}`);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${origin}${path}`, { ...init, headers });
}

const chatBody = (patch: Record<string, unknown> = {}): string =>
  JSON.stringify({ model: 'test/model', messages: [{ role: 'user', content: 'ping' }], ...patch });

const CHAT = '/v1/chat/completions';

beforeEach(async () => {
  db = createTestDb('okr-gateway-proposals-');
  db.repo.upsertModel({ id: 'test/model', name: 'Test Model' });
  apiKey = db.repo.createApiKey('tests').plaintext;
  db.repo.setSetting('rotation_strategy', 'priority');
  await buildApp();
});

afterEach(async () => {
  await app.close();
  db.cleanup();
  for (const upstream of upstreams.splice(0)) await upstream.close();
});

/* ------------------------------------------------- P01 empty 200 SSE failover */

describe('P01 zero-byte 200 text/event-stream', () => {
  it('fails over to the next provider and never books the empty stream as a success', async () => {
    const empty = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end();
    });
    const good = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"id":"ok"}\n\n');
      res.end();
    });
    addProvider('empty', empty.baseUrl, 1);
    addProvider('good', good.baseUrl, 2);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('{"id":"ok"}');
    expect(response.headers.get('x-opencode-router-provider')).toBe('good');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');

    // Exactly one client row, attributed to the provider that actually streamed.
    const logs = db.repo.listLogs({});
    expect(logs.total).toBe(1);
    const row = logs.rows[0]!;
    expect(row).toMatchObject({ providerId: 'good', status: 200, ok: true, attempts: 2 });
    const attempts = db.repo.listAttempts(row.id).sort((a, b) => a.attempt - b.attempt);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({
      providerId: 'empty',
      ok: false,
      status: 502,
      errorCode: 'upstream_not_streaming',
    });
    expect(attempts[1]).toMatchObject({ providerId: 'good', ok: true, status: 200 });

    // The broken provider is failed/cooled down, the good one marked healthy.
    const emptyProvider = db.repo.getProvider('empty')!;
    expect(emptyProvider.successCount).toBe(0);
    expect(emptyProvider.failureCount).toBe(1);
    expect(emptyProvider.cooldownUntil).not.toBeNull();
    expect(db.repo.getProvider('good')!.successCount).toBe(1);
  });

  it('answers a retryable 502 upstream_not_streaming when no provider can stream', async () => {
    const empty = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end();
    });
    addProvider('empty', empty.baseUrl, 1);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    // Not an empty 200: the head is never written for a stream that forwarded nothing.
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_not_streaming');

    const logs = db.repo.listLogs({});
    expect(logs.total).toBe(1);
    expect(logs.rows[0]).toMatchObject({
      status: 502,
      ok: false,
      errorCode: 'upstream_not_streaming',
    });
    const provider = db.repo.getProvider('empty')!;
    expect(provider.successCount).toBe(0);
    expect(provider.failureCount).toBe(1);
  });
});

/* ----------------------------------------------- P02 stalled upstream error body */

describe('P02 abort/timeout while reading an upstream error body', () => {
  /** 503 with a declared larger body that stalls after a prefix, so the error-body read hangs. */
  async function startStalledErrorUpstream(): Promise<MockUpstream> {
    return startUpstream((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"error":{"message":"busy');
      // Never finish: only an abort/timeout can end this body read.
    });
  }

  it('keeps the provider healthy on a client abort (499 client_aborted, no attempt row)', async () => {
    const stalled = await startStalledErrorUpstream();
    addProvider('p1', stalled.baseUrl, 1);
    db.repo.setSetting('provider_cooldown_ms', '60000');

    const controller = new AbortController();
    const pending = gatewayFetch(CHAT, { method: 'POST', body: chatBody(), signal: controller.signal });
    setTimeout(() => controller.abort(), 150);
    await pending.catch(() => undefined);

    const row = await waitFor(() => db.repo.listLogs({}).rows[0], 'the aborted request log row');
    expect(row.status).toBe(499);
    expect(row.ok).toBe(false);
    expect(row.errorCode).toBe('client_aborted');
    // P02: the client abort must not be recorded as an upstream attempt failure.
    expect(db.repo.listAttempts(row.id)).toHaveLength(0);
    const provider = db.repo.getProvider('p1')!;
    expect(provider.failureCount).toBe(0);
    expect(provider.cooldownUntil).toBeNull();
    expect(provider.status).not.toBe('cooldown');
  });

  it('aggregates 504 upstream_timeout when the deadline fires during the error-body read', async () => {
    const stalled = await startStalledErrorUpstream();
    addProvider('p1', stalled.baseUrl, 1);
    db.repo.setSetting('request_timeout_ms', '1000');
    db.repo.setSetting('provider_cooldown_ms', '60000');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(504);
    expect(response.headers.get('x-opencode-router-provider')).toBe('p1');
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_timeout');

    const logs = db.repo.listLogs({});
    expect(logs.total).toBe(1);
    const row = logs.rows[0]!;
    expect(row).toMatchObject({ providerId: 'p1', status: 504, ok: false, errorCode: 'upstream_timeout' });
    const attempts = db.repo.listAttempts(row.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ status: null, ok: false, errorCode: 'upstream_timeout' });
    const provider = db.repo.getProvider('p1')!;
    expect(provider.failureCount).toBe(1);
    expect(provider.cooldownUntil).not.toBeNull();
  });
});

/* ------------------------------------------------ P11 model allowlist filtering */

describe('P11 /v1/models honors the API key allowlist', () => {
  it('lists only the allowed models for a restricted key (OpenAI and Anthropic shapes)', async () => {
    db.repo.upsertModel({ id: 'test/a', name: 'A' });
    db.repo.upsertModel({ id: 'test/b', name: 'B' });
    db.repo.upsertModel({ id: 'test/disabled', name: 'D', enabled: false });
    const restricted = db.repo.createApiKey('restricted', { allowedModels: ['test/a'] }).plaintext;

    const openai = await gatewayFetch('/v1/models', {}, restricted);
    expect(openai.status).toBe(200);
    const openaiBody = (await openai.json()) as { object?: string; data?: Array<{ id: string }> };
    expect(openaiBody.object).toBe('list');
    expect(openaiBody.data!.map((model) => model.id)).toEqual(['test/a']);

    const anthropic = await gatewayFetch('/v1/models', { headers: { 'anthropic-version': '2023-06-01' } }, restricted);
    expect(anthropic.status).toBe(200);
    const anthropicBody = (await anthropic.json()) as {
      data?: Array<{ id: string }>;
      first_id?: string | null;
      last_id?: string | null;
    };
    expect(anthropicBody.data!.map((model) => model.id)).toEqual(['test/a']);
    expect(anthropicBody.first_id).toBe('test/a');
    expect(anthropicBody.last_id).toBe('test/a');

    // One request_logs row per request, for a filtered list included.
    expect(db.repo.listLogs({}).total).toBe(2);
  });

  it('answers 404 model_not_found (never 403) for a single forbidden model id', async () => {
    db.repo.upsertModel({ id: 'test/a', name: 'A' });
    db.repo.upsertModel({ id: 'test/b', name: 'B' });
    const restricted = db.repo.createApiKey('restricted', { allowedModels: ['test/a'] }).plaintext;

    const forbidden = await gatewayFetch('/v1/models/test/b', {}, restricted);
    expect(forbidden.status).toBe(404);
    const forbiddenBody = (await forbidden.json()) as { error?: { code?: string; type?: string } };
    expect(forbiddenBody.error?.code).toBe('model_not_found');

    const allowed = await gatewayFetch('/v1/models/test/a', {}, restricted);
    expect(allowed.status).toBe(200);
    expect(((await allowed.json()) as { id?: string }).id).toBe('test/a');

    expect(db.repo.listLogs({}).total).toBe(2);
  });

  it('keeps listing every enabled model when the key allowlist is empty', async () => {
    db.repo.upsertModel({ id: 'test/a', name: 'A' });
    db.repo.upsertModel({ id: 'test/disabled', name: 'D', enabled: false });

    const response = await gatewayFetch('/v1/models');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data?: Array<{ id: string }> };
    expect(body.data!.map((model) => model.id).sort()).toEqual(['test/a', 'test/model']);
    expect(db.repo.listLogs({}).total).toBe(1);
  });
});

/* ------------------------------------- P12(1) Fastify internal code masking */

describe('P12(1) FST_ERR_* masking on /v1/*', () => {
  it('masks the unsupported media type as invalid_request with a generic message', async () => {
    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      headers: { 'content-type': 'application/xml' },
      body: '<root/>',
    });
    expect(response.status).toBe(415);
    const text = await response.text();
    expect(text).not.toContain('FST_ERR');
    const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe('invalid_request');
    expect(body.error?.message).toBe('Invalid request');

    // The framework rejection still writes exactly one request_logs row.
    const logs = db.repo.listLogs({});
    expect(logs.total).toBe(1);
    expect(logs.rows[0]).toMatchObject({ status: 415, ok: false, errorCode: 'invalid_request' });
  });
});