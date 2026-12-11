import { connect } from 'node:net';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import { SSE_MAX_FRAME_BYTES } from '../src/gateway/proxy.js';
import type { AppConfig } from '../src/config.js';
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

const upstreams: MockUpstream[] = [];

type MockHandler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void;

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

export function jsonResponse(res: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}): void {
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

function logsFor(db: TestDb, requestId: string) {
  return db.repo.listLogs({ limit: 50 }).rows.filter((row) => row.id === requestId);
}

let db: TestDb;
let app: FastifyInstance;
let ctx: AppContext;
let origin: string;
let apiKey: string;

function config(): AppConfig {
  return testConfig(db.dataDir);
}

async function buildApp(events = new EventBus()): Promise<void> {
  app = Fastify({ logger: false });
  ctx = {
    config: config(),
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

function addProvider(id: string, baseUrl: string, priority: number): void {
  db.repo.createProvider({ id, name: id, baseUrl, apiKey: 'sk-provider', priority });
}

function gatewayFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has('authorization')) headers.set('authorization', `Bearer ${apiKey}`);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${origin}${path}`, { ...init, headers });
}

const chatBody = (model = 'test/model'): string =>
  JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] });

const CHAT = '/v1/chat/completions';

beforeEach(async () => {
  db = createTestDb('okr-gateway-');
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

/* --------------------------------------------------------------- GW-04 auth */

describe('unknown /v1/* paths (GW-04)', () => {
  it('requires a gateway API key and logs the rejection', async () => {
    const response = await fetch(`${origin}/v1/nope`, { method: 'POST' });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('missing_api_key');
    expect(db.repo.listLogs({}).total).toBe(1);
  });

  it('answers an authenticated unknown path with the surface-shaped 404 and exactly one row', async () => {
    const response = await gatewayFetch('/v1/nope', { method: 'POST', body: chatBody() });
    expect(response.status).toBe(404);
    expect(response.headers.get('x-opencode-router-request-id')).toBeTruthy();
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('unknown_endpoint');

    const logs = db.repo.listLogs({});
    expect(logs.total).toBe(1);
    expect(logs.rows[0]!.errorCode).toBe('unknown_endpoint');
    expect(logs.rows[0]!.status).toBe(404);
    expect(logs.rows[0]!.keyId).not.toBeNull();
  });

  it('shapes the anthropic 404 for unknown /v1/messages paths', async () => {
    const response = await gatewayFetch('/v1/messages/nope', { method: 'POST', body: chatBody() });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { type?: string };
    expect(body.type).toBe('error');
    expect(db.repo.listLogs({}).total).toBe(1);
  });

  it('rejects a non-Bearer Authorization scheme (GW-13)', async () => {
    const response = await fetch(`${origin}/v1/nope`, {
      method: 'POST',
      headers: { authorization: 'Basic b2tyLXNlY3JldA==' },
    });
    expect(response.status).toBe(401);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('missing_api_key');

    // x-api-key keeps working.
    const ok = await fetch(`${origin}/v1/nope`, { method: 'POST', headers: { 'x-api-key': apiKey } });
    expect(ok.status).toBe(404);
  });

  it('keeps the real routes ahead of the catch-all', async () => {
    const response = await gatewayFetch('/v1/models');
    expect(response.status).toBe(200);
    const body = (await response.json()) as { object?: string; data?: unknown[] };
    expect(body.object).toBe('list');
    expect(Array.isArray(body.data)).toBe(true);
    expect(db.repo.listLogs({}).total).toBe(1);
  });
});

/* ------------------------------------------------------- GW-01 / GW-02 failover */

describe('timeout failover (GW-01/GW-02)', () => {
  it('fails over to a healthy provider, logs the attempt and cools the slow one down', async () => {
    const slow = await startUpstream(() => {
      /* never responds */
    });
    const fast = await startUpstream((_req, res) => jsonResponse(res, 200, { provider: 'fast' }));
    addProvider('slow', slow.baseUrl, 1);
    addProvider('fast', fast.baseUrl, 2);
    db.repo.setSetting('request_timeout_ms', '1000');
    db.repo.setSetting('provider_cooldown_ms', '60000');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-provider')).toBe('fast');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(await response.json()).toEqual({ provider: 'fast' });

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const attempts = db.repo.listAttempts(requestId);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ providerId: 'slow', ok: false, status: null, errorCode: 'upstream_timeout' });
    expect(attempts[1]).toMatchObject({ providerId: 'fast', ok: true, status: 200 });

    const slowRow = db.repo.getProvider('slow')!;
    expect(slowRow.cooldownUntil).not.toBeNull();
    expect(slowRow.cooldownUntil!).toBeGreaterThan(Date.now());
    expect(slowRow.failureCount).toBe(1);

    const logs = logsFor(db, requestId);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ providerId: 'fast', ok: true, status: 200, attempts: 2 });
  });

  it('aggregates a 504 with provider attribution when every provider times out', async () => {
    const slow = await startUpstream(() => {
      /* never responds */
    });
    addProvider('slow', slow.baseUrl, 1);
    db.repo.setSetting('request_timeout_ms', '1000');

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(504);
    expect(response.headers.get('x-opencode-router-provider')).toBe('slow');
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_timeout');

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const logs = logsFor(db, requestId);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ providerId: 'slow', ok: false, status: 504, errorCode: 'upstream_timeout' });
  });
});

/* ------------------------------------------------------------------- GW-03 */

describe('2xx body-read failure (GW-03)', () => {
  it('answers 502 instead of echoing the upstream 200', async () => {
    const broken = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '200' });
      res.write('{"partial":');
      // Destroy only after the headers/partial body reached the gateway, so this
      // exercises the body-read path and not a connection-level failure.
      setTimeout(() => res.socket?.destroy(), 50);
    });
    addProvider('broken', broken.baseUrl, 1);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(502);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('upstream_body_failed');

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    expect(logsFor(db, requestId)[0]).toMatchObject({ status: 502, errorCode: 'upstream_body_failed' });
  });
});

/* ----------------------------------------------------------- GW-05 SSE limits */

describe('SSE frame cap and idle timeout (GW-05)', () => {
  it('aborts and logs upstream_frame_too_large when a partial frame grows past the cap', async () => {
    const noisy = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      res.write('x'.repeat(SSE_MAX_FRAME_BYTES + 4_096));
      // never terminates the frame
    });
    addProvider('noisy', noisy.baseUrl, 1);

    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'x' }] }),
    });
    expect(response.status).toBe(200);
    const requestId = response.headers.get('x-opencode-router-request-id')!;
    await response.text();

    const row = await waitFor(() => logsFor(db, requestId)[0], 'the frame-cap log row');
    expect(row.errorCode).toBe('upstream_frame_too_large');
    expect(row.ok).toBe(false);
    expect(row.status).toBe(502);
  });

  it('honours stream_idle_timeout_ms instead of the total request deadline', async () => {
    const stalled = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      // never sends anything else and never ends
    });
    addProvider('stalled', stalled.baseUrl, 1);
    db.repo.setSetting('stream_idle_timeout_ms', '1000');
    db.repo.setSetting('request_timeout_ms', '600000');

    const started = Date.now();
    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'x' }] }),
    });
    const requestId = response.headers.get('x-opencode-router-request-id')!;
    await response.text();
    expect(Date.now() - started).toBeLessThan(5_000);

    const row = await waitFor(() => logsFor(db, requestId)[0], 'the idle-timeout log row');
    expect(row.errorCode).toBe('upstream_timeout');
    expect(row.status).toBe(504);
    expect(row.ok).toBe(false);
  });
});

/* --------------------------------------------------------------------- G1 */

describe('client stall classification (G1)', () => {
  it('logs client_stalled/499 instead of upstream_timeout/504 when the client stops reading', async () => {
    const chunk = `data: {"pad":"${'a'.repeat(64 * 1024)}"}\n\n`;
    let stopped = false;
    const slow = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const pump = (): void => {
        if (stopped || res.writableEnded || res.destroyed) return;
        res.write(chunk);
        setTimeout(pump, 25);
      };
      pump();
    });
    addProvider('slow', slow.baseUrl, 1);
    db.repo.setSetting('stream_idle_timeout_ms', '1000');
    db.repo.setSetting('request_timeout_ms', '600000');

    const { port } = app.server.address() as AddressInfo;
    const body = chatBody().replace('{"model"', '{"stream":true,"model"');
    const socket = connect({ host: '127.0.0.1', port });
    let received = '';
    let requestId = '';
    const finished = new Promise<void>((resolve) => {
      socket.on('data', (buffer: Buffer) => {
        received += buffer.toString('latin1');
        requestId = /x-opencode-router-request-id: *([^\r\n]+)/i.exec(received)?.[1]?.trim() ?? requestId;
        // Parse the response head, then stop reading entirely: the kernel buffers
        // fill up, the gateway's `write()` returns false and it must wait for
        // `drain` while the provider keeps streaming.
        if (received.includes('\r\n\r\n')) socket.pause();
      });
      socket.on('error', () => resolve());
      socket.on('close', () => resolve());
    });
    socket.write(
      `POST ${CHAT} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n` +
        `authorization: Bearer ${apiKey}\r\ncontent-type: application/json\r\n` +
        `content-length: ${Buffer.byteLength(body)}\r\nconnection: keep-alive\r\n\r\n${body}`,
    );

    const row = await waitFor(
      () => (requestId === '' ? null : logsFor(db, requestId)[0]),
      'the stalled-client log row',
    );
    stopped = true;
    socket.destroy();
    await finished;

    expect(requestId).not.toBe('');
    expect(received).toContain('200 OK');
    expect(row.errorCode).toBe('client_stalled');
    expect(row.status).toBe(499);
    expect(row.ok).toBe(false);
    expect(row.stream).toBe(true);
  });
});

/* --------------------------------------------------------------------- G3 */

describe('stream field validation (G3)', () => {
  it('rejects a present non-boolean stream with 400 invalid_stream and one log row', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { ok: true }));
    addProvider('up', upstream.baseUrl, 1);

    for (const value of ['true', 1, 'false', 0, null]) {
      const response = await gatewayFetch(CHAT, {
        method: 'POST',
        body: JSON.stringify({ model: 'test/model', stream: value, messages: [{ role: 'user', content: 'x' }] }),
      });
      expect(response.status, JSON.stringify(value)).toBe(400);
      const body = (await response.json()) as { error?: { code?: string; param?: string } };
      expect(body.error?.code, JSON.stringify(value)).toBe('invalid_stream');

      const requestId = response.headers.get('x-opencode-router-request-id')!;
      const logs = logsFor(db, requestId);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ status: 400, ok: false, errorCode: 'invalid_stream' });
    }
    // The upstream must never see the rejected request.
    expect(upstream.requests).toHaveLength(0);
    expect(db.repo.listLogs({}).total).toBe(5);
  });

  it('still proxies an absent or boolean stream', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { ok: true }));
    addProvider('up', upstream.baseUrl, 1);

    for (const payload of [
      { model: 'test/model', messages: [{ role: 'user', content: 'x' }] },
      { model: 'test/model', stream: false, messages: [{ role: 'user', content: 'x' }] },
    ]) {
      const response = await gatewayFetch(CHAT, { method: 'POST', body: JSON.stringify(payload) });
      expect(response.status, JSON.stringify(payload)).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    }
    expect(upstream.requests).toHaveLength(2);
  });
});

/* --------------------------------------------------------------------- B15 */

describe('B15: chat stream_options shape', () => {
  it('rejects a malformed stream_options instead of silently replacing it', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { ok: true }));
    addProvider('up', upstream.baseUrl, 1);

    // `normalizeBody` reads the field through an object guard; a truthy non-object used to be
    // replaced by `{ include_usage: true }`, silently discarding the client's value.
    for (const value of [true, 'yes', 1, ['include_usage'], null]) {
      const response = await gatewayFetch(CHAT, {
        method: 'POST',
        body: JSON.stringify({
          model: 'test/model',
          stream: true,
          stream_options: value,
          messages: [{ role: 'user', content: 'x' }],
        }),
      });
      expect(response.status, JSON.stringify(value)).toBe(400);
      const body = (await response.json()) as { error?: { code?: string; param?: string } };
      expect(body.error?.code, JSON.stringify(value)).toBe('invalid_stream_options');
      expect(body.error?.param).toBe('stream_options');
      const requestId = response.headers.get('x-opencode-router-request-id')!;
      expect(logsFor(db, requestId)).toMatchObject([{ status: 400, errorCode: 'invalid_stream_options' }]);
    }
    expect(upstream.requests).toHaveLength(0);
  });

  it('still forwards an object-shaped stream_options unchanged', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      res.end();
    });
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({
        model: 'test/model',
        stream: true,
        stream_options: { include_usage: false },
        messages: [{ role: 'user', content: 'x' }],
      }),
    });
    expect(response.status).toBe(200);
    // The explicit opt-out is the client's decision and must reach the provider verbatim.
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]!.body.toString('utf8')).toContain('"include_usage":false');
  });
});

/* --------------------------------------- GW-06/07/09/11 headers and model id */

describe('headers, model id and response headers (GW-06/GW-07/GW-09/GW-11)', () => {
  it('forwards accept, anthropic-version and the trimmed model, and relays upstream headers', async () => {
    const upstream = await startUpstream((_req, res) =>
      jsonResponse(res, 200, { ok: true }, { 'x-ratelimit-remaining': '5', 'retry-after': '3' }),
    );
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: '  test/model  ', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-ratelimit-remaining')).toBe('5');
    expect(response.headers.get('retry-after')).toBe('3');
    expect(response.headers.get('x-opencode-router-provider')).toBe('up');

    const sent = upstream.requests.at(-1)!;
    expect(sent.headers.accept).toBe('application/json');
    expect(sent.headers['anthropic-version']).toBeUndefined();
    expect(JSON.parse(sent.body.toString('utf8'))).toEqual({
      model: 'test/model',
      messages: [{ role: 'user', content: 'hi' }],
    });
  });

  it('defaults and forwards anthropic-version on the messages surface only', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { ok: true }));
    addProvider('up', upstream.baseUrl, 1);

    await gatewayFetch('/v1/messages', {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(upstream.requests.at(-1)!.headers['anthropic-version']).toBe('2023-06-01');

    await gatewayFetch('/v1/messages', {
      method: 'POST',
      headers: { 'anthropic-version': '2025-01-01' },
      body: JSON.stringify({ model: 'test/model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(upstream.requests.at(-1)!.headers['anthropic-version']).toBe('2025-01-01');
  });

  it('B03: rejects an over-long model id before any provider attempt', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { ok: true }));
    addProvider('up', upstream.baseUrl, 1);

    // The admin API caps model ids at 200 characters; the gateway path used to accept an
    // arbitrarily long id and persist it verbatim in `request_logs.model`.
    const tooLong = 'm'.repeat(201);
    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: tooLong, messages: [{ role: 'user', content: 'x' }] }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { code?: string; param?: string } };
    expect(body.error?.code).toBe('invalid_request');
    expect(body.error?.param).toBe('model');
    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const logs = logsFor(db, requestId);
    expect(logs).toMatchObject([{ status: 400, errorCode: 'invalid_request' }]);
    // The rejected id never reaches the log row.
    expect(logs[0]!.model).toBeNull();
    expect(upstream.requests).toHaveLength(0);

    // Exactly at the cap is still a valid (if unknown) id, so it fails on the registry check
    // rather than on the length check.
    const atCap = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: 'm'.repeat(200), messages: [{ role: 'user', content: 'x' }] }),
    });
    expect(atCap.status).toBe(404);
    expect(((await atCap.json()) as { error?: { code?: string } }).error?.code).toBe('model_not_found');
  });

  it('defaults accept to text/event-stream for a streaming call with no accept', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      res.end();
    });
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    });
    await response.text();
    expect(upstream.requests.at(-1)!.headers.accept).toBe('text/event-stream');
  });
});

/* ------------------------------------------------------------------- GW-08 */

describe('byte-faithful request bodies (GW-08)', () => {
  it('forwards the client bytes untouched, including invalid UTF-8', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { ok: true }));
    addProvider('up', upstream.baseUrl, 1);

    const raw = Buffer.concat([
      Buffer.from('{\n  "model": "test/model", "big": 9007199254740993, "messages": [{"role":"user","content":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}]}'),
    ]);
    await gatewayFetch(CHAT, { method: 'POST', body: raw });

    const sent = upstream.requests.at(-1)!;
    expect(sent.body.equals(raw)).toBe(true);
  });
});

/* ------------------------------------------------------------------ FEAT-06 */

describe('client-facing backoff signal (FEAT-06)', () => {
  it('adds Retry-After and the cooldown deadline header to all_providers_rate_limited', async () => {
    const first = await startUpstream((_req, res) =>
      jsonResponse(res, 429, { error: { message: 'rate limited' } }, { 'retry-after': '2' }),
    );
    const second = await startUpstream((_req, res) => jsonResponse(res, 429, { error: { message: 'rate limited' } }));
    addProvider('first', first.baseUrl, 1);
    addProvider('second', second.baseUrl, 2);
    db.repo.setSetting('provider_cooldown_ms', '4000');

    const before = Date.now();
    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(429);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('all_providers_rate_limited');

    const retryAfter = Number(response.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(5);

    const until = Number(response.headers.get('x-opencode-router-cooldown-until'));
    expect(Number.isFinite(until)).toBe(true);
    expect(until).toBeGreaterThan(before);
    expect(until).toBeLessThanOrEqual(Date.now() + 5_000);
  });
});

/* ------------------------------------------------------------------- GW-10 */

describe('router header sanitization (GW-10)', () => {
  it('does not 500 when a provider name contains control characters', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { ok: true }));
    // Bypasses the admin validation on purpose: the proxy must defend itself too.
    db.repo.createProvider({
      id: 'evil',
      name: 'bad\r\nx-injected: 1',
      baseUrl: upstream.baseUrl,
      apiKey: 'sk-provider',
      priority: 1,
    });

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-name')).toBe('badx-injected: 1');
    expect(response.headers.get('x-injected')).toBeNull();
  });
});

/* ------------------------------------------------------------------- GW-14 */

describe('guarded event emission (GW-14)', () => {
  it('keeps serving when dashboard listeners throw', async () => {
    const events = new EventBus();
    events.on('request:start', () => {
      throw new Error('start listener boom');
    });
    events.on('request:end', () => {
      throw new Error('end listener boom');
    });
    events.on('provider:update', () => {
      throw new Error('provider listener boom');
    });
    await app.close();
    await buildApp(events);
    apiKey = db.repo.createApiKey('second').plaintext;

    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { ok: true }));
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBody() });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(db.repo.listLogs({}).total).toBe(1);
  });
});
