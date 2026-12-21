import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { isSecureRequest } from '../../src/admin/session.js';
import { HttpError, httpBaseUrl, validateSetting } from '../../src/admin/util.js';
import { isValidScryptHash } from '../../src/util/crypto.js';
import { nextBoundary, rewriteSseFrame } from '../../src/gateway/payload-rewrite.js';
import { SseParser } from '../../src/util/sse.js';
import { joinUrl, upstreamFetch } from '../../src/util/upstream.js';
import { createTestDb, testConfig } from '../helpers.js';
import { makeLog } from '../support/fixtures.js';

const servers: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of servers.splice(0)) await close();
});

describe('BUG-09 scrypt parameter validation', () => {
  const validKey = 'A'.repeat(43);
  it('rejects OpenSSL-invalid N/r combinations that cannot verify', () => {
    expect(isValidScryptHash(`scrypt$65536$1$1$c2FsdHNhbHRzYWx0c2FsdA$${validKey}`)).toBe(false);
    expect(isValidScryptHash(`scrypt$131072$1$1$c2FsdHNhbHRzYWx0c2FsdA$${validKey}`)).toBe(false);
  });
});

describe('BUG-11 provider URL query/fragment handling', () => {
  it('preserves trailing slash in query credentials', () => {
    expect(httpBaseUrl('https://api.example.com/v1?token=abc/')).toBe('https://api.example.com/v1?token=abc/');
    expect(httpBaseUrl('https://api.example.com/v1//')).toBe('https://api.example.com/v1');
  });

  it('rejects fragments', () => {
    expect(() => httpBaseUrl('https://api.example.com/v1#frag')).toThrow(HttpError);
  });

  it('joinUrl ignores or strips a legacy fragment before appending the route', () => {
    expect(joinUrl('https://api.example.com/v1#frag', '/models')).toBe('https://api.example.com/v1/models');
  });
});

describe('BUG-12 header-safe upstream user agent', () => {
  it('rejects non-Latin-1 characters', () => {
    expect(() => validateSetting('upstream_user_agent', 'router 🤖')).toThrow(HttpError);
    expect(validateSetting('upstream_user_agent', 'router/1.0 (safe)')).toBe('router/1.0 (safe)');
  });
});

describe('BUG-27 upstreamFetch reserved headers are case-insensitive', () => {
  it('strips attacker-supplied reserved names without breaking Content-Length', async () => {
    let captured: IncomingMessage['headers'] | null = null;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      captured = req.headers;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        }),
    );
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const upstream = await upstreamFetch({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'real-key',
      path: '/chat/completions',
      body: { model: 'm' },
      headers: {
        Authorization: 'Bearer attacker',
        'X-Api-Key': 'attacker-key',
        'Content-Length': '999',
        Host: 'evil.example',
        'X-Keep': 'yes',
      },
      timeoutMs: 2_000,
    });
    await upstream.response.text();
    upstream.dispose();
    const received = captured as IncomingMessage['headers'] | null;
    expect(received?.['authorization']).toBe('Bearer real-key');
    expect(received?.['x-api-key']).toBe('real-key');
    // Fetch recomputes the length for the serialized JSON body instead of trusting 999.
    expect(received?.['content-length']).toBe('13');
    expect(received?.host).toBe(`127.0.0.1:${port}`);
    expect(received?.['x-keep']).toBe('yes');
  });
});

describe('BUG-28 SSE mixed line-ending boundaries', () => {
  it('recognizes LF+CR and CRLF+CR as blank-line boundaries', () => {
    expect(nextBoundary(Buffer.from('data: 1\n\r'))).toEqual({ index: 7, length: 2 });
    expect(nextBoundary(Buffer.from('data: 1\r\n\r'))).toEqual({ index: 7, length: 3 });
  });

  it('SseParser emits both frames for these boundaries', () => {
    const parser = new SseParser();
    expect(parser.push('data: a\n\rdata: b\r\n\r\n').map((message) => message.data)).toEqual(['a', 'b']);
    const second = new SseParser();
    expect(second.push('data: a\r\r\ndata: b\r\n\r\n').map((message) => message.data)).toEqual(['a', 'b']);
  });
});

describe('BUG-32 x_opencode leading whitespace', () => {
  it('strips x_opencode with leading JSON whitespace/tab', () => {
    const spaced = rewriteSseFrame('data:  {"id":"x","x_opencode":{"a":1}}');
    expect(spaced).not.toContain('x_opencode');
    expect(JSON.parse(spaced.slice(6).trim())).toEqual({ id: 'x' });
    const tabbed = rewriteSseFrame('data:\t{"id":"x","x_opencode":{"a":1}}');
    expect(tabbed).not.toContain('x_opencode');
  });
});

describe('BUG-35/36 percentile and stats grouping', () => {
  it('uses nearest-rank for even sample counts', () => {
    const db = createTestDb('okr-pct-');
    try {
      for (let index = 1; index <= 20; index += 1) {
        db.repo.insertLog(makeLog({ id: `p${index}`, latencyMs: index, ts: Date.now() - 1_000 }));
      }
      const stats = db.repo.statsOverview(3_600_000, 60_000, 0);
      expect(stats.totals.p50LatencyMs).toBe(10);
      expect(stats.totals.p95LatencyMs).toBe(19);
    } finally {
      db.cleanup();
    }
  });

  it('groups NULL and literal unknown/empty values into one normalized row', () => {
    const db = createTestDb('okr-group-');
    try {
      const now = Date.now() - 1_000;
      db.repo.insertLog(makeLog({ id: 'a', model: null, keyId: null, ts: now }));
      db.repo.insertLog(makeLog({ id: 'b', model: 'unknown', keyId: '', ts: now + 1 }));
      const stats = db.repo.statsOverview(3_600_000, 60_000, 0);
      expect(stats.byModel.filter((row) => row.model === 'unknown')).toHaveLength(1);
      expect(stats.byModel.find((row) => row.model === 'unknown')?.requests).toBe(2);
      expect(stats.byKey.filter((row) => row.keyId === '')).toHaveLength(1);
    } finally {
      db.cleanup();
    }
  });
});

describe('BUG-39 uppercase PUBLIC_URL scheme', () => {
  it('forces Secure cookies for a case-insensitive HTTPS public URL', () => {
    const dir = createTestDb('okr-secure-');
    try {
      const ctx = {
        config: { ...testConfig(dir.dataDir), publicUrl: 'HTTPS://router.example.com' },
      } as Parameters<typeof isSecureRequest>[1];
      expect(isSecureRequest({ protocol: 'http' } as Parameters<typeof isSecureRequest>[0], ctx)).toBe(true);
    } finally {
      dir.cleanup();
    }
  });
});
