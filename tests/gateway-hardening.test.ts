import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getActiveRequests, type AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import { finishModelsRequest } from '../src/gateway/models-route.js';
import { MAX_RETRY_AFTER_MS } from '../src/gateway/proxy.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';

interface MockRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

interface MockUpstream {
  baseUrl: string;
  port: number;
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
    port,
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

function jsonResponse(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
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
let port: number;
let apiKey: string;
/** A-03: counter samples taken by a root onSend hook while each request is in flight. */
const activeSamples: number[] = [];

function config() {
  return testConfig(db.dataDir);
}

async function buildApp(): Promise<void> {
  const cfg = config();
  app = Fastify({ logger: false, bodyLimit: cfg.bodyLimit });
  // Registered on the root before the encapsulated gateway scope so the hook is
  // inherited by it and samples the counter while the request is still in flight.
  app.addHook('preHandler', (_request, _reply, done) => {
    activeSamples.push(getActiveRequests());
    done();
  });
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
  port = (app.server.address() as AddressInfo).port;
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

beforeEach(async () => {
  db = createTestDb('okr-hardening-');
  db.repo.upsertModel({ id: 'test/model', name: 'Test Model' });
  apiKey = db.repo.createApiKey('tests').plaintext;
  db.repo.setSetting('rotation_strategy', 'priority');
  activeSamples.length = 0;
  await buildApp();
});

afterEach(async () => {
  await app.close();
  // A-03: every request must release the shared counter, otherwise later tests lie.
  await waitFor(() => getActiveRequests() === 0, 'active request counter released');
  db.cleanup();
  for (const upstream of upstreams.splice(0)) await upstream.close();
});

describe('A-01 bounded Retry-After', () => {
  it('A-01: clamps a numeric Retry-After above one hour before writing the cooldown', async () => {
    const upstream = await startUpstream((_req, res) => {
      jsonResponse(res, 429, { error: { message: 'slow down' } }, { 'retry-after': '31536000' });
    });
    addProvider('p1', upstream.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(429);

    const provider = db.repo.getProvider('p1');
    expect(provider?.cooldownUntil).not.toBeNull();
    const remaining = provider!.cooldownUntil! - Date.now();
    expect(remaining).toBeLessThanOrEqual(MAX_RETRY_AFTER_MS + 2_000);
    expect(remaining).toBeGreaterThan(MAX_RETRY_AFTER_MS - 5_000);
  });

  it('A-01: clamps an HTTP-date Retry-After above one hour before writing the cooldown', async () => {
    const farFuture = new Date(Date.now() + 10 * 365 * 24 * 3600 * 1000).toUTCString();
    const upstream = await startUpstream((_req, res) => {
      jsonResponse(res, 429, { error: { message: 'slow down' } }, { 'retry-after': farFuture });
    });
    addProvider('p1', upstream.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(429);

    const remaining = db.repo.getProvider('p1')!.cooldownUntil! - Date.now();
    expect(remaining).toBeLessThanOrEqual(MAX_RETRY_AFTER_MS + 2_000);
    expect(remaining).toBeGreaterThan(MAX_RETRY_AFTER_MS - 5_000);
  });
});

describe('A-02 failed-attempt provider attribution', () => {
  it('A-02: attributes the aggregated failure and all router headers to the last provider', async () => {
    // Loopback port 1 refuses immediately: two "dead" providers with real attempts.
    addProvider('dead-a', 'http://127.0.0.1:1/v1', 1);
    addProvider('dead-b', 'http://127.0.0.1:1/v1', 2);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('all_providers_failed');

    expect(response.headers.get('x-opencode-router-provider')).toBe('dead-b');
    expect(response.headers.get('x-opencode-router-name')).toBe('dead-b');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(response.headers.get('x-opencode-router-request-id')).toBeTruthy();

    const logs = db.repo.listLogs({}).rows;
    expect(logs).toHaveLength(1);
    expect(logs[0]!.providerId).toBe('dead-b');
    expect(logs[0]!.providerName).toBe('dead-b');
    expect(logs[0]!.attempts).toBe(2);
    expect(db.repo.listAttempts(logs[0]!.id)).toHaveLength(2);
  });
});

describe('A-03 active request accounting', () => {
  it('A-03: counts a slow proxied request and a models request, then returns to zero', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upstream = await startUpstream(async (_req, res) => {
      await gate;
      jsonResponse(res, 200, { id: 'x', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    });
    addProvider('p-slow', upstream.baseUrl, 1);

    expect(getActiveRequests()).toBe(0);
    const pending = gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    await waitFor(() => getActiveRequests() === 1, 'in-flight proxied request counted');
    release();
    const response = await pending;
    expect(response.status).toBe(200);
    await response.json();
    await waitFor(() => getActiveRequests() === 0, 'completed proxied request released');

    // Models reads are counted too: the preHandler sample proves the counter was held
    // held while the models handler produced its payload, and it is 0 afterwards.
    activeSamples.length = 0;
    const models = await gatewayFetch('/v1/models');
    expect(models.status).toBe(200);
    await models.json();
    expect(activeSamples).toContain(1);
    expect(getActiveRequests()).toBe(0);
  });
});

describe('A-04 single normalization decision', () => {
  it('A-04: forwards an untouched body byte-for-byte and a changed body as normalized JSON', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'x' }));
    addProvider('p1', upstream.baseUrl, 1);

    const untouched = Buffer.from('{ "model" : "test/model" ,  "messages" : [ ] }');
    const first = await gatewayFetch(CHAT, { method: 'POST', body: untouched.toString('utf8') });
    expect(first.status).toBe(200);
    await first.json();
    expect(upstream.requests[0]!.body.equals(untouched)).toBe(true);

    // A padded model id is rewritten, so the normalized object (not the raw bytes) is sent.
    const padded = Buffer.from('{ "model" : " test/model " ,  "messages" : [ ] }');
    const second = await gatewayFetch(CHAT, { method: 'POST', body: padded.toString('utf8') });
    expect(second.status).toBe(200);
    await second.json();
    const forwarded = upstream.requests[1]!.body;
    expect(forwarded.equals(padded)).toBe(false);
    expect(JSON.parse(forwarded.toString('utf8'))).toEqual({ model: 'test/model', messages: [] });
  });
});

describe('A-05 bounded and scrubbed upstream error text', () => {
  it('A-05: clamps, scrubs and validates errors from a 200 kB upstream body', async () => {
    const secret = 'sk-live-super-secret-value';
    const huge = `${secret} ${'x'.repeat(200_000)}`;
    const upstream = await startUpstream((_req, res) => {
      jsonResponse(res, 500, { type: 'error', error: { type: 'mystery_type', message: huge, code: 'boom' } });
    });
    addProvider('p1', upstream.baseUrl, 1, secret);
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text).not.toContain(secret);
    expect(text).not.toContain('x'.repeat(600));
    expect(text).toContain('[redacted]');
    const body = JSON.parse(text) as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe('api_error');
    expect(body.error?.message?.length).toBeLessThanOrEqual(500);

    const log = db.repo.listLogs({}).rows[0]!;
    expect(log.errorMessage!.length).toBeLessThanOrEqual(500);
    expect(log.errorMessage).not.toContain(secret);
    expect(db.repo.getProvider('p1')!.lastError).not.toContain(secret);
    expect(db.repo.getProvider('p1')!.lastError).toContain('[redacted]');
  });
});

describe('A-06 non-stream response ceiling', () => {
  it('A-06: fails with 502 upstream_response_too_large when the cap is below the body size', async () => {
    const payload = { id: 'big', pad: 'x'.repeat(4_096) };
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, payload));
    addProvider('p1', upstream.baseUrl, 1);

    const unlimited = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(unlimited.status).toBe(200);
    expect(((await unlimited.json()) as { pad: string }).pad).toHaveLength(4_096);

    db.repo.setSetting('upstream_response_max_bytes', '1024');
    const capped = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(capped.status).toBe(502);
    const body = (await capped.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_response_too_large');
    const cappedLog = db.repo.listLogs({}).rows.find((row) => row.errorCode === 'upstream_response_too_large');
    expect(cappedLog).toBeDefined();
    expect(cappedLog!.status).toBe(502);
  });

  it('A-06: decodes a buffered upstream body exactly once', async () => {
    const payload = { id: 'x'.repeat(4_093) };
    const serialized = Buffer.from(JSON.stringify(payload));
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, payload));
    addProvider('p1', upstream.baseUrl, 1);

    const spy = vi.spyOn(Buffer.prototype, 'toString');
    try {
      const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
      expect(response.status).toBe(200);
      await response.json();
      const decodes = (spy.mock.contexts as unknown[]).filter(
        (context) => Buffer.isBuffer(context) && context.byteLength === serialized.byteLength,
      ).length;
      expect(decodes).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('A-07 SSE frame boundaries', () => {
  it('A-07: forwards a frame terminated with a mixed line ending without waiting for an idle timeout', async () => {
    await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"id":"a"}\r\n\n');
      // Keep the connection open: only the boundary scanner can release this frame.
    });
    const upstream = upstreams[upstreams.length - 1]!;
    addProvider('p1', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: chatBody({ stream: true }),
      headers: { accept: 'text/event-stream' },
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const collected = await Promise.race([
      (async () => {
        let text = '';
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) return text;
          text += decoder.decode(chunk.value, { stream: true });
          if (text.includes('{"id":"a"}')) return text;
        }
      })(),
      new Promise<string>((resolve) => setTimeout(() => resolve(''), 3_000)),
    ]);
    await reader.cancel().catch(() => undefined);
    expect(collected).toContain('{"id":"a"}');
  });
});

