import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import { learnedModelOwner, resetModelAffinity } from '../src/gateway/proxy.js';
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

type MockHandler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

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
      handler(req, res, body);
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

function sseResponse(res: ServerResponse, chunks: string | string[], delayMs = 0): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  const list = Array.isArray(chunks) ? chunks : [chunks];
  let index = 0;
  const pump = (): void => {
    if (index >= list.length) {
      res.end();
      return;
    }
    res.write(list[index]!);
    index += 1;
    setTimeout(pump, delayMs);
  };
  pump();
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
let events: EventBus;
let origin: string;
let apiKey: string;

async function buildApp(): Promise<void> {
  events = new EventBus();
  app = Fastify({ logger: false });
  ctx = {
    config: testConfig(db.dataDir),
    db: db.handle,
    repo: db.repo,
    events,
    logger: app.log,
    startedAt: Date.now(),
  };
  await registerGatewayRoutes(app, ctx);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
}

function addProvider(id: string, baseUrl: string, priority: number, key = 'sk-provider'): void {
  db.repo.createProvider({ id, name: id, baseUrl, apiKey: key, priority });
}

function gatewayFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${apiKey}`);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${origin}${path}`, { ...init, headers });
}

const chatBody = (patch: Record<string, unknown> = {}): string =>
  JSON.stringify({ model: 'test/model', messages: [{ role: 'user', content: 'ping' }], ...patch });

const CHAT = '/v1/chat/completions';

function logs() {
  return db.repo.listLogs({ limit: 50 }).rows;
}

beforeEach(async () => {
  db = createTestDb('okr-negotiation-');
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

/* ------------------------------------------------------------------------- G1 */

describe('stream/content-type negotiation (G1)', () => {
  it('G1: rejects a JSON 200 on the stream surface with a retryable 502', async () => {
    const json = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'aggregated' }));
    addProvider('json', json.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_not_streaming');

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = logs().find((entry) => entry.id === requestId)!;
    expect(row).toMatchObject({ status: 502, ok: false, errorCode: 'upstream_not_streaming' });
    expect(db.repo.getProvider('json')?.failureCount).toBe(1);
    expect(db.repo.getProvider('json')?.cooldownUntil).not.toBeNull();
    expect(db.repo.listAttempts(requestId)).toHaveLength(1);
  });

  it('G1: fails over to a provider that actually streams', async () => {
    const json = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'aggregated' }));
    const sse = await startUpstream((_req, res) => sseResponse(res, 'data: {"id":"streamed"}\n\n'));
    addProvider('json', json.baseUrl, 1);
    addProvider('sse', sse.baseUrl, 2);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(response.headers.get('x-opencode-router-provider')).toBe('sse');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(await response.text()).toBe('data: {"id":"streamed"}\n\n');

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = logs().find((entry) => entry.id === requestId)!;
    expect(row).toMatchObject({ providerId: 'sse', ok: true, status: 200, attempts: 2 });
    const attempts = db.repo.listAttempts(requestId).sort((a, b) => a.attempt - b.attempt);
    expect(attempts.map((attempt) => [attempt.providerId, attempt.ok])).toEqual([
      ['json', false],
      ['sse', true],
    ]);
  });

  it('G1: rejects an SSE 200 on the JSON surface with a retryable 502', async () => {
    const sse = await startUpstream((_req, res) => sseResponse(res, 'data: {"id":"streamed"}\n\n'));
    addProvider('sse', sse.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_unexpected_stream');
  });

  it('G1: forwards valid SSE frames byte-for-byte', async () => {
    const frames = Buffer.from(
      'event: message\r\ndata: {"id":"x","choices":[]}\r\n\r\ndata: [DONE]\n\n',
      'utf8',
    );
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frames);
    });
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    expect(response.status).toBe(200);
    const received = Buffer.from(await response.arrayBuffer());
    expect(received.equals(frames)).toBe(true);
  });
});

/* ------------------------------------------------------------------------- G2 */

