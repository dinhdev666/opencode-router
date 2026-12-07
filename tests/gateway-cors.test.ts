import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { GATEWAY_CORS_MAX_ORIGINS, parseCorsOrigins } from '../src/config.js';
import { getActiveRequests, type AppContext } from '../src/core/context.js';
import { EventBus } from '../src/core/events.js';
import {
  allowedRequestHeaders,
  CORS_DEFAULT_ALLOWED_HEADERS,
  CORS_EXPOSED_HEADERS,
  CORS_PREFLIGHT_MAX_AGE_SECONDS,
  isAllowedOrigin,
  mergeVary,
} from '../src/gateway/cors.js';
import { registerGatewayRoutes } from '../src/gateway/index.js';
import { createTestDb, testConfig, type TestDb } from './helpers.js';

const ALLOWED = 'https://app.example.com';
const DISALLOWED = 'https://evil.example';

/* ------------------------------------------------------------------ fixtures */

interface MockUpstream {
  baseUrl: string;
  close(): Promise<void>;
}

const upstreams: MockUpstream[] = [];

/** Loopback provider: JSON for a buffered request, one SSE frame for a streaming one. */
async function startUpstream(): Promise<MockUpstream> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { stream?: boolean };
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
        res.end();
        return;
      }
      const payload = JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        choices: [],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
      res.end(payload);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const upstream: MockUpstream = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  upstreams.push(upstream);
  return upstream;
}

function config(dir: string, origins: string[]): AppConfig {
  return { ...testConfig(dir), gatewayCorsOrigins: origins };
}

interface CORSApp {
  app: FastifyInstance;
  ctx: AppContext;
  db: TestDb;
  base: string;
  apiKey: string;
  /** Active-request counter sampled by a root `onSend` hook while each reply is sent. */
  activeSamples: number[];
}

let current: CORSApp | null = null;

async function boot(origins: string[]): Promise<CORSApp> {
  const db = createTestDb('okr-cors-');
  db.repo.upsertModel({ id: 'test/model', name: 'Test Model' });
  const apiKey = db.repo.createApiKey('cors-tests').plaintext;
  const app = Fastify({ logger: false });
  const activeSamples: number[] = [];
  // Root hook inherited by the gateway scope: it samples the counter while the reply is
  // still being sent, which is the only place a preflight increment would be visible
  // (the release happens on socket close, after `onSend`).
  app.addHook('onSend', async (_request, _reply, payload) => {
    activeSamples.push(getActiveRequests());
    return payload;
  });
  const ctx: AppContext = {
    config: config(db.dataDir, origins),
    db: db.handle,
    repo: db.repo,
    events: new EventBus(),
    logger: app.log,
    startedAt: Date.now(),
  };
  await registerGatewayRoutes(app, ctx);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  current = { app, ctx, db, base: `http://127.0.0.1:${port}`, apiKey, activeSamples };
  return current;
}

afterEach(async () => {
  if (current !== null) {
    await current.app.close();
    // The gateway counter is shared module state; every request must release it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    current.db.cleanup();
    current = null;
  }
  for (const upstream of upstreams.splice(0)) await upstream.close();
});