describe('A-08 query-string forwarding', () => {
  it('A-08: forwards the client query string on the proxied surfaces', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'x' }));
    addProvider('p1', upstream.baseUrl, 1);

    const chat = await gatewayFetch(`${CHAT}?beta=true`, { method: 'POST', body: chatBody() });
    expect(chat.status).toBe(200);
    expect(upstream.requests[0]!.url).toBe('/v1/chat/completions?beta=true');

    const messages = await gatewayFetch('/v1/messages?version=2025-01-01', {
      method: 'POST',
      body: JSON.stringify({
        model: 'test/model',
        max_tokens: 8,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    });
    expect(messages.status).toBe(200);
    expect(upstream.requests[1]!.url).toBe('/v1/messages?version=2025-01-01');
  });
});

describe('A-09 forwarded client headers', () => {
  it('A-09: forwards provider-identity headers and never client credentials or host', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'x' }));
    addProvider('p1', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: chatBody(),
      headers: {
        'openai-organization': 'org-123',
        'openai-project': 'proj-456',
        'http-referer': 'https://app.example/',
        'x-title': 'My App',
        // The client's own gateway credential must never be relayed upstream.
        'x-api-key': apiKey,
      },
    });
    expect(response.status).toBe(200);
    const headers = upstream.requests[0]!.headers;
    expect(headers['openai-organization']).toBe('org-123');
    expect(headers['openai-project']).toBe('proj-456');
    expect(headers['http-referer']).toBe('https://app.example/');
    expect(headers['x-title']).toBe('My App');
    // Router credentials always win; the gateway client key never reaches the provider.
    expect(headers['authorization']).toBe('Bearer sk-provider');
    expect(headers['x-api-key']).toBe('sk-provider');
    expect(headers['x-api-key']).not.toBe(apiKey);
    expect(headers['host']).toBe(`127.0.0.1:${upstream.port}`);
  });
});

