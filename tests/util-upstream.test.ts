import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../src/util/errors.js';
import { joinUrl, upstreamFetch } from '../src/util/upstream.js';

interface TestServer {
  base: string;
  server: Server;
  close(): Promise<void>;
}

const servers: TestServer[] = [];

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<TestServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const testServer: TestServer = {
    base: `http://127.0.0.1:${port}/v1`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  servers.push(testServer);
  return testServer;
}

function bodyOf(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

describe('joinUrl', () => {
  it('avoids duplicated slashes and /v1 prefixes', () => {
    expect(joinUrl('https://x.example/v1', '/chat/completions')).toBe('https://x.example/v1/chat/completions');
    expect(joinUrl('https://x.example/v1/', 'chat/completions')).toBe('https://x.example/v1/chat/completions');
    expect(joinUrl('https://x.example', '/v1/models')).toBe('https://x.example/v1/models');
  });
});

describe('upstreamFetch redirects', () => {
  it("does not follow redirects by default (the target is never hit)", async () => {
    const hits: string[] = [];
    const target = await listen((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const origin = await listen((_req, res) => {
      res.writeHead(302, { location: `${target.base}/models` });
      res.end();
    });

    const response = await upstreamFetch({
      baseUrl: origin.base,
      apiKey: 'sk-secret',
      path: '/chat/completions',
      method: 'POST',
      body: { model: 'm' },
      timeoutMs: 2_000,
    });
    expect(response.status).toBe(302);
    expect(response.ok).toBe(false);
    expect(hits).toEqual([]);
    response.dispose();
  });

  it('follows redirects only when explicitly asked', async () => {
    const hits: string[] = [];
    const target = await listen((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const origin = await listen((_req, res) => {
      res.writeHead(307, { location: `${target.base}/chat/completions` });
      res.end();
    });

    const response = await upstreamFetch({
      baseUrl: origin.base,
      apiKey: 'sk-secret',
      path: '/chat/completions',
      method: 'POST',
      body: { model: 'm' },
      timeoutMs: 2_000,
      redirect: 'follow',
    });
    expect(response.status).toBe(200);
    expect(hits).toEqual(['/v1/chat/completions']);
    response.dispose();
  });
});

describe('upstreamFetch bodies', () => {
  it('forwards rawBody byte-for-byte (no JSON round-trip)', async () => {
    const received: Buffer[] = [];
    const server = await listen(async (req, res) => {
      received.push(await bodyOf(req));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const raw = '{\n  "model": "x", "big": 9007199254740993, "esc": "\\u00e9", "spaced" :  [1,  2]  }';

    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'sk-secret',
      path: '/chat/completions',
      rawBody: raw,
      timeoutMs: 2_000,
    });
    expect(response.ok).toBe(true);
    await response.response.text();
    response.dispose();

    expect(received).toHaveLength(1);
    expect(received[0]!.toString('utf8')).toBe(raw);
  });

  it('sends structured bodies as JSON', async () => {
    const received: Buffer[] = [];
    const server = await listen(async (req, res) => {
      received.push(await bodyOf(req));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'sk-secret',
      path: '/chat/completions',
      body: { model: 'm', n: 2 },
      timeoutMs: 2_000,
    });
    await response.response.text();
    response.dispose();
    expect(JSON.parse(received[0]!.toString('utf8'))).toEqual({ model: 'm', n: 2 });
  });
});

describe('upstreamFetch timeouts', () => {
  it('rejects with a 504 upstream_timeout when no headers arrive in time', async () => {
    const server = await listen(() => {
      /* deliberately never respond */
    });
    const started = Date.now();
    await expect(
      upstreamFetch({ baseUrl: server.base, apiKey: 'k', path: '/chat/completions', body: {}, timeoutMs: 300 }),
    ).rejects.toMatchObject({ status: 504, code: 'upstream_timeout' });
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('keeps the deadline alive for a body that stalls after headers', async () => {
    const server = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      // ...and never end the response.
    });
    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'k',
      path: '/chat/completions',
      body: {},
      timeoutMs: 300,
    });
    expect(response.status).toBe(200);

    let settledNormally = false;
    try {
      await response.response.text();
      settledNormally = true;
    } catch {
      /* expected: the deadline aborts the stalled body */
    }
    expect(settledNormally).toBe(false);
    expect(response.abortReason).toBe('upstream timeout');
    response.dispose();
  });

  it('dispose() clears the timeout so a later read is not aborted', async () => {
    const server = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'k',
      path: '/chat/completions',
      body: {},
      timeoutMs: 200,
    });
    response.dispose();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(response.abortReason).toBeNull();
    expect(await response.response.text()).toBe('{"ok":true}');
  });

  it('maps a client abort to a client_aborted ApiError', async () => {
    const server = await listen(() => {
      /* stall */
    });
    const controller = new AbortController();
    const pending = upstreamFetch({
      baseUrl: server.base,
      apiKey: 'k',
      path: '/chat/completions',
      body: {},
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('client_aborted');
    expect((error as ApiError).status).toBe(502);
  });
});