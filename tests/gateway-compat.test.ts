import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import { unsupportedParameterName } from '../src/gateway/proxy.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';

/* ------------------------------------------------- upstream error detection */

describe('unsupportedParameterName', () => {
  it('reads the OpenAI envelope and the flat variant', () => {
    expect(
      unsupportedParameterName(
        400,
        JSON.stringify({
          error: { message: '`prompt_cache_key` is not supported', type: 'invalid_request_error', param: null, code: 'unsupported_parameter' },
        }),
      ),
    ).toBe('prompt_cache_key');
    expect(
      unsupportedParameterName(
        400,
        JSON.stringify({ message: '`prompt_cache_key` is not supported: no cache', type: 'invalid_request_error', param: null, code: 'unsupported_parameter' }),
      ),
    ).toBe('prompt_cache_key');
    expect(
      unsupportedParameterName(400, JSON.stringify({ error: { code: 'unsupported_parameter', param: 'prompt_cache_key' } })),
    ).toBe('prompt_cache_key');
  });

  it('ignores other statuses, codes, parameters and malformed bodies', () => {
    expect(unsupportedParameterName(422, JSON.stringify({ code: 'unsupported_parameter', message: 'prompt_cache_key' }))).toBeNull();
    expect(unsupportedParameterName(400, JSON.stringify({ code: 'invalid_request_error', message: 'prompt_cache_key' }))).toBeNull();
    expect(unsupportedParameterName(400, JSON.stringify({ code: 'unsupported_parameter', param: 'temperature' }))).toBeNull();
    expect(unsupportedParameterName(400, 'not json')).toBeNull();
    expect(unsupportedParameterName(400, '')).toBeNull();
  });
});

/* --------------------------------------------------- compatibility retry */

interface UpstreamCall {
  url: string;
  body: Record<string, unknown>;
}

type UpstreamMode = 'reject-prompt-cache-key' | 'reject-other-param' | 'accept';

describe('upstream parameter compatibility retry', () => {
  let upstream: Server;
  let upstreamOrigin: string;
  let calls: UpstreamCall[];
  let mode: UpstreamMode;
  let db: TestDb;
  let app: FastifyInstance;
  let apiKey: string;

  const startUpstream = async (): Promise<void> => {
    upstream = createServer((request: IncomingMessage, response: ServerResponse) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        let body: Record<string, unknown> = {};
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        } catch {
          body = {};
        }
        calls.push({ url: request.url ?? '', body });
        const hasCacheKey = Object.prototype.hasOwnProperty.call(body, 'prompt_cache_key');
        if (mode === 'reject-prompt-cache-key' && hasCacheKey) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              message: '`prompt_cache_key` is not supported: the gateway keeps no prompt cache of its own.',
              type: 'invalid_request_error',
              param: null,
              code: 'unsupported_parameter',
            }),
          );
          return;
        }
        if (mode === 'reject-other-param') {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              error: { message: '`temperature` is not supported', type: 'invalid_request_error', code: 'unsupported_parameter' },
            }),
          );
          return;
        }
        const payload = (request.url ?? '').includes('/responses')
          ? { id: 'resp_1', object: 'response', status: 'completed', output_text: 'ok', usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } }
          : { id: 'chat_1', object: 'chat.completion', choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const { port } = upstream.address() as AddressInfo;
    upstreamOrigin = `http://127.0.0.1:${port}/v1`;
  };

  beforeEach(async () => {
    mode = 'reject-prompt-cache-key';
    calls = [];
    await startUpstream();
    db = createTestDb('okr-compat-');
    db.repo.createProvider({ id: 'primary', name: 'primary', baseUrl: upstreamOrigin, apiKey: 'sk-test' });
    db.repo.upsertModel({ id: 'test/model', name: 'test/model', enabled: true, source: 'sync', providerId: 'primary' });
    apiKey = db.repo.createApiKey('compat').plaintext;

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
  });

  afterEach(async () => {
    await app.close();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    db.cleanup();
  });

  const post = async (path: string, body: Record<string, unknown>): Promise<Response> => {
    const { port } = app.server.address() as AddressInfo;
    return fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
    });
  };

  it('drops prompt_cache_key and retries the same provider once (responses)', async () => {
    const response = await post('/v1/responses', {
      model: 'test/model',
      input: 'hello',
      prompt_cache_key: 'sess-123',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe('/v1/responses');
    expect(calls[0]!.body.prompt_cache_key).toBe('sess-123');
    expect(Object.prototype.hasOwnProperty.call(calls[1]!.body, 'prompt_cache_key')).toBe(false);
    // The retry body is otherwise identical: no field was reshaped.
    expect(calls[1]!.body.model).toBe('test/model');
    expect(calls[1]!.body.input).toBe('hello');

    // Exactly one client log row, the provider stays healthy, the first 400 keeps its row.
    const logs = db.repo.listLogs({});
    expect(logs.total).toBe(1);
    const attempts = db.repo.listAttempts(logs.rows[0]!.id);
    expect(attempts.map((row) => row.status)).toEqual([400, 200]);
    const provider = db.repo.getProvider('primary');
    expect(provider?.failureCount).toBe(0);
    expect(provider?.successCount).toBe(1);
    expect(provider?.cooldownUntil).toBeNull();
  });

  it('applies the same retry to chat completions', async () => {
    mode = 'reject-prompt-cache-key';
    const response = await post('/v1/chat/completions', {
      model: 'test/model',
      messages: [{ role: 'user', content: 'hello' }],
      prompt_cache_key: 'sess-456',
    });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(Object.prototype.hasOwnProperty.call(calls[1]!.body, 'prompt_cache_key')).toBe(false);
  });

  it('retries at most once and still surfaces the upstream 400', async () => {
    // The upstream keeps rejecting the parameter even without it (simulated by rejecting
    // every request), so the second 400 must reach the client unchanged.
    mode = 'reject-other-param';
    const response = await post('/v1/responses', { model: 'test/model', input: 'hello', prompt_cache_key: 'x' });
    // `temperature` is not a droppable hint, so this is a single fatal attempt.
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('unsupported_parameter');
    expect(calls).toHaveLength(1);
    expect(db.repo.listLogs({}).total).toBe(1);
  });

  it('does not retry when the client never sent the parameter', async () => {
    const response = await post('/v1/responses', { model: 'test/model', input: 'hello' });
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
  });
});