describe('A-11 payload too large mapping', () => {
  it('A-11: answers 413 payload_too_large without leaking the Fastify internal code', async () => {
    addProvider('p1', 'http://127.0.0.1:1/v1', 1);
    const oversized = JSON.stringify({ model: 'test/model', pad: 'x'.repeat(4_096) });

    const response = await gatewayFetch(CHAT, { method: 'POST', body: oversized });
    expect(response.status).toBe(413);
    const text = await response.text();
    expect(text).not.toContain('FST_ERR');
    const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe('payload_too_large');
    expect(body.error?.message).toContain(String(ctx.config.bodyLimit));
    expect(db.repo.listLogs({}).total).toBe(1);
  });
});

describe('A-12 models helper status', () => {
  it('A-12: applies a non-200 status passed to finishModelsRequest', async () => {
    const probe = Fastify({ logger: false });
    probe.get('/probe', async (request, reply) => {
      request.gateway = {
        requestId: 'probe-request',
        startedAt: Date.now(),
        key: null,
        logged: false,
        rawBody: null,
      };
      finishModelsRequest(ctx, request, reply, { status: 201, ok: true, model: null });
      await reply.send({ object: 'list', data: [] });
    });
    const response = await probe.inject({ method: 'GET', url: '/probe' });
    await probe.close();
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ object: 'list', data: [] });
    expect(response.headers['x-opencode-router-request-id']).toBe('probe-request');
  });
});

