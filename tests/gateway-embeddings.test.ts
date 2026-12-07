import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { surfaceForUrl } from '../src/gateway/errors.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import { extractUsageFromJson } from '../src/gateway/usage.js';
import type { RequestLogRow } from '../src/types.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';

/* ------------------------------------------------------------------ fixtures */

interface MockRequest {
  url: string;
  body: string;
}

interface MockUpstream {
  baseUrl: string;
  requests: MockRequest[];
  close(): Promise<void>;
}

const upstreams: MockUpstream[] = [];

type MockHandler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

async function startUpstream(handler: MockHandler): Promise<MockUpstream> {
  const requests: MockRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      requests.push({ url: req.url ?? '', body });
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

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length) });
  res.end(body);
}

/** The canonical embeddings answer: `prompt_tokens`/`total_tokens`, no completion tokens. */
function embeddingsPayload(model: string, promptTokens: number): Record<string, unknown> {
  return {
    object: 'list',
    data: [{ object: 'embedding', index: 0, embedding: [0.1, 0.2] }],
    model,
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
  };
}

interface EmbeddingsApp {
  app: FastifyInstance;
  ctx: AppContext;
  db: TestDb;
  base: string;
  apiKey: string;
}

let current: EmbeddingsApp | null = null;

async function boot(): Promise<EmbeddingsApp> {
  const db = createTestDb('okr-embeddings-');
  db.repo.upsertModel({ id: 'test/model', name: 'Test Model' });
  const apiKey = db.repo.createApiKey('embeddings-tests').plaintext;
  const app = Fastify({ logger: false });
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
  current = { app, ctx, db, base: `http://127.0.0.1:${port}`, apiKey };
  return current;
}

function addProvider(db: TestDb, id: string, baseUrl: string, priority: number): void {
  db.repo.createProvider({ id, name: id, baseUrl, apiKey: 'sk-provider', priority });
}

async function postEmbeddings(
  base: string,
  apiKey: string | null,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const out = new Headers({ 'content-type': 'application/json', ...headers });
  if (apiKey !== null) out.set('authorization', `Bearer ${apiKey}`);
  return fetch(`${base}/v1/embeddings`, { method: 'POST', headers: out, body: JSON.stringify(body) });
}

function logsOf(db: TestDb): RequestLogRow[] {
  return db.repo.listLogs({}).rows;
}

afterEach(async () => {
  if (current !== null) {
    await current.app.close();
    current.db.cleanup();
    current = null;
  }
  for (const upstream of upstreams.splice(0)) await upstream.close();
});

/* ------------------------------------------------------------------ surfaces */

describe('embeddings surface mapping (C2)', () => {
  it('maps /v1/embeddings to its own surface without touching the other mappings', () => {
    expect(surfaceForUrl('/v1/embeddings')).toBe('embeddings');
    expect(surfaceForUrl('/v1/embeddings?x=1')).toBe('embeddings');
    expect(surfaceForUrl('/v1/chat/completions')).toBe('chat');
    expect(surfaceForUrl('/v1/responses')).toBe('responses');
    expect(surfaceForUrl('/v1/responses/input_tokens')).toBe('responses');
    expect(surfaceForUrl('/v1/messages')).toBe('messages');
    expect(surfaceForUrl('/v1/messages/count_tokens')).toBe('messages');
    expect(surfaceForUrl('/v1/unknown')).toBe('chat');
  });

  it('reads embeddings usage from prompt_tokens/total_tokens only', () => {
    const usage = extractUsageFromJson({ usage: { prompt_tokens: 11, total_tokens: 11 } });
    expect(usage.inputTokens).toBe(11);
    expect(usage.totalTokens).toBe(11);
    expect(usage.outputTokens).toBeUndefined();
    expect(usage.reasoningTokens).toBeUndefined();
    expect(usage.cachedTokens).toBeUndefined();
  });
});

/* ---------------------------------------------------------------- proxy path */