describe('deferred provider success and body-failure failover (G2)', () => {
  it('G2: fails over after a truncated 2xx body and records the provider failure', async () => {
    const broken = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"partial":');
      setTimeout(() => res.socket?.destroy(), 50);
    });
    const good = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'ok' }));
    addProvider('broken', broken.baseUrl, 1);
    addProvider('good', good.baseUrl, 2);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { id: string }).id).toBe('ok');
    expect(response.headers.get('x-opencode-router-provider')).toBe('good');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');

    const brokenRow = db.repo.getProvider('broken')!;
    expect(brokenRow.failureCount).toBe(1);
    expect(brokenRow.cooldownUntil).not.toBeNull();
    expect(brokenRow.cooldownUntil!).toBeGreaterThan(Date.now());
    expect(db.repo.getProvider('good')!.successCount).toBe(1);

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const log = logs().find((entry) => entry.id === requestId)!;
    expect(log).toMatchObject({ providerId: 'good', ok: true, status: 200, attempts: 2 });
    const attempts = db.repo.listAttempts(requestId).sort((a, b) => a.attempt - b.attempt);
    expect(attempts.map((attempt) => [attempt.attempt, attempt.ok, attempt.errorCode])).toEqual([
      [1, false, 'upstream_body_failed'],
      [2, true, null],
    ]);
  });

  it('G2: keeps the documented upstream_body_failed code when no provider can serve', async () => {
    const broken = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"partial":');
      setTimeout(() => res.socket?.destroy(), 50);
    });
    addProvider('broken', broken.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error?: { code?: string } }).error?.code).toBe('upstream_body_failed');
  });

  it('G2: fails over when a stream dies before the first frame', async () => {
    const broken = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // No frame is ever written, so nothing reached the client and failover is legal.
      setTimeout(() => res.socket?.destroy(), 30);
    });
    const good = await startUpstream((_req, res) => sseResponse(res, 'data: {"id":"ok"}\n\n'));
    addProvider('broken', broken.baseUrl, 1);
    addProvider('good', good.baseUrl, 2);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-provider')).toBe('good');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(await response.text()).toBe('data: {"id":"ok"}\n\n');
    expect(db.repo.getProvider('broken')!.failureCount).toBe(1);
  });
});

/* ------------------------------------------------------------------------- G5 */

describe('terminal invalid_provider_credentials (G5)', () => {
  it('G5: preserves the specific code when every attempt failed with it', async () => {
    addProvider('bad-a', 'http://127.0.0.1:1/v1', 1, 'sk-bad\u0001key');
    addProvider('bad-b', 'http://127.0.0.1:1/v1', 2, 'sk-bad\u0002key');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error?: { code?: string } }).error?.code).toBe(
      'invalid_provider_credentials',
    );
    // Still attributed to the last attempted provider.
    expect(response.headers.get('x-opencode-router-provider')).toBe('bad-b');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');
  });
});

/* ------------------------------------------------------------------------- G9 */

describe('provider event transitions (G9)', () => {
  it('G9: emits provider:update only when the provider state changes', async () => {
    let providerEvents = 0;
    events.on('provider:update', () => {
      providerEvents += 1;
    });
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'ok' }));
    addProvider('up', upstream.baseUrl, 1);

    for (let index = 0; index < 3; index += 1) {
      const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
      expect(response.status).toBe(200);
      await response.json();
    }
    // unknown -> ok on the first request, then nothing.
    expect(providerEvents).toBe(1);
    expect(db.repo.getProvider('up')?.successCount).toBe(3);
  });

  it('G9: does not re-emit a cooldown for an already cooling provider', async () => {
    let providerEvents = 0;
    events.on('provider:update', () => {
      providerEvents += 1;
    });
    const failing = await startUpstream((_req, res) => jsonResponse(res, 500, { error: { message: 'boom' } }));
    addProvider('failing', failing.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');
    db.repo.setSetting('provider_cooldown_ms', '60000');

    await gatewayFetch(CHAT, { method: 'POST', body: chatBody() }).then((response) => response.text());
    expect(providerEvents).toBe(1);

    // The provider is cooling; the fallback attempt still runs but the state is unchanged.
    await gatewayFetch(CHAT, { method: 'POST', body: chatBody() }).then((response) => response.text());
    expect(providerEvents).toBe(1);
    expect(failing.requests).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ G18 / G20 */

describe('count_tokens usage and body (G18)', () => {
  it('G18: strips stream and keeps the token count out of the logged usage', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { input_tokens: 42 }));
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch('/v1/messages/count_tokens', {
      method: 'POST',
      body: JSON.stringify({
        model: 'test/model',
        max_tokens: 8,
        stream: true,
        messages: [{ role: 'user', content: 'hello there' }],
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ input_tokens: 42 });

    const forwarded = JSON.parse(upstream.requests[0]!.body.toString('utf8')) as Record<string, unknown>;
    expect('stream' in forwarded).toBe(false);
    expect(forwarded.model).toBe('test/model');

    const rows = logs();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      surface: 'messages',
      ok: true,
      status: 200,
      stream: false,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
  });
});

describe('incremental frame buffering (G20)', () => {
  it('G20: reassembles a frame split across chunks and still parses its usage', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // The frame terminator arrives in a later chunk than the payload, so the gateway
      // must buffer the first chunk and find the boundary across them.
      res.write('data: {"usage":{"prompt_tokens":5,"completion_tokens":7}}');
      setTimeout(() => res.end('\n\n'), 25);
    });
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toBe('data: {"usage":{"prompt_tokens":5,"completion_tokens":7}}\n\n');

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = await waitFor(() => logs().find((entry) => entry.id === requestId), 'the usage log row');
    expect(row).toMatchObject({ ok: true, status: 200, inputTokens: 5, outputTokens: 7, totalTokens: 12 });
  });
});