describe('A-13 method not allowed', () => {
  it('A-13: answers 405 with Allow on known paths and 404 unknown_endpoint elsewhere', async () => {
    addProvider('p1', 'http://127.0.0.1:1/v1', 1);

    const put = await gatewayFetch(CHAT, { method: 'PUT', body: chatBody() });
    expect(put.status).toBe(405);
    expect(put.headers.get('allow')).toBe('POST');
    expect(((await put.json()) as { error?: { code?: string } }).error?.code).toBe('method_not_allowed');

    const options = await gatewayFetch(CHAT, { method: 'OPTIONS' });
    expect(options.status).toBe(405);
    expect(options.headers.get('allow')).toBe('POST');

    const unknown = await gatewayFetch('/v1/nope');
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error?: { code?: string } }).error?.code).toBe('unknown_endpoint');

    // Exactly one log row per client request, method failures included.
    expect(db.repo.listLogs({}).total).toBe(3);
  });
});

describe('A-14 all-5xx failover', () => {
  it('A-14: fails over to the next provider on an upstream 501', async () => {
    const bad = await startUpstream((_req, res) => {
      jsonResponse(res, 501, { error: { message: 'not implemented' } });
    });
    const good = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'ok' }));
    addProvider('bad', bad.baseUrl, 1);
    addProvider('good', good.baseUrl, 2);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { id: string }).id).toBe('ok');
    expect(response.headers.get('x-opencode-router-provider')).toBe('good');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');

    const log = db.repo.listLogs({}).rows[0]!;
    expect(log.attempts).toBe(2);
    const attempts = db.repo.listAttempts(log.id).sort((a, b) => a.attempt - b.attempt);
    expect(attempts.map((attempt) => attempt.status)).toEqual([501, 200]);
  });
});

describe('A1 client abort during a buffered body read', () => {
  it('A1: keeps the provider healthy and logs 499 client_aborted', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '400' });
      res.write('{"partial":');
      // Keep the body open: only the client abort can end this exchange.
    });
    addProvider('p1', upstream.baseUrl, 1);
    db.repo.setSetting('provider_cooldown_ms', '60000');

    const controller = new AbortController();
    const pending = gatewayFetch(CHAT, { method: 'POST', body: chatBody(), signal: controller.signal });
    setTimeout(() => controller.abort(), 150);
    await pending.catch(() => undefined);

    const row = await waitFor(() => db.repo.listLogs({}).rows[0], 'the aborted request log row');
    expect(row.status).toBe(499);
    expect(row.ok).toBe(false);
    expect(row.errorCode).toBe('client_aborted');

    const provider = db.repo.getProvider('p1')!;
    expect(provider.status).not.toBe('cooldown');
    expect(provider.failureCount).toBe(0);
    expect(provider.cooldownUntil).toBeNull();
    expect(db.repo.listAttempts(row.id)).toHaveLength(0);
  });
});

describe('A2 buffered response cap is enforced while reading', () => {
  it('A2: aborts a chunked oversized body early with 502 upstream_response_too_large', async () => {
    let written = 0;
    let closed = false;
    const upstream = await startUpstream((_req, res) => {
      // No content-length: the declared-size fast path cannot catch this one.
      res.writeHead(200, { 'content-type': 'application/json' });
      res.on('close', () => {
        closed = true;
      });
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      const pump = (): void => {
        if (res.destroyed || res.writableEnded) return;
        res.write(chunk);
        written += chunk.length;
        setTimeout(pump, 1);
      };
      pump();
    });
    addProvider('p1', upstream.baseUrl, 1);
    db.repo.setSetting('upstream_response_max_bytes', '1024');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_response_too_large');

    const deadline = Date.now() + 3_000;
    while (!closed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closed).toBe(true);
    expect(written).toBeLessThan(2 * 1024 * 1024);

    const row = db.repo.listLogs({}).rows[0]!;
    expect(row.errorCode).toBe('upstream_response_too_large');
    expect(row.status).toBe(502);
  });

  it('A2: an accepted body under the cap stays byte-identical', async () => {
    const payload = { id: 'x', nested: { 'ключ': 'значение' }, list: [1, 2, 3] };
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, payload));
    addProvider('p1', upstream.baseUrl, 1);
    db.repo.setSetting('upstream_response_max_bytes', '1024');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(JSON.stringify(payload));
  });
});

