import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBus } from '../../src/core/events.js';
import type { RequestLogRow } from '../../src/types.js';
import { createTestDb, type TestDb } from '../helpers.js';
import { buildGatewayApp, gatewayFetch as fetchGateway, seedProvider } from '../support/gateway-app.js';
import { closeAllUpstreams, jsonResponse, sseResponse, startUpstream, waitFor } from '../support/upstream.js';

/**
 * Regression suite for the OpenAI Responses surface: byte-for-byte pass-through of the
 * request body, usage extraction (including `response.incomplete`/`response.failed`) and
 * `POST /v1/responses/input_tokens`.
 */

let db: TestDb;
let app: FastifyInstance;
let origin: string;
let apiKey: string;

async function buildApp(events = new EventBus()): Promise<void> {
  ({ app, origin } = await buildGatewayApp({ db, events }));
}

const addProvider = (id: string, baseUrl: string, priority: number): void => seedProvider(db, id, baseUrl, priority);

const gatewayFetch = (path: string, init: RequestInit = {}): Promise<Response> => fetchGateway(origin, apiKey, path, init);

function logRow(requestId: string): RequestLogRow | undefined {
  return db.repo.listLogs({ limit: 50 }).rows.find((row) => row.id === requestId);
}

const RESPONSES = '/v1/responses';
const INPUT_TOKENS = '/v1/responses/input_tokens';

beforeEach(async () => {
  db = createTestDb('okr-gateway-responses-');
  // Reasoning-unsupported model: the documented reasoning normalization would rewrite a
  // `reasoning` hint, which would defeat the byte-for-byte pass-through assertion below.
  db.repo.upsertModel({ id: 'test/model', name: 'Test Model' });
  db.repo.upsertModel({
    id: 'reason/model',
    name: 'Reasoning Model',
    reasoning: { supported: true, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  });
  apiKey = db.repo.createApiKey('tests').plaintext;
  db.repo.setSetting('rotation_strategy', 'priority');
  await buildApp();
});

afterEach(async () => {
  await app.close();
  db.cleanup();
  await closeAllUpstreams();
});

describe('Responses non-streaming pass-through and usage', () => {
  it('forwards the request byte-for-byte and logs the Responses usage object', async () => {
    const upstream = await startUpstream((_req, res) =>
      jsonResponse(res, 200, {
        id: 'resp_1',
        object: 'response',
        status: 'completed',
        output_text: 'ok',
        x_opencode: { internal: true },
        usage: {
          input_tokens: 11,
          output_tokens: 7,
          total_tokens: 18,
          input_tokens_details: { cached_tokens: 3 },
          output_tokens_details: { reasoning_tokens: 4 },
        },
      }),
    );
    addProvider('up', upstream.baseUrl, 1);

    const payload = {
      model: 'reason/model',
      input: 'Summarize SSE in one line.',
      instructions: 'Be terse.',
      previous_response_id: 'resp_prev',
      store: true,
      include: ['reasoning.encrypted_content'],
      text: { format: { type: 'json_object' } },
      tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }],
      tool_choice: 'auto',
      reasoning: { effort: 'low', summary: 'auto' },
      max_output_tokens: 128,
      truncation: 'auto',
      metadata: { trace: 'abc' },
      parallel_tool_calls: false,
      stream: false,
    };
    const sent = JSON.stringify(payload);

    const response = await gatewayFetch(RESPONSES, { method: 'POST', body: sent });
    expect(response.status).toBe(200);

    // Pass-through fidelity: the raw client bytes reached the provider unchanged.
    expect(upstream.requests[0]!.url).toBe('/v1/responses');
    expect(upstream.requests[0]!.body.toString('utf8')).toBe(sent);

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.output_text).toBe('ok');
    expect('x_opencode' in body).toBe(false);
    expect(body.usage).toEqual({
      input_tokens: 11,
      output_tokens: 7,
      total_tokens: 18,
      input_tokens_details: { cached_tokens: 3 },
      output_tokens_details: { reasoning_tokens: 4 },
    });

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = await waitFor(() => logRow(requestId), 'the request log row');
    expect(row).toMatchObject({
      surface: 'responses',
      stream: false,
      ok: true,
      status: 200,
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
      reasoningTokens: 4,
      cachedTokens: 3,
      attempts: 1,
    });
    // Exactly one row per client request.
    expect(db.repo.listLogs({}).total).toBe(1);
  });

  it('never injects stream_options into a Responses body and forwards a client one untouched', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { object: 'response' }));
    addProvider('up', upstream.baseUrl, 1);

    const streamed = JSON.stringify({ model: 'test/model', input: 'hi', stream: true });
    await gatewayFetch(RESPONSES, { method: 'POST', body: streamed }).then((response) => response.text());
    expect(upstream.requests[0]!.body.toString('utf8')).toBe(streamed);
    expect(upstream.requests[0]!.body.toString('utf8')).not.toContain('stream_options');

    const withOptions = JSON.stringify({
      model: 'test/model',
      input: 'hi',
      stream: false,
      stream_options: { include_usage: true, foo: 1 },
    });
    await gatewayFetch(RESPONSES, { method: 'POST', body: withOptions }).then((response) => response.text());
    expect(upstream.requests[1]!.body.toString('utf8')).toBe(withOptions);
  });
});

