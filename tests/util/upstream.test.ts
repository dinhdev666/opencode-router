import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../../src/util/errors.js';
import {
  joinUrl,
  readCappedBody,
  readJsonBody,
  readTruncatedText,
  redactUrl,
  upstreamFetch,
} from '../../src/util/upstream.js';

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

  it('A-08: keeps a base query string and appends a path query with &', () => {
    expect(joinUrl('https://host/v1?key=x', '/messages')).toBe('https://host/v1/messages?key=x');
    expect(joinUrl('https://host/v1?key=x', '/messages?beta=true')).toBe(
      'https://host/v1/messages?beta=true&key=x',
    );
    expect(joinUrl('https://host/v1?', '/messages')).toBe('https://host/v1/messages');
    expect(joinUrl('https://host', '/messages?beta=true')).toBe('https://host/messages?beta=true');
  });
});

describe('provider credential validation (A-10)', () => {
  it('A-10: fails with a fixed 502 that never embeds an invalid key', async () => {
    const hits: string[] = [];
    const server = await listen((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const key = 'sk-bad\u0001key';
    const error = await upstreamFetch({
      baseUrl: server.base,
      apiKey: key,
      path: '/chat/completions',
      body: { model: 'm' },
      timeoutMs: 2_000,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(502);
    expect((error as ApiError).code).toBe('invalid_provider_credentials');
    expect((error as ApiError).message).toBe('Provider credentials are invalid');
    expect((error as ApiError).message).not.toContain('sk-bad');
    expect((error as ApiError).message).not.toContain('\u0001');
    // The malformed credential never reached the network.
    expect(hits).toEqual([]);
  });

  it('A-10: strips CR/LF/NUL from the key before building the auth headers', async () => {
    let captured: IncomingMessage['headers'] | null = null;
    const server = await listen((req, res) => {
      captured = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'sk-abc\r\nx-injected: 1\0',
      path: '/chat/completions',
      body: { model: 'm' },
      timeoutMs: 2_000,
    });
    await response.response.text();
    response.dispose();

    expect(captured).not.toBeNull();
    expect(captured!['x-injected']).toBeUndefined();
    expect(captured!['authorization']).toBe('Bearer sk-abcx-injected: 1');
    expect(captured!['x-api-key']).toBe('sk-abcx-injected: 1');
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

  it('never follows redirects, even if a legacy caller asks for follow', async () => {
    const hits: string[] = [];
    const target = await listen((req, res) => {
      hits.push(req.url ?? '');
      hits.push(String(req.headers['x-api-key'] ?? 'no-key'));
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
      ...({ redirect: 'follow' } as object),
    });
    expect(response.status).toBe(307);
    expect(hits).toEqual([]);
    response.dispose();
  });
});

describe('readTruncatedText', () => {
  it('returns the leading prefix even when declared Content-Length exceeds the cap', async () => {
    const body = '{"error":{"message":"useful provider detail that must survive"}}';
    const response = new Response(body, {
      status: 400,
      headers: { 'content-length': '999999', 'content-type': 'application/json' },
    });
    const text = await readTruncatedText(response, 48);
    expect(text).toBe(body.slice(0, 48));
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
    const raw = Buffer.from('{\n  "model": "x", "big": 9007199254740993, "esc": "\\u00e9", "spaced" :  [1,  2]  }');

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
    expect(received[0]!.equals(raw)).toBe(true);
  });

  it('keeps invalid UTF-8 bytes intact when forwarding a Buffer body (GW-08)', async () => {
    const received: Buffer[] = [];
    const server = await listen(async (req, res) => {
      received.push(await bodyOf(req));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    // `\xff` is not valid UTF-8: a string round-trip would turn it into U+FFFD.
    const raw = Buffer.concat([
      Buffer.from('{"model":"m","messages":[{"role":"user","content":"'),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}]}'),
    ]);

    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'sk-secret',
      path: '/chat/completions',
      rawBody: raw,
      timeoutMs: 2_000,
    });
    await response.response.text();
    response.dispose();

    expect(received[0]!.equals(raw)).toBe(true);
    expect(received[0]!.includes(0xef)).toBe(false); // no U+FFFD replacement bytes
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
describe('upstreamFetch request headers (GW-06/GW-07)', () => {
  interface Captured {
    base: string;
    headers: () => IncomingMessage['headers'] | null;
  }

  const headerServers: Array<{ close(): Promise<void> }> = [];
  afterEach(async () => {
    for (const server of headerServers.splice(0)) await server.close();
  });

  async function capture(): Promise<Captured> {
    let headers: IncomingMessage['headers'] | null = null;
    const server = await listen((req, res) => {
      headers = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    headerServers.push(server);
    return { base: server.base, headers: () => headers };
  }

  it('defaults accept to application/json for a non-streaming call', async () => {
    const server = await capture();
    const response = await upstreamFetch({ baseUrl: server.base, apiKey: 'k', path: '/chat/completions', body: {} });
    await response.response.text();
    response.dispose();
    expect(server.headers()?.accept).toBe('application/json');
  });

  it('defaults accept to text/event-stream for a streaming call', async () => {
    const server = await capture();
    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'k',
      path: '/chat/completions',
      body: { stream: true },
      stream: true,
    });
    await response.response.text();
    response.dispose();
    expect(server.headers()?.accept).toBe('text/event-stream');
  });

  it('keeps a client-supplied accept header', async () => {
    const server = await capture();
    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'k',
      path: '/chat/completions',
      body: {},
      stream: true,
      headers: { accept: 'application/x-custom' },
    });
    await response.response.text();
    response.dispose();
    expect(server.headers()?.accept).toBe('application/x-custom');
  });

  it('only defaults anthropic-version on the Anthropic surface', async () => {
    const openai = await capture();
    const first = await upstreamFetch({ baseUrl: openai.base, apiKey: 'k', path: '/chat/completions', body: {} });
    await first.response.text();
    first.dispose();
    expect(openai.headers()?.['anthropic-version']).toBeUndefined();

    const anthropic = await capture();
    const second = await upstreamFetch({
      baseUrl: anthropic.base,
      apiKey: 'k',
      path: '/messages',
      body: {},
      anthropic: true,
    });
    await second.response.text();
    second.dispose();
    expect(anthropic.headers()?.['anthropic-version']).toBe('2023-06-01');
  });

  it('lets a client-supplied anthropic-version win over the default', async () => {
    const server = await capture();
    const response = await upstreamFetch({
      baseUrl: server.base,
      apiKey: 'k',
      path: '/messages',
      body: {},
      anthropic: true,
      headers: { 'anthropic-version': '2025-01-01' },
    });
    await response.response.text();
    response.dispose();
    expect(server.headers()?.['anthropic-version']).toBe('2025-01-01');
  });
});

describe('readJsonBody size cap (A4)', () => {
  it('A4: parses an unbounded body exactly as before', async () => {
    expect(await readJsonBody(new Response('{"data":[1]}'))).toEqual({ data: [1] });
    expect(await readJsonBody(new Response('   '))).toBeNull();
    expect(await readJsonBody(new Response('not json'))).toBe('not json');
  });

  it('A4: rejects a body that exceeds the cap while reading', async () => {
    const error = await readJsonBody(new Response(JSON.stringify({ pad: 'x'.repeat(2_048) })), 1_024).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('upstream_response_too_large');
    expect((error as ApiError).status).toBe(502);
  });

  it('A4: refuses an oversized declared content-length before buffering', async () => {
    const response = new Response('{"data":[]}', { headers: { 'content-length': '9999' } });
    const error = await readJsonBody(response, 1_024).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('upstream_response_too_large');
  });

  it('O07: ignores a non-digit content-length instead of misreading it', async () => {
    // `Number('1e9')` is finite, so the old check treated an exponent (and a comma-joined
    // list as NaN) as an oversized declared length. Only the strict digit form is a real
    // content-length; anything else falls through to the streaming cap, which still passes a
    // small body through unchanged.
    for (const declared of ['1e9', '4, 4', '+4096', '4096.5']) {
      const response = new Response('{"a":1}', { headers: { 'content-length': declared } });
      expect(await readJsonBody(response, 1_024), declared).toEqual({ a: 1 });
    }
    // A genuine oversized declared length is still refused without buffering.
    const oversized = new Response('{"a":1}', { headers: { 'content-length': ' 9999 ' } });
    const error = await readJsonBody(oversized, 1_024).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('upstream_response_too_large');
  });

  it('A4: strips a UTF-8 BOM on the capped path too', async () => {
    expect(await readJsonBody(new Response('\uFEFF{"a":1}'), 1_024)).toEqual({ a: 1 });
  });
});

describe('capped body reads (A2/A3)', () => {
  it('A2: readCappedBody aborts a chunked body as soon as the cap is crossed', async () => {
    let written = 0;
    let closed = false;
    const server = await listen((_req, res) => {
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
    const upstream = await upstreamFetch({ baseUrl: server.base, apiKey: 'k', path: '/x', body: {} });
    const error = await readCappedBody(upstream.response, 1_024).catch((caught: unknown) => caught);
    upstream.dispose();
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('upstream_response_too_large');
    const deadline = Date.now() + 3_000;
    while (!closed && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closed).toBe(true);
    // The whole body would be many MiB; the cap must cancel the upstream long before.
    expect(written).toBeLessThan(2 * 1024 * 1024);
  });

  it('A2: keeps the accepted body byte-identical and the declared-length fast path', async () => {
    const payload = Buffer.from('{"id":"x","pad":"' + 'y'.repeat(500) + '"}');
    const server = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(payload.length) });
      res.end(payload);
    });
    const upstream = await upstreamFetch({ baseUrl: server.base, apiKey: 'k', path: '/x', body: {} });
    await expect(readCappedBody(upstream.response, 1_024)).resolves.toEqual(payload);
    upstream.dispose();

    const declaredServer = await listen((_req, res) => {
      // A declared body larger than the cap must be refused before it is read.
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '9999' });
      res.end('{"id":"x"}');
    });
    const declared = await upstreamFetch({ baseUrl: declaredServer.base, apiKey: 'k', path: '/x', body: {} });
    const error = await readCappedBody(declared.response, 1_024).catch((caught: unknown) => caught);
    declared.dispose();
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe('upstream_response_too_large');
  });

  it('A3: readTruncatedText returns a bounded prefix instead of the whole error body', async () => {
    let written = 0;
    const server = await listen((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      const chunk = Buffer.alloc(64 * 1024, 0x62);
      const pump = (): void => {
        if (res.destroyed || res.writableEnded) return;
        res.write(chunk);
        written += chunk.length;
        setTimeout(pump, 1);
      };
      pump();
    });
    const upstream = await upstreamFetch({ baseUrl: server.base, apiKey: 'k', path: '/x', body: {} });
    const text = await readTruncatedText(upstream.response, 4_096);
    upstream.dispose();
    expect(text).toHaveLength(4_096);
    expect(written).toBeLessThan(2 * 1024 * 1024);
  });
});

describe('redactUrl (GW-12)', () => {
  it('drops userinfo and query string', () => {
    expect(redactUrl('https://user:pass@host.example/v1/chat/completions?key=secret')).toBe(
      'https://host.example/v1/chat/completions',
    );
    expect(redactUrl('https://user@host.example/v1')).toBe('https://host.example/v1');
    expect(redactUrl('https://host.example/v1?api_key=abc')).toBe('https://host.example/v1');
  });

  it('returns unparsable input unchanged', () => {
    expect(redactUrl('not a url')).toBe('not a url');
  });

  it('never exposes credentials in the unreachable-provider error message', async () => {
    // Port 1 on loopback is refused immediately, so the error composes promptly.
    const error = await upstreamFetch({
      baseUrl: 'http://user:pass@127.0.0.1:1/v1?token=secret',
      apiKey: 'k',
      path: '/chat/completions',
      body: {},
      timeoutMs: 1_000,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    const message = (error as ApiError).message;
    expect(message).not.toContain('user:pass');
    expect(message).not.toContain('secret');
    expect(message).toContain('127.0.0.1:1');
  });

  it('A5: clamps a connection error composed from a multi-KB provider URL', async () => {
    const error = await upstreamFetch({
      baseUrl: `http://127.0.0.1:1/${'p'.repeat(8_000)}`,
      apiKey: 'k',
      path: '/chat/completions',
      body: {},
      timeoutMs: 1_000,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    // SPEC §2.6 promises the 500-char clamp for every message; this producer used to bypass it.
    expect((error as ApiError).message.length).toBeLessThanOrEqual(500);
  });
});