describe('A3 upstream error-body cap', () => {
  it('A3: truncates a huge chunked error body and keeps the mapped message bounded', async () => {
    let written = 0;
    let closed = false;
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.on('close', () => {
        closed = true;
      });
      const chunk = Buffer.alloc(64 * 1024, 0x62);
      const pump = (): void => {
        if (res.destroyed || res.writableEnded) return;
        res.write(chunk);
        written += chunk.length;
        setTimeout(pump, 1);
      };
      pump();
    });
    addProvider('p1', upstream.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');
    db.repo.setSetting('upstream_response_max_bytes', '1024');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(text.length).toBeLessThan(2_000);
    const body = JSON.parse(text) as { error?: { message?: string } };
    expect(body.error?.message?.length).toBeLessThanOrEqual(500);

    const deadline = Date.now() + 3_000;
    while (!closed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closed).toBe(true);
    expect(written).toBeLessThan(2 * 1024 * 1024);

    const row = db.repo.listLogs({}).rows[0]!;
    expect(row.errorMessage!.length).toBeLessThanOrEqual(500);
  });
});

describe('A5 bounded error messages in the log row', () => {
  it('A5: a huge unknown-endpoint query string lands clamped and without the query', async () => {
    const marker = `SECRETMARKER${'q'.repeat(14_000)}`;
    const response = await gatewayFetch(`/v1/nope?token=${marker}`, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe('unknown_endpoint');
    expect(body.error?.message?.length).toBeLessThanOrEqual(500);
    expect(body.error?.message).not.toContain('SECRETMARKER');

    const logs = db.repo.listLogs({});
    expect(logs.total).toBe(1);
    expect(logs.rows[0]!.errorMessage!.length).toBeLessThanOrEqual(500);
    expect(logs.rows[0]!.errorMessage).not.toContain('SECRETMARKER');
  });

  it('A5: clamps and control-strips a message that reaches recordRequestLog', async () => {
    const upstream = await startUpstream((_req, res) => {
      // A 200 kB body of control characters: `upstreamErrorFrom` clamps, but the
      // choke point in `recordRequestLog` must hold even if a producer forgets.
      jsonResponse(res, 500, { error: { message: `\u0001${'z'.repeat(200_000)}` } });
    });
    addProvider('p1', upstream.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(500);
    await response.text();

    const row = db.repo.listLogs({}).rows[0]!;
    expect(row.errorMessage!.length).toBeLessThanOrEqual(500);
    expect(row.errorMessage).not.toContain('\u0001');
  });
});

describe('A6 bodyless streaming negotiation', () => {
  it('A6: 204 + text/event-stream is a retryable 502 upstream_not_streaming', async () => {
    const empty = await startUpstream((_req, res) => {
      res.writeHead(204, { 'content-type': 'text/event-stream' });
      res.end();
    });
    addProvider('empty', empty.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_not_streaming');

    const row = db.repo.listLogs({}).rows[0]!;
    expect(row.ok).toBe(false);
    expect(row.status).toBe(502);
    expect(row.errorCode).toBe('upstream_not_streaming');
    expect(db.repo.getProvider('empty')!.successCount).toBe(0);
    expect(db.repo.getProvider('empty')!.failureCount).toBe(1);
  });

  it('A6: fails over to a provider that streams properly', async () => {
    const empty = await startUpstream((_req, res) => {
      res.writeHead(204, { 'content-type': 'text/event-stream' });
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
  });
});

describe('A7 security headers on hijacked replies', () => {
  const expected = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
  };

  it('A7: a buffered proxied response carries the static header policy', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { id: 'ok' }));
    addProvider('p1', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    await response.text();
    for (const [name, value] of Object.entries(expected)) expect(response.headers.get(name)).toBe(value);
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
  });

  it('A7: a streamed proxied response carries the static header policy', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"id":"ok"}\n\n');
      res.end();
    });
    addProvider('p1', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody({ stream: true }) });
    expect(response.status).toBe(200);
    await response.text();
    for (const [name, value] of Object.entries(expected)) expect(response.headers.get(name)).toBe(value);
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'");
  });
});