describe('Responses streaming usage', () => {
  it('logs usage from response.completed and forwards the frames byte-for-byte', async () => {
    const frames = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_2","usage":null}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hi"}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_2","usage":{"input_tokens":9,"output_tokens":5,"total_tokens":14,"input_tokens_details":{"cached_tokens":2},"output_tokens_details":{"reasoning_tokens":3}}}}\n\n',
    ];
    const upstream = await startUpstream((_req, res) => sseResponse(res, frames));
    addProvider('up', upstream.baseUrl, 1);

    const sent = JSON.stringify({ model: 'test/model', input: 'Count from 1 to 2.', stream: true });
    const response = await gatewayFetch(RESPONSES, { method: 'POST', body: sent });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(await response.text()).toBe(frames.join(''));
    expect(upstream.requests[0]!.body.toString('utf8')).toBe(sent);

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = await waitFor(() => logRow(requestId), 'the streaming usage log row');
    expect(row).toMatchObject({
      surface: 'responses',
      stream: true,
      ok: true,
      status: 200,
      inputTokens: 9,
      outputTokens: 5,
      totalTokens: 14,
      reasoningTokens: 3,
      cachedTokens: 2,
    });
    expect(db.repo.listLogs({}).total).toBe(1);
  });

  it('logs usage carried by response.incomplete (not only response.completed)', async () => {
    const frames = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_3","usage":null}}\n\n',
      'event: response.incomplete\ndata: {"type":"response.incomplete","response":{"id":"resp_3","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":6,"output_tokens":4,"total_tokens":10,"input_tokens_details":{"cached_tokens":1},"output_tokens_details":{"reasoning_tokens":0}}}}\n\n',
    ];
    const upstream = await startUpstream((_req, res) => sseResponse(res, frames));
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(RESPONSES, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', input: 'hi', stream: true, max_output_tokens: 4 }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(frames.join(''));

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = await waitFor(() => logRow(requestId), 'the incomplete-event log row');
    expect(row).toMatchObject({
      surface: 'responses',
      inputTokens: 6,
      outputTokens: 4,
      totalTokens: 10,
      cachedTokens: 1,
    });
  });

  it('keeps a response.failed frame with null usage from breaking the stream', async () => {
    const frames = [
      'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_4","usage":null}}\n\n',
      'event: response.failed\ndata: {"type":"response.failed","response":{"id":"resp_4","status":"failed","usage":null,"error":{"code":"server_error","message":"boom"}}}\n\n',
    ];
    const upstream = await startUpstream((_req, res) => sseResponse(res, frames));
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(RESPONSES, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', input: 'hi', stream: true }),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(frames.join(''));

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = await waitFor(() => logRow(requestId), 'the failed-event log row');
    expect(row).toMatchObject({ surface: 'responses', ok: true, status: 200, inputTokens: 0, totalTokens: 0 });
  });
});