function gatewayFetch(
  base: string,
  apiKey: string | null,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (apiKey !== null) headers.set('authorization', `Bearer ${apiKey}`);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${base}${path}`, { ...init, headers });
}

/* ------------------------------------------------------------ config parsing */

describe('parseCorsOrigins (C1)', () => {
  it('defaults to disabled for unset, empty and comma-only values', () => {
    expect(parseCorsOrigins(undefined)).toEqual([]);
    expect(parseCorsOrigins('')).toEqual([]);
    expect(parseCorsOrigins('   ')).toEqual([]);
    expect(parseCorsOrigins(',,')).toEqual([]);
  });

  it('accepts exact http(s) origins, trims and dedupes them', () => {
    expect(parseCorsOrigins('https://app.example.com')).toEqual(['https://app.example.com']);
    expect(parseCorsOrigins(' http://localhost:5173 , https://app.example.com , http://localhost:5173 ')).toEqual([
      'http://localhost:5173',
      'https://app.example.com',
    ]);
    expect(parseCorsOrigins('https://app.example.com,')).toEqual(['https://app.example.com']);
  });

  it('rejects every non-bare-origin entry at boot', () => {
    for (const bad of [
      '*',
      'https://*',
      'https://*.example.com',
      'app.example.com',
      'https://app.example.com/',
      'https://app.example.com/dashboard',
      'https://app.example.com?x=1',
      'https://app.example.com#frag',
      'https://user:pass@app.example.com',
      'ftp://app.example.com',
      'file:///tmp/app',
      'https://app.example.com:999999999',
      'HTTPS://app.example.com',
      'https://app example.com',
      'null',
    ]) {
      expect(() => parseCorsOrigins(bad), bad).toThrow(/not a bare http\(s\) origin/);
    }
  });

  it('never echoes the rejected value into the error message', () => {
    let message = '';
    try {
      parseCorsOrigins('https://ok.example.com,https://secret-value.example.com/path');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('entry 2');
    expect(message).not.toContain('secret-value');
  });

  it('caps the allowlist size', () => {
    const many = Array.from({ length: GATEWAY_CORS_MAX_ORIGINS + 1 }, (_, index) => `https://o${index}.example.com`);
    expect(() => parseCorsOrigins(many.join(','))).toThrow(/more than/);
  });
});

/* ---------------------------------------------------------------- helpers */

describe('CORS matching helpers (C1)', () => {
  it('only ever accepts an exact allowlist member (never a wildcard)', () => {
    expect(isAllowedOrigin([ALLOWED], ALLOWED)).toBe(true);
    expect(isAllowedOrigin([ALLOWED], '*')).toBe(false);
    expect(isAllowedOrigin([ALLOWED], 'https://app.example.com.evil.example')).toBe(false);
    expect(isAllowedOrigin([ALLOWED], 'https://APP.example.com')).toBe(false);
    expect(isAllowedOrigin([ALLOWED], ALLOWED.toLowerCase() + '/')).toBe(false);
    expect(isAllowedOrigin([ALLOWED], undefined)).toBe(false);
    expect(isAllowedOrigin([], ALLOWED)).toBe(false);
  });

  it('merges Vary without duplicating Origin', () => {
    expect(mergeVary(undefined, 'Origin')).toBe('Origin');
    expect(mergeVary('', 'Origin')).toBe('Origin');
    expect(mergeVary('Accept-Encoding', 'Origin')).toBe('Accept-Encoding, Origin');
    expect(mergeVary('accept-encoding, origin', 'Origin')).toBe('accept-encoding, origin');
    expect(mergeVary(['accept-encoding'], 'Origin')).toBe('accept-encoding, Origin');
  });

  it('sanitizes reflected access-control-request-headers', () => {
    expect(allowedRequestHeaders(undefined)).toBe(CORS_DEFAULT_ALLOWED_HEADERS);
    expect(allowedRequestHeaders('authorization, content-type')).toBe('authorization, content-type');
    expect(allowedRequestHeaders('Authorization,Authorization,X-Stainless-Lang')).toBe(
      'authorization, x-stainless-lang',
    );
    // Injection/CRLF attempts are dropped instead of being echoed into a header value.
    expect(allowedRequestHeaders('authorization\r\nx-evil: 1, content-type')).toBe(
      'content-type',
    );
    expect(allowedRequestHeaders('authorization, '.repeat(64))).toBe('authorization');
    expect(allowedRequestHeaders('   ')).toBe(CORS_DEFAULT_ALLOWED_HEADERS);
  });

  it('exposes exactly the router attribution/backoff headers', () => {
    expect(CORS_EXPOSED_HEADERS).toContain('x-opencode-router-request-id');
    expect(CORS_EXPOSED_HEADERS).toContain('x-opencode-router-provider');
    expect(CORS_EXPOSED_HEADERS).toContain('x-opencode-router-cooldown-until');
    expect(CORS_EXPOSED_HEADERS).toContain('retry-after');
    expect(CORS_PREFLIGHT_MAX_AGE_SECONDS).toBeGreaterThan(0);
  });
});