describe('POST /v1/embeddings (C2)', () => {
  it('proxies byte-for-byte to {baseUrl}/embeddings and logs one embeddings row', async () => {
    const upstream = await startUpstream((_req, res, body) => {
      const parsed = JSON.parse(body) as { model: string };
      const payload = JSON.stringify(embeddingsPayload(parsed.model, 11));
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        'x-ratelimit-remaining': '9',
      });
      res.end(payload);
    });
    const { base, apiKey, db } = await boot();
    addProvider(db, 'p1', upstream.baseUrl, 1);

    // Unknown top-level fields (and a stray `stream`) are the client's bytes: forwarded
    // unchanged, never normalized, and `x_opencode` is the only key the gateway strips.
    const requestBody = '{"model":"test/model","input":["a","b"],"x_opencode":{"s":"1"},"custom":{"keep":true}}';
    const response = await fetch(`${base}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: requestBody,
    });
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-provider')).toBe('p1');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('1');
    expect(upstream.requests).toHaveLength(1);
    expect(upstream.requests[0]!.url).toBe('/v1/embeddings');
    // Pass-through fidelity: the client bytes reach the provider verbatim.
    expect(upstream.requests[0]!.body).toBe(requestBody);
    // The response is forwarded as-is (nothing to strip here) and keeps the upstream's
    // relayed rate-limit header.
    expect(JSON.parse(text)).toEqual(embeddingsPayload('test/model', 11));
    expect(response.headers.get('x-ratelimit-remaining')).toBe('9');

    const logs = logsOf(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      surface: 'embeddings',
      stream: false,
      ok: true,
      status: 200,
      model: 'test/model',
      providerId: 'p1',
      attempts: 1,
      inputTokens: 11,
      outputTokens: 0,
      totalTokens: 11,
    });
  });

  it('strips x_opencode from the buffered embeddings body', async () => {
    const upstream = await startUpstream((_req, res) => {
      json(res, 200, { ...embeddingsPayload('test/model', 3), x_opencode: { session_id: 'ses_secret' } });
    });
    const { base, apiKey, db } = await boot();
    addProvider(db, 'p1', upstream.baseUrl, 1);

    const response = await postEmbeddings(base, apiKey, { model: 'test/model', input: 'a' });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(text).not.toContain('x_opencode');
    expect(text).not.toContain('ses_secret');
    expect(logsOf(db)[0]!.surface).toBe('embeddings');
  });

  it('keeps a client stream field buffered and forwards it unchanged', async () => {
    const upstream = await startUpstream((_req, res) => json(res, 200, embeddingsPayload('test/model', 2)));
    const { base, apiKey, db } = await boot();
    addProvider(db, 'p1', upstream.baseUrl, 1);

    const response = await postEmbeddings(base, apiKey, { model: 'test/model', input: 'a', stream: true });
    expect(response.status).toBe(200);
    await response.json();
    expect(JSON.parse(upstream.requests[0]!.body)).toMatchObject({ stream: true });
    expect(logsOf(db)[0]).toMatchObject({ surface: 'embeddings', stream: false, ok: true });
  });

  it('answers an upstream event stream with the retryable 502 upstream_unexpected_stream', async () => {
    const streamer = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"object":"list"}\n\n');
    });
    const healthy = await startUpstream((_req, res) => json(res, 200, embeddingsPayload('test/model', 4)));
    const { base, apiKey, db } = await boot();
    addProvider(db, 'streamer', streamer.baseUrl, 1);
    addProvider(db, 'healthy', healthy.baseUrl, 2);

    const response = await postEmbeddings(base, apiKey, { model: 'test/model', input: 'a' });
    const body = (await response.json()) as { object?: string };
    expect(response.status).toBe(200);
    expect(body.object).toBe('list');
    // Both providers were tried: the SSE answer failed over instead of being relayed.
    expect(streamer.requests).toHaveLength(1);
    expect(healthy.requests).toHaveLength(1);
    // A 502 shape mismatch is a real provider failure, so the streamer is cooled down.
    expect(db.repo.getProvider('streamer')?.status).toBe('cooldown');

    const logs = logsOf(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ surface: 'embeddings', ok: true, attempts: 2, providerId: 'healthy' });
    expect(db.repo.listAttempts(logs[0]!.id)).toHaveLength(2);
  });

  it('answers the documented 502 upstream_unexpected_stream when no provider honors the shape', async () => {
    const streamer = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"object":"list"}\n\n');
    });
    const { base, apiKey, db } = await boot();
    addProvider(db, 'streamer', streamer.baseUrl, 1);
    db.repo.setSetting('max_retries', '1');

    const response = await postEmbeddings(base, apiKey, { model: 'test/model', input: 'a' });
    const body = (await response.json()) as { error?: { code?: string; type?: string } };
    expect(response.status).toBe(502);
    expect(body.error?.code).toBe('upstream_unexpected_stream');
    // OpenAI-shaped envelope: no Anthropic `{type:'error'}` wrapper.
    expect(body.error?.type).toBe('api_error');
    expect(JSON.stringify(body)).not.toContain('"type":"error"');
    expect(logsOf(db)[0]).toMatchObject({ surface: 'embeddings', ok: false, status: 502 });
  });

  it('keeps the OpenAI error envelope for an upstream client error and fails over never', async () => {
    const upstream = await startUpstream((_req, res) =>
      json(res, 400, { error: { message: 'input must not be empty', type: 'invalid_request_error', code: 'bad_input' } }),
    );
    const other = await startUpstream((_req, res) => json(res, 200, embeddingsPayload('test/model', 1)));
    const { base, apiKey, db } = await boot();
    addProvider(db, 'p1', upstream.baseUrl, 1);
    addProvider(db, 'p2', other.baseUrl, 2);

    const response = await postEmbeddings(base, apiKey, { model: 'test/model', input: 'a' });
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    expect(response.status).toBe(400);
    expect(body.error?.code).toBe('bad_input');
    expect(body.error?.message).toBe('input must not be empty');
    // A 400 is a client error: the second provider must not be burned.
    expect(other.requests).toHaveLength(0);
    const logs = logsOf(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ surface: 'embeddings', ok: false, status: 400, providerId: 'p1' });
  });

  it('rejects a missing model with the OpenAI-shaped 400 and one embeddings row', async () => {
    const upstream = await startUpstream((_req, res) => json(res, 200, embeddingsPayload('test/model', 1)));
    const { base, apiKey, db } = await boot();
    addProvider(db, 'p1', upstream.baseUrl, 1);

    const response = await postEmbeddings(base, apiKey, { input: 'a' });
    const body = (await response.json()) as { error?: { code?: string; param?: string } };
    expect(response.status).toBe(400);
    expect(body.error?.code).toBe('model_required');
    expect(body.error?.param).toBe('model');
    expect(upstream.requests).toHaveLength(0);
    const logs = logsOf(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ surface: 'embeddings', ok: false, status: 400, attempts: 0 });
  });

  it('requires a gateway key and logs the rejection on the embeddings surface', async () => {
    const { base, db } = await boot();
    const response = await postEmbeddings(base, null, { model: 'test/model', input: 'a' });
    const body = (await response.json()) as { error?: { code?: string } };
    expect(response.status).toBe(401);
    expect(body.error?.code).toBe('missing_api_key');
    const logs = logsOf(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ surface: 'embeddings', ok: false, status: 401 });
  });

  it('advertises POST on the known-route method table', async () => {
    const { base, apiKey, db } = await boot();
    const response = await fetch(`${base}/v1/embeddings`, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}` },
    });
    await response.text();
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    const logs = logsOf(db);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ surface: 'embeddings', status: 405, errorCode: 'method_not_allowed' });
  });
});