/* ------------------------------------------------------------------------- G3 */

describe('synced-model routing (G3)', () => {
  // The learned affinity map is process-global state; keep it out of every other test.
  beforeEach(() => resetModelAffinity());

  it('G3: a synced model keeps pure rotation while every provider serves it', async () => {
    const other = await startUpstream((_req, res) => jsonResponse(res, 200, { provider: 'other' }));
    const owner = await startUpstream((_req, res) => jsonResponse(res, 200, { provider: 'owner' }));
    // Priority order picks `other` first: the sync-maintained owner must not pin the
    // model to the syncing provider (that would defeat round-robin entirely).
    addProvider('other', other.baseUrl, 1);
    addProvider('owner', owner.baseUrl, 2);
    db.repo.upsertModel({ id: 'test/model', name: 'Test Model', providerId: 'owner', source: 'sync' });

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-provider')).toBe('other');
    expect(((await response.json()) as { provider: string }).provider).toBe('other');
    expect(other.requests).toHaveLength(1);
    expect(owner.requests).toHaveLength(0);
    // A homogeneous catalog never observes a mismatch, so nothing is learned.
    expect(learnedModelOwner('test/model')).toBeNull();
  });

  it('G3: a non-owner 404 fails over to the owner and is remembered for the next request', async () => {
    const other = await startUpstream((_req, res) => {
      jsonResponse(res, 404, { error: { message: 'model not found', code: 'model_not_found' } });
    });
    const owner = await startUpstream((_req, res) => jsonResponse(res, 200, { provider: 'owner' }));
    addProvider('other', other.baseUrl, 1);
    addProvider('owner', owner.baseUrl, 2);
    db.repo.upsertModel({ id: 'test/model', name: 'Test Model', providerId: 'owner', source: 'sync' });

    const first = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(first.status).toBe(200);
    expect(first.headers.get('x-opencode-router-provider')).toBe('owner');
    expect(first.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(((await first.json()) as { provider: string }).provider).toBe('owner');
    // The provider that simply does not serve the model is healthy: no cooldown.
    expect(db.repo.getProvider('other')!.cooldownUntil).toBeNull();
    expect(learnedModelOwner('test/model')).toBe('owner');

    const second = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(second.status).toBe(200);
    await second.json();
    expect(second.headers.get('x-opencode-router-provider')).toBe('owner');
    expect(second.headers.get('x-opencode-router-attempts')).toBe('1');
    expect(other.requests).toHaveLength(1);
    expect(owner.requests).toHaveLength(2);
  });

  it('G3: a manual model keeps the pure rotation', async () => {
    const other = await startUpstream((_req, res) => jsonResponse(res, 200, { provider: 'other' }));
    const owner = await startUpstream((_req, res) => jsonResponse(res, 200, { provider: 'owner' }));
    addProvider('other', other.baseUrl, 1);
    addProvider('owner', owner.baseUrl, 2);
    // A manual row may still carry a provider id; it must not pin routing.
    db.repo.upsertModel({ id: 'test/model', name: 'Test Model', providerId: 'owner', source: 'manual' });

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-provider')).toBe('other');
    expect(other.requests).toHaveLength(1);
    expect(owner.requests).toHaveLength(0);
  });
});