/* -------------------------------------------------------------- preflight */

describe('CORS preflight (C1)', () => {
  it('answers an allowlisted OPTIONS with 204 and the preflight headers, before auth', async () => {
    const { base, ctx, db, activeSamples } = await boot([ALLOWED]);
    const started: unknown[] = [];
    const ended: unknown[] = [];
    ctx.events.onRequestStart((event) => started.push(event));
    ctx.events.onRequestEnd((event) => ended.push(event));

    // No Authorization header: a preflight never carries one.
    const preflight = await fetch(`${base}/v1/chat/completions`, {
      method: 'OPTIONS',
      headers: {
        origin: ALLOWED,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type, x-stainless-lang',
      },
    });

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(preflight.headers.get('vary')).toBe('Origin');
    expect(preflight.headers.get('access-control-allow-methods')).toContain('POST');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('x-stainless-lang');
    expect(preflight.headers.get('access-control-max-age')).toBe(String(CORS_PREFLIGHT_MAX_AGE_SECONDS));
    expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();

    // Documented exception: no log row, no request events, no active-request bump.
    expect(db.repo.listLogs({}).total).toBe(0);
    expect(started).toHaveLength(0);
    expect(ended).toHaveLength(0);
    // The counter hook never ran: the reply was sent with the counter still at 0. (A
    // final-state check alone would also read 0 after an inc/dec pair.)
    expect(activeSamples).toEqual([0]);
    expect(getActiveRequests()).toBe(0);
  });

  it('keeps a bodyless auth rejection a 401 even with a second onSend hook installed', async () => {
    // Regression guard: the CORS `onSend` hook must stay synchronous. Two *async* onSend
    // hooks deferred the reply write by one microtask too many, so the auth rejection lost
    // the race against `runPreParsing` and GET/HEAD/OPTIONS were re-handled by their route
    // handler (wrong 200/405 with the auth error body, i.e. a double send).
    const { base, db } = await boot([ALLOWED]);
    for (const origin of [undefined, ALLOWED, DISALLOWED]) {
      const response = await fetch(`${base}/v1/models`, {
        headers: origin === undefined ? {} : { origin },
      });
      const body = (await response.json()) as { error?: { code?: string } };
      expect(response.status, `origin=${origin ?? 'none'}`).toBe(401);
      expect(body.error?.code, `origin=${origin ?? 'none'}`).toBe('missing_api_key');
      // An actual auth rejection still echoes an allowlisted origin (and only that one).
      const allowOrigin = response.headers.get('access-control-allow-origin');
      if (origin === ALLOWED) expect(allowOrigin).toBe(ALLOWED);
      else expect(allowOrigin).toBeNull();
    }
    // One row per rejected request, no duplicates from a second send.
    expect(db.repo.listLogs({}).total).toBe(3);
  });

  it('answers a preflight on the models route too', async () => {
    const { base } = await boot([ALLOWED]);
    const response = await fetch(`${base}/v1/models`, { method: 'OPTIONS', headers: { origin: ALLOWED } });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED);
  });

  it('leaves a disallowed-origin OPTIONS exactly as it was before CORS', async () => {
    const { base, apiKey, db } = await boot([ALLOWED]);
    const anonymous = await fetch(`${base}/v1/chat/completions`, {
      method: 'OPTIONS',
      headers: { origin: DISALLOWED },
    });
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get('access-control-allow-origin')).toBeNull();

    const before = db.repo.listLogs({}).total;
    const authenticated = await fetch(`${base}/v1/chat/completions`, {
      method: 'OPTIONS',
      headers: { origin: DISALLOWED, authorization: `Bearer ${apiKey}` },
    });
    await authenticated.text();
    expect(authenticated.status).toBe(405);
    expect(authenticated.headers.get('allow')).toBe('POST');
    expect(authenticated.headers.get('access-control-allow-origin')).toBeNull();
    // Still an ordinary client request on this path: one row, as before.
    expect(db.repo.listLogs({}).total).toBe(before + 1);
  });

  it('does nothing when CORS is disabled', async () => {
    const { base, apiKey, db } = await boot([]);
    const response = await fetch(`${base}/v1/chat/completions`, {
      method: 'OPTIONS',
      headers: { origin: ALLOWED },
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(response.headers.get('vary')).toBeNull();

    const authenticated = await fetch(`${base}/v1/models`, {
      headers: { origin: ALLOWED, authorization: `Bearer ${apiKey}` },
    });
    await authenticated.json();
    expect(authenticated.status).toBe(200);
    expect(authenticated.headers.get('access-control-allow-origin')).toBeNull();
    expect(authenticated.headers.get('vary')).toBeNull();
    // Both requests are ordinary client requests with CORS off: the anonymous OPTIONS
    // got its 401 row and the models read its 200 row.
    expect(db.repo.listLogs({}).total).toBe(2);
  });
});