describe('POST /v1/responses/input_tokens', () => {
  it('passes the token count through and keeps it out of the logged generation usage', async () => {
    const upstream = await startUpstream((_req, res) =>
      jsonResponse(res, 200, { object: 'response.input_tokens', input_tokens: 42 }),
    );
    addProvider('up', upstream.baseUrl, 1);

    const sent = JSON.stringify({
      model: 'test/model',
      input: 'hello there',
      instructions: 'Be terse.',
      tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }],
    });
    const response = await gatewayFetch(INPUT_TOKENS, { method: 'POST', body: sent });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ object: 'response.input_tokens', input_tokens: 42 });

    // Same surface pass-through as /v1/messages/count_tokens.
    expect(upstream.requests[0]!.url).toBe('/v1/responses/input_tokens');
    expect(upstream.requests[0]!.body.toString('utf8')).toBe(sent);

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = await waitFor(() => logRow(requestId), 'the input_tokens log row');
    expect(row).toMatchObject({
      surface: 'responses',
      stream: false,
      ok: true,
      status: 200,
      attempts: 1,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
    });
    expect(db.repo.listLogs({}).total).toBe(1);
  });

  it('strips a client-supplied stream field from the forwarded body', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { input_tokens: 5 }));
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(INPUT_TOKENS, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', input: 'hello', stream: true }),
    });
    expect(response.status).toBe(200);
    const forwarded = JSON.parse(upstream.requests[0]!.body.toString('utf8')) as Record<string, unknown>;
    expect('stream' in forwarded).toBe(false);
    expect(forwarded.input).toBe('hello');
  });

  it('fails over like any other proxy route and still writes one log row', async () => {
    const limited = await startUpstream((_req, res) =>
      jsonResponse(res, 429, { error: { message: 'rate limited' } }, { 'retry-after': '1' }),
    );
    const healthy = await startUpstream((_req, res) => jsonResponse(res, 200, { object: 'response.input_tokens', input_tokens: 8 }));
    addProvider('limited', limited.baseUrl, 1);
    addProvider('healthy', healthy.baseUrl, 2);

    const response = await gatewayFetch(INPUT_TOKENS, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', input: 'hello' }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-provider')).toBe('healthy');
    expect(response.headers.get('x-opencode-router-attempts')).toBe('2');
    expect(await response.json()).toEqual({ object: 'response.input_tokens', input_tokens: 8 });

    const requestId = response.headers.get('x-opencode-router-request-id')!;
    expect(db.repo.listLogs({}).total).toBe(1);
    const row = await waitFor(() => logRow(requestId), 'the failover log row');
    expect(row).toMatchObject({ providerId: 'healthy', attempts: 2, inputTokens: 0, totalTokens: 0 });
    expect(db.repo.listAttempts(requestId)).toHaveLength(2);
  });

  it('answers a 404 in the OpenAI error shape for an unknown model', async () => {
    const upstream = await startUpstream((_req, res) => jsonResponse(res, 200, { input_tokens: 1 }));
    addProvider('up', upstream.baseUrl, 1);

    const response = await gatewayFetch(INPUT_TOKENS, {
      method: 'POST',
      body: JSON.stringify({ model: 'missing/model', input: 'hello' }),
    });
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error?: { code?: string } };
    // OpenAI envelope, not the Anthropic `{type:'error'}` one.
    expect(body.error?.code).toBe('model_not_found');
    expect(upstream.requests).toHaveLength(0);
    expect(db.repo.listLogs({}).total).toBe(1);
  });

  it('rejects the wrong method with 405 and an Allow header', async () => {
    const response = await gatewayFetch(INPUT_TOKENS);
    expect(response.status).toBe(405);
    expect(response.headers.get('allow')).toBe('POST');
    const body = (await response.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe('method_not_allowed');
    expect(db.repo.listLogs({}).total).toBe(1);
  });
});
