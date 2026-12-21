import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventBus } from '../../src/core/events.js';
import { SSE_MAX_FRAME_BYTES } from '../../src/gateway/proxy.js';
import { createTestDb, type TestDb } from '../helpers.js';
import {
  buildGatewayApp,
  chatBodyForModel,
  gatewayFetch as fetchGateway,
  seedProvider,
} from '../support/gateway-app.js';
import { closeAllUpstreams, jsonResponse, startUpstream, waitFor } from '../support/upstream.js';

let db: TestDb;
let app: FastifyInstance;
let origin: string;
let apiKey: string;
let events: EventBus;

const CHAT = '/v1/chat/completions';
const gatewayFetch = (path: string, init: RequestInit = {}): Promise<Response> => fetchGateway(origin, apiKey, path, init);
const logsFor = (requestId: string) => db.repo.listLogs({ limit: 50 }).rows.filter((row) => row.id === requestId);

beforeEach(async () => {
  db = createTestDb('okr-gw-backlog-');
  db.repo.upsertModel({ id: 'test/model', name: 'Test Model' });
  apiKey = db.repo.createApiKey('tests').plaintext;
  db.repo.setSetting('rotation_strategy', 'priority');
  events = new EventBus();
  ({ app, origin } = await buildGatewayApp({ db, events }));
});

afterEach(async () => {
  await app.close();
  db.cleanup();
  await closeAllUpstreams();
});

describe('BUG-06 frame-too-large cools provider', () => {
  it('records a provider failure and emits an event when the SSE cap trips', async () => {
    const noisy = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      res.write('x'.repeat(SSE_MAX_FRAME_BYTES + 4_096));
    });
    seedProvider(db, 'noisy', noisy.baseUrl, 1);
    const seen: unknown[] = [];
    events.onProvider((event) => seen.push(event));

    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'x' }] }),
    });
    const requestId = response.headers.get('x-opencode-router-request-id')!;
    await response.text();
    const row = await waitFor(() => logsFor(requestId)[0], 'frame-cap log row');
    expect(row.errorCode).toBe('upstream_frame_too_large');

    const provider = db.repo.getProvider('noisy')!;
    expect(provider.failureCount).toBeGreaterThan(0);
    expect(provider.cooldownUntil).not.toBeNull();
    expect(provider.cooldownUntil!).toBeGreaterThan(Date.now());
    expect(seen.some((event) => (event as { state?: string }).state === 'error')).toBe(true);
  });
});

describe('BUG-07 partial-tail-only SSE fails over', () => {
  it('returns 502/retry to a healthy provider instead of successful 200 from the partial tail', async () => {
    const partial = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"partial":1}');
    });
    const healthy = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"from":"healthy"}\n\n');
    });
    seedProvider(db, 'partial', partial.baseUrl, 1);
    seedProvider(db, 'healthy', healthy.baseUrl, 2);

    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', stream: true, messages: [{ role: 'user', content: 'x' }] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('x-opencode-router-provider')).toBe('healthy');
    expect(await response.text()).toContain('"healthy"');
    expect(db.repo.getProvider('partial')!.failureCount).toBeGreaterThan(0);
  });
});

describe('BUG-29 retryable status emits effective provider state', () => {
  it('emits error (not cooldown) for a 409 whose stored status is error with cooldown', async () => {
    const conflict = await startUpstream((_req, res) => {
      jsonResponse(res, 409, { error: { message: 'conflict' } });
    });
    seedProvider(db, 'conflict', conflict.baseUrl, 1);
    const seen: Array<{ state: string; status: number | null }> = [];
    events.onProvider((event) => seen.push({ state: event.state, status: event.status }));

    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBodyForModel() });
    expect(response.status).toBe(409);
    const provider = db.repo.getProvider('conflict')!;
    expect(provider.status).toBe('error');
    expect(provider.cooldownUntil).not.toBeNull();
    expect(seen.some((event) => event.status === 409 && event.state === 'error')).toBe(true);
  });
});

describe('BUG-30 upstream diagnostic headers on errors', () => {
  it('relays allowlisted request-id and rate-limit headers on a fatal upstream error', async () => {
    const upstream = await startUpstream((_req, res) => {
      jsonResponse(res, 400, { error: { message: 'bad request' } }, {
        'x-request-id': 'up_req_123',
        'x-ratelimit-remaining': '7',
      });
    });
    seedProvider(db, 'up', upstream.baseUrl, 1);
    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBodyForModel() });
    expect(response.status).toBe(400);
    expect(response.headers.get('x-request-id')).toBe('up_req_123');
    expect(response.headers.get('x-ratelimit-remaining')).toBe('7');
  });
});

describe('BUG-31 buffered TTFB measures first body byte', () => {
  it('does not log header latency as TTFB for a slow body', async () => {
    const slowBody = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      setTimeout(() => res.end('{"ok":true}'), 150);
    });
    seedProvider(db, 'slow-body', slowBody.baseUrl, 1);
    const response = await gatewayFetch(CHAT, { method: 'POST', body: chatBodyForModel() });
    expect(response.status).toBe(200);
    const requestId = response.headers.get('x-opencode-router-request-id')!;
    await response.json();
    const row = await waitFor(() => logsFor(requestId)[0], 'slow-body log row');
    expect(row.ttfbMs).toBeGreaterThanOrEqual(100);
  });
});

describe('BUG-33 control characters in model ids', () => {
  it('rejects control characters before they reach request logs', async () => {
    const response = await gatewayFetch(CHAT, {
      method: 'POST',
      body: JSON.stringify({ model: 'bad\nmodel', messages: [{ role: 'user', content: 'x' }] }),
    });
    expect(response.status).toBe(400);
    const requestId = response.headers.get('x-opencode-router-request-id')!;
    const row = await waitFor(() => logsFor(requestId)[0], 'control-char log row');
    expect(row.model ?? '').not.toMatch(/[\u0000-\u001f\u007f]/);
  });
});

describe('FEAT-02 per-key daily request quota', () => {
  it('answers 429 quota_exceeded once the daily request limit is used', async () => {
    const upstream = await startUpstream((_req, res) => {
      jsonResponse(res, 200, { id: 'x', choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 3 } });
    });
    seedProvider(db, 'quota-up', upstream.baseUrl, 1);
    const limited = db.repo.createApiKey('limited', { dailyRequestLimit: 1 });
    const first = await fetchGateway(origin, limited.plaintext, CHAT, { method: 'POST', body: chatBodyForModel() });
    expect(first.status).toBe(200);
    await first.text();
    const second = await fetchGateway(origin, limited.plaintext, CHAT, { method: 'POST', body: chatBodyForModel() });
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe('quota_exceeded');
  });
});

describe('FEAT-12/07 legacy completions and sticky routing', () => {
  it('forwards legacy /v1/completions without chat stream_options injection', async () => {
    const upstream = await startUpstream((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {"id":"cmpl","choices":[{"text":"ok"}],"usage":{"total_tokens":2}}\n\n');
    });
    seedProvider(db, 'legacy', upstream.baseUrl, 1);
    const response = await gatewayFetch('/v1/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'test/model', prompt: 'hi', stream: true }),
    });
    expect(response.status).toBe(200);
    const forwarded = JSON.parse(upstream.requests[0]!.body.toString('utf8')) as Record<string, unknown>;
    expect(forwarded.stream_options).toBeUndefined();
  });
});