/* -------------------------------------------------------- actual responses */

describe('CORS on actual gateway responses (C1)', () => {
  it('echoes an allowlisted origin on metadata and error responses with vary: origin', async () => {
    const { base, apiKey } = await boot([ALLOWED]);
    const models = await fetch(`${base}/v1/models`, {
      headers: { origin: ALLOWED, authorization: `Bearer ${apiKey}` },
    });
    await models.json();
    expect(models.status).toBe(200);
    // Control: an ordinary request *is* counted (the sample point is meaningful).
    expect(current!.activeSamples).toContain(1);
    expect(models.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(models.headers.get('vary')).toBe('Origin');
    expect(models.headers.get('access-control-expose-headers')).toContain('x-opencode-router-request-id');

    const bad = await gatewayFetch(base, apiKey, '/v1/chat/completions', {
      method: 'POST',
      headers: { origin: ALLOWED },
      body: JSON.stringify({ messages: [] }),
    });
    const badBody = (await bad.json()) as { error?: { code?: string } };
    expect(bad.status).toBe(400);
    expect(badBody.error?.code).toBe('model_required');
    expect(bad.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(bad.headers.get('vary')).toBe('Origin');
  });

  it('adds the headers to a hijacked buffered proxied reply', async () => {
    const upstream = await startUpstream();
    const { base, apiKey, db } = await boot([ALLOWED]);
    db.repo.createProvider({ id: 'p1', name: 'p1', baseUrl: upstream.baseUrl, apiKey: 'sk-p', priority: 1 });

    const response = await gatewayFetch(base, apiKey, '/v1/chat/completions', {
      method: 'POST',
      headers: { origin: ALLOWED },
      body: JSON.stringify({ model: 'test/model', messages: [{ role: 'user', content: 'hi' }] }),
    });
    await response.json();
    expect(response.status).toBe(200);
    expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(response.headers.get('vary')).toBe('Origin');
    expect(response.headers.get('access-control-expose-headers')).toContain('x-opencode-router-provider');
  });

  it('adds the headers to a hijacked streamed proxied reply', async () => {
    const upstream = await startUpstream();
    const { base, apiKey, db } = await boot([ALLOWED]);
    db.repo.createProvider({ id: 'p1', name: 'p1', baseUrl: upstream.baseUrl, apiKey: 'sk-p', priority: 1 });

    const response = await gatewayFetch(base, apiKey, '/v1/chat/completions', {
      method: 'POST',
      headers: { origin: ALLOWED },
      body: JSON.stringify({ model: 'test/model', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    const text = await response.text();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    expect(text).toContain('data:');
    expect(response.headers.get('access-control-allow-origin')).toBe(ALLOWED);
    expect(response.headers.get('vary')).toBe('Origin');
    expect(response.headers.get('access-control-expose-headers')).toContain('retry-after');
  });

  it('never adds CORS headers when the dashboard/session scope is used', async () => {
    // The CORS hook is encapsulated in the gateway scope: the root not-found/dashboard
    // path must not gain access-control-* headers even for an allowlisted origin.
    const { base } = await boot([ALLOWED]);
    const response = await fetch(`${base}/dashboard`, {
      headers: { origin: ALLOWED },
      redirect: 'manual',
    });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});