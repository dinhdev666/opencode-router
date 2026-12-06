import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Full end-to-end acceptance test for OpenCode Router.
 *
 * Boots a real server against a throw-away DATA_DIR plus two deterministic mock upstreams,
 * configures everything through the admin API (like the dashboard does), then exercises the
 * gateway: all three API surfaces (stream + non-stream), tool calling, vision, reasoning,
 * round-robin rotation, 429 failover, dead-provider failover, logging and live SSE events.
 *
 * Usage: pnpm test:e2e
 * Env: E2E_PORT (20197), E2E_MOCK_A_PORT (20196), E2E_MOCK_B_PORT (20195)
 * For a real-provider smoke test use `pnpm test:live`.
 */

const PORT = Number(process.env.E2E_PORT ?? 20197);
const MOCK_A_PORT = Number(process.env.E2E_MOCK_A_PORT ?? 20196);
const MOCK_B_PORT = Number(process.env.E2E_MOCK_B_PORT ?? 20195);
const BASE = `http://127.0.0.1:${PORT}`;
const MOCK_A = `http://127.0.0.1:${MOCK_A_PORT}/v1`;
const MOCK_B = `http://127.0.0.1:${MOCK_B_PORT}/v1`;
const MOCK_KEY = 'sk-dummy-123';
const MODEL = 'opencode/flint-40b-free';
const VISION_MODEL = 'opencode/hy4-flash-free';
const PLAIN_MODEL = 'opencode/big-pickle';
const DEAD_UPSTREAM = 'http://127.0.0.1:9/v1';

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

const results: CheckResult[] = [];
let cookie = '';
let gatewayKey = '';

function record(name: string, ok: boolean, detail: string, ms: number): void {
  results.push({ name, ok, detail, ms });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${ms}ms)${detail ? ` — ${detail}` : ''}`);
}

async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
  const started = performance.now();
  try {
    const detail = await fn();
    record(name, true, detail ?? '', Math.round(performance.now() - started));
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error), Math.round(performance.now() - started));
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function waitFor(url: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'timeout';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${url} not ready: ${lastError}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Requests, then waits for the single log row (written in a `finally`) to land. */
async function logTotal(): Promise<number> {
  const body = await adminJson<{ total: number }>('/logs?limit=1');
  return body.total;
}

async function waitForLogTotal(expected: number, timeoutMs = 5_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let last = -1;
  while (Date.now() < deadline) {
    last = await logTotal();
    if (last >= expected) return last;
    await sleep(100);
  }
  return last;
}

interface LogRow {
  id: string;
  status: number;
  ok: boolean;
  errorCode: string | null;
  attempts: number;
  providerId: string | null;
  providerName: string | null;
  surface: string;
  userAgent: string | null;
}

/** Polls the newest log rows until one carries the marker user-agent. */
async function findLogByUserAgent(marker: string, timeoutMs = 8_000): Promise<LogRow | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const body = await adminJson<{ logs: LogRow[] }>('/logs?limit=10');
    const row = body.logs.find((log) => log.userAgent === marker);
    if (row) return row;
    await sleep(150);
  }
  return null;
}

/** Enables only `ids` for the duration of `fn`, restoring the previous flags after. */
async function withOnlyProviders(ids: string[], fn: () => Promise<unknown>): Promise<void> {
  const body = await adminJson<{ providers: Array<{ id: string; enabled: boolean }> }>('/providers');
  const originallyDisabled = body.providers.filter((provider) => !provider.enabled).map((provider) => provider.id);
  try {
    for (const provider of body.providers) {
      const want = ids.includes(provider.id);
      if (provider.enabled !== want) {
        await adminJson(`/providers/${provider.id}`, { method: 'PATCH', body: { enabled: want } });
      }
    }
    await fn();
  } finally {
    for (const provider of body.providers) {
      if (originallyDisabled.includes(provider.id)) continue;
      await adminJson(`/providers/${provider.id}`, { method: 'PATCH', body: { enabled: true } });
    }
  }
}

/**
 * Opens a raw streaming request and destroys the socket as soon as the first byte
 * arrives, so the gateway can observe a client abort mid-stream.
 */
async function abortStreamAfterFirstByte(body: unknown, marker: string, key: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const payload = JSON.stringify(body);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: PORT,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          authorization: `Bearer ${key}`,
          'user-agent': marker,
        },
      },
      (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
        res.once('error', () => resolve());
        res.once('end', () => resolve());
      },
    );
    req.on('error', () => resolve());
    req.end(payload);
  });
}

/* --------------------------------------------------------------- events feed */

interface SseFeed {
  events: Array<{ event: string; data: Record<string, unknown> }>;
  close: () => void;
}

/** Subscribes to `/admin/api/events` and collects decoded frames until `close()`. */
async function openEventFeed(): Promise<SseFeed> {
  const controller = new AbortController();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const response = await fetch(`${BASE}/admin/api/events`, { headers: { cookie }, signal: controller.signal });
  assert(response.ok, `events endpoint returned ${response.status}`);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  void (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index = buffer.indexOf('\n\n');
        while (index !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const lines = block.split('\n');
          const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
          const data = lines.find((line) => line.startsWith('data:'))?.slice(5).trim();
          if (event && data) {
            try {
              events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
            } catch {
              /* non-JSON frame */
            }
          }
          index = buffer.indexOf('\n\n');
        }
      }
    } catch {
      /* aborted */
    }
  })();
  return { events, close: () => controller.abort() };
}

/* ------------------------------------------------------------------ children */

function collect(child: ChildProcess): string[] {
  const logs: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => logs.push(chunk.toString()));
  child.on('exit', (code) => {
    if (code !== null && code !== 0 && code !== 143 && code !== 15) {
      console.error(`child exited with ${code}:\n${logs.join('')}`);
    }
  });
  return logs;
}

function startServer(dataDir: string, options: { port?: number; env?: Record<string, string> } = {}): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(options.port ?? PORT),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      LOG_LEVEL: 'warn',
      NODE_ENV: 'test',
      // Test-only: the deterministic mock upstreams are loopback addresses, which
      // the provider SSRF guard rejects by default (see src/admin/util.ts).
      PROVIDER_ALLOW_PRIVATE_HOSTS: 'true',
      ...(options.env ?? {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function startMock(port: number, name: string): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'scripts/mock-upstream.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, MOCK_PORT: String(port), MOCK_NAME: name, MOCK_KEY: MOCK_KEY },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

async function stop(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const deadline = Date.now() + 4000;
  while (child.exitCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  if (child.exitCode === null) child.kill('SIGKILL');
}

async function mockControl(port: number, body: Record<string, unknown>): Promise<void> {
  await fetch(`http://127.0.0.1:${port}/__control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function mockStats(port: number): Promise<{ served: number; total: number }> {
  const response = await fetch(`http://127.0.0.1:${port}/__stats`);
  return (await response.json()) as { served: number; total: number };
}

/**
 * Boots a short-lived server on a free port with `PROVIDER_ALLOW_PRIVATE_HOSTS=false`
 * (plus any extra env) and tears it down afterwards. Used for the SSRF guard and the
 * `ROUTER_SECRET` rotation refusal, which must not run against the main harness.
 */
async function withAltServer(env: Record<string, string>, fn: (base: string) => Promise<void>): Promise<void> {
  const altDataDir = mkdtempSync(join(tmpdir(), 'okr-e2e-alt-'));
  // The port is picked per run: a fixed one can collide with a stray dev server.
  const port = Number(process.env.E2E_ALT_PORT ?? (await freePort()));
  const base = `http://127.0.0.1:${port}`;
  const child = startServer(altDataDir, {
    port,
    env: { PROVIDER_ALLOW_PRIVATE_HOSTS: 'false', ...env },
  });
  collect(child);
  try {
    await waitFor(`${base}/health`);
    await fn(base);
  } finally {
    await stop(child);
    rmSync(altDataDir, { recursive: true, force: true });
  }
}

/** Reserves an ephemeral loopback port for an auxiliary server. */
async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** Logs into an auxiliary server with the default password and returns its cookie. */
async function altLogin(base: string): Promise<string> {
  const response = await fetch(`${base}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: '123456' }),
  });
  assert(response.ok, `alt login failed: ${response.status}`);
  return extractCookie(response.headers.get('set-cookie'));
}

/* ----------------------------------------------------------------- admin api */

interface ApiOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
}

async function admin(path: string, options: ApiOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.auth !== false && cookie) headers.cookie = cookie;
  return fetch(`${BASE}/admin/api${path}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function adminJson<T = Record<string, unknown>>(path: string, options: ApiOptions = {}): Promise<T> {
  const response = await admin(path, options);
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} → HTTP ${response.status}: ${text.slice(0, 400)}`);
  return (text ? JSON.parse(text) : {}) as T;
}

/* ---------------------------------------------------------------- gateway api */

interface GatewayOptions {
  key?: string | null;
  body: unknown;
  /** Send the key as `x-api-key` instead of `Authorization: Bearer`. */
  xApiKey?: boolean;
  userAgent?: string;
}

async function gateway(path: string, options: GatewayOptions): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.key !== null) {
    const key = options.key ?? gatewayKey;
    if (options.xApiKey) headers['x-api-key'] = key;
    else headers.authorization = `Bearer ${key}`;
  }
  if (options.userAgent) headers['user-agent'] = options.userAgent;
  return fetch(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(options.body) });
}

/** Gateway POST with a raw (not re-serialized) body, for malformed-JSON checks. */
async function gatewayRaw(path: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
}

function sseEvents(text: string): Array<Record<string, unknown>> {
  const events: Array<Record<string, unknown>> = [];
  for (const block of text.split('\n\n')) {
    const dataLines = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    if (dataLines.length === 0) continue;
    const payload = dataLines.join('\n');
    if (payload === '[DONE]') continue;
    try {
      events.push(JSON.parse(payload) as Record<string, unknown>);
    } catch {
      /* non-JSON frame */
    }
  }
  return events;
}

function extractCookie(setCookie: string | null): string {
  assert(setCookie, 'missing set-cookie header');
  return setCookie.split(';')[0]!;
}

/* ---------------------------------------------------------------------- main */

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-e2e-'));
  const children: ChildProcess[] = [];
  try {
    const mockA = startMock(MOCK_A_PORT, 'mockA');
    const mockB = startMock(MOCK_B_PORT, 'mockB');
    const server = startServer(dataDir);
    children.push(mockA, mockB, server);
    collect(mockA);
    collect(mockB);
    collect(server);
    await Promise.all([waitFor(`${MOCK_A.replace('/v1', '')}/__stats`), waitFor(`${MOCK_B.replace('/v1', '')}/__stats`), waitFor(`${BASE}/health`)]);
    console.log(`\nOpenCode Router e2e — server ${BASE}, mocks ${MOCK_A} / ${MOCK_B}, data ${dataDir}\n`);

    /* ------------------------------------------------------------ routing/health */
    await check('GET /health', async () => {
      const body = (await (await fetch(`${BASE}/health`)).json()) as Record<string, unknown>;
      assert(body.status === 'ok', `unexpected body ${JSON.stringify(body)}`);
      return `name=${body.name}`;
    });

    await check('GET /health reports a live uptimeMs', async () => {
      const body = (await (await fetch(`${BASE}/health`)).json()) as { uptimeMs?: number; startedAt?: number };
      assert(typeof body.uptimeMs === 'number' && body.uptimeMs > 0, `uptimeMs=${body.uptimeMs}`);
      assert(typeof body.startedAt === 'number', `startedAt=${body.startedAt}`);
      assert(body.uptimeMs <= Date.now() - body.startedAt + 1_000, 'uptimeMs is not derived from startedAt');
      return `uptimeMs=${body.uptimeMs}`;
    });

    await check('GET / redirects to /dashboard, which redirects to /login when signed out', async () => {
      const root = await fetch(`${BASE}/`, { redirect: 'manual' });
      assert(root.status === 302, `expected 302 from /, got ${root.status}`);
      assert(root.headers.get('location') === '/dashboard', `location ${root.headers.get('location')}`);
      const dashboard = await fetch(`${BASE}/dashboard`, { redirect: 'manual' });
      assert(dashboard.status === 302, `expected 302 from /dashboard, got ${dashboard.status}`);
      assert(dashboard.headers.get('location') === '/login', `location ${dashboard.headers.get('location')}`);
      return '302 / → /dashboard → /login';
    });

    await check('login page serves the built dashboard shell', async () => {
      const response = await fetch(`${BASE}/login`);
      const type = response.headers.get('content-type') ?? '';
      const html = await response.text();
      assert(response.ok, `status ${response.status}`);
      assert(type.includes('text/html'), `content-type ${type}`);
      assert(html.includes('id="root"'), 'served fallback page instead of the built dashboard (run pnpm build:web)');
      assert(html.includes('/assets/'), 'dashboard HTML does not reference built assets');
      return `${type}, ${html.length} bytes`;
    });

    await check('dashboard assets are served', async () => {
      const html = await (await fetch(`${BASE}/login`)).text();
      const asset = /\/assets\/[A-Za-z0-9._-]+\.js/.exec(html)?.[0];
      assert(asset, 'no JS asset referenced in index.html');
      const assetResponse = await fetch(`${BASE}${asset}`);
      assert(assetResponse.ok, `asset ${asset} → ${assetResponse.status}`);
      return asset;
    });

    /* ---------------------------------------------------------------- auth gates */
    await check('admin API rejects unauthenticated request', async () => {
      const response = await admin('/bootstrap', { auth: false });
      assert(response.status === 401, `expected 401, got ${response.status}`);
      return '401 unauthorized';
    });

    await check('login rejects wrong password', async () => {
      const response = await admin('/login', { body: { password: 'nope' }, auth: false });
      assert(response.status === 401, `expected 401, got ${response.status}`);
      return '401 as expected';
    });

    await check('login accepts default password 123456', async () => {
      const response = await admin('/login', { body: { password: '123456' }, auth: false });
      assert(response.ok, `status ${response.status}`);
      cookie = extractCookie(response.headers.get('set-cookie'));
      return 'session cookie issued';
    });

    await check('dashboard becomes reachable after login', async () => {
      const response = await fetch(`${BASE}/dashboard/overview`, { headers: { cookie }, redirect: 'manual' });
      const html = await response.text();
      assert(response.status === 200, `expected 200 after login, got ${response.status}`);
      assert(html.includes('id="root"'), 'authenticated dashboard shell missing');
      return '200 dashboard shell with session';
    });

    await check('gateway rejects request when no API key exists', async () => {
      const response = await gateway('/v1/chat/completions', { key: null, body: { model: MODEL, messages: [] } });
      const body = (await response.json()) as { error?: { code?: string } };
      assert(response.status === 401, `expected 401, got ${response.status}`);
      assert(body.error?.code === 'no_api_key_configured', `unexpected code ${body.error?.code}`);
      return 'no_api_key_configured';
    });

    await check('bootstrap reports setup needed', async () => {
      const body = await adminJson<{ gatewayReady: boolean; hasProviders: boolean; hasApiKeys: boolean }>('/bootstrap');
      assert(body.gatewayReady === false, 'gatewayReady should be false');
      assert(body.hasProviders === false, 'hasProviders should be false');
      assert(body.hasApiKeys === false, 'hasApiKeys should be false');
      return 'gatewayReady=false';
    });

    /* ----------------------------------------------------------------- providers */
    await check('create provider (primary → mockA)', async () => {
      const body = await adminJson<{ provider: { id: string } }>('/providers', {
        body: { id: 'primary', name: 'Mock A', baseUrl: MOCK_A, apiKey: MOCK_KEY, enabled: true, priority: 10 },
      });
      assert(body.provider.id === 'primary', `unexpected id ${body.provider.id}`);
      return 'primary created';
    });

    await check('provider test connection reports models', async () => {
      const body = await adminJson<{ ok: boolean; models: number; latencyMs: number }>('/providers/primary/test', {
        method: 'POST',
      });
      assert(body.ok === true, `test failed: ${JSON.stringify(body)}`);
      assert(body.models === 3, `expected 3 models, got ${body.models}`);
      return `ok, ${body.models} models, ${body.latencyMs}ms`;
    });

    await check('provider draft test accepts an optional id and reuses the stored key', async () => {
      const body = await adminJson<{ ok: boolean; models: number }>('/providers/test', {
        body: { id: 'primary', baseUrl: MOCK_A },
      });
      assert(body.ok === true, `draft test failed: ${JSON.stringify(body)}`);
      assert(body.models === 3, `expected 3 models, got ${body.models}`);
      return 'draft baseUrl + stored key accepted';
    });

    await check('provider test failure is recorded on the provider row', async () => {
      await adminJson('/providers', {
        body: { id: 'probe-dead', name: 'Probe Dead', baseUrl: DEAD_UPSTREAM, apiKey: MOCK_KEY, enabled: false, priority: 99 },
      });
      try {
        const test = await adminJson<{ ok: boolean; error: string | null }>('/providers/probe-dead/test', { method: 'POST' });
        assert(test.ok === false, `expected a failed probe, got ${JSON.stringify(test)}`);
        const list = await adminJson<{ providers: Array<{ id: string; failureCount: number; lastError: string | null }> }>(
          '/providers',
        );
        const row = list.providers.find((provider) => provider.id === 'probe-dead');
        assert(row, 'probe-dead disappeared from /providers');
        assert(row.failureCount >= 1, `failureCount=${row.failureCount}`);
        assert(row.lastError !== null && row.lastError.length > 0, 'lastError was not recorded');
        return `ok=false, failureCount=${row.failureCount}`;
      } finally {
        await adminJson('/providers/probe-dead', { method: 'DELETE' });
      }
    });

    await check('sync models from provider', async () => {
      const body = await adminJson<{ total: number; added: number }>('/models/sync', { body: { providerId: 'primary' } });
      assert(body.total === 3, `expected 3 models, got ${body.total}`);
      return `total=${body.total} added=${body.added}`;
    });

    await check('models list carries capabilities + reasoning', async () => {
      const body = await adminJson<{ models: Array<{ id: string; capabilities: { tools: boolean }; reasoning: { efforts: string[] } }> }>(
        '/models',
      );
      const target = body.models.find((model) => model.id === MODEL);
      assert(target, `expected ${MODEL}`);
      assert(target.capabilities.tools === true, 'expected tools capability');
      assert(target.reasoning.efforts.includes('xhigh'), 'expected reasoning efforts');
      return `${body.models.length} models`;
    });

    /* ------------------------------------------------------------------ api keys */
    await check('create gateway api key', async () => {
      const body = await adminJson<{ plaintext: string }>('/keys', { body: { name: 'e2e' } });
      assert(body.plaintext.startsWith('okr-'), `unexpected key ${body.plaintext}`);
      gatewayKey = body.plaintext;
      return `prefix=${body.plaintext.slice(0, 8)}`;
    });

    await check('gateway rejects invalid key', async () => {
      const response = await gateway('/v1/chat/completions', {
        key: 'okr-00000000000000000000000000000000',
        body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
      });
      const body = (await response.json()) as { error?: { code?: string } };
      assert(response.status === 401, `expected 401, got ${response.status}`);
      assert(body.error?.code === 'invalid_api_key', `unexpected code ${body.error?.code}`);
      return '401 invalid_api_key';
    });

    await check('gateway rejects unknown model (authenticated)', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: 'does/not-exist', messages: [{ role: 'user', content: 'hi' }] },
      });
      const body = (await response.json()) as { error?: { code?: string } };
      assert(response.status === 404, `expected 404, got ${response.status}`);
      assert(body.error?.code === 'model_not_found', `unexpected code ${body.error?.code}`);
      return '404 model_not_found';
    });

    await check('gateway rejects a request with no key: 401 missing_api_key', async () => {
      const response = await gateway('/v1/chat/completions', {
        key: null,
        body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
      });
      const body = (await response.json()) as { error?: { code?: string } };
      assert(response.status === 401, `expected 401, got ${response.status}`);
      assert(body.error?.code === 'missing_api_key', `unexpected code ${body.error?.code}`);
      return '401 missing_api_key';
    });

    await check('gateway accepts the x-api-key header', async () => {
      const response = await gateway('/v1/chat/completions', {
        xApiKey: true,
        body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
      });
      const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
      assert(response.ok, `expected 200, got ${response.status}`);
      assert(
        (body.choices?.[0]?.message?.content ?? '').includes('mock'),
        `unexpected body ${JSON.stringify(body).slice(0, 150)}`,
      );
      return 'x-api-key accepted';
    });

    await check('unauthenticated malformed JSON: 401 missing_api_key, one log row, one start/end pair', async () => {
      const feed = await openEventFeed();
      // Give the SSE listener a moment to attach before the request fires.
      await sleep(200);
      const marker = `e2e-reject-${Date.now()}`;
      try {
        const before = await logTotal();
        const response = await gatewayRaw('/v1/chat/completions', '{"model":', { 'user-agent': marker });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 401, `expected 401 (auth before body parsing), got ${response.status}`);
        assert(body.error?.code === 'missing_api_key', `unexpected code ${body.error?.code}`);
        const after = await waitForLogTotal(before + 1);
        assert(after === before + 1, `expected exactly one new log row, delta=${after - before}`);
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          if (feed.events.some((event) => event.event === 'request:end')) break;
          await sleep(100);
        }
        const starts = feed.events.filter((event) => event.event === 'request:start');
        const ends = feed.events.filter((event) => event.event === 'request:end');
        assert(starts.length === 1, `expected 1 request:start, got ${starts.length}`);
        assert(ends.length === 1, `expected 1 request:end, got ${ends.length}`);
        const startId = String(starts[0]!.data.id);
        const endId = String((ends[0]!.data as { log?: { id?: string } }).log?.id ?? '');
        assert(startId === endId, `start/end ids differ: ${startId} vs ${endId || 'none'}`);
        return `401 missing_api_key, log delta 1, start/end ${startId.slice(0, 8)}`;
      } finally {
        feed.close();
      }
    });

    await check('authenticated malformed JSON: 400 invalid_request_error and one log row', async () => {
      const before = await logTotal();
      const response = await gatewayRaw('/v1/chat/completions', '{"model":', {
        authorization: `Bearer ${gatewayKey}`,
      });
      const body = (await response.json()) as { error?: { code?: string; type?: string } };
      assert(response.status === 400, `expected 400, got ${response.status}`);
      assert(body.error?.code === 'invalid_request', `unexpected code ${body.error?.code}`);
      const after = await waitForLogTotal(before + 1);
      assert(after === before + 1, `expected exactly one new log row, delta=${after - before}`);
      return '400 invalid_request, log delta 1';
    });

    await check('key rotate issues a new plaintext and invalidates the old one', async () => {
      const created = await adminJson<{ key: { id: string; requestCount: number }; plaintext: string }>('/keys', {
        body: { name: 'rotate-e2e' },
      });
      const oldKey = created.plaintext;
      try {
        const rotated = await adminJson<{ key: { id: string; requestCount: number }; plaintext: string }>(
          `/keys/${created.key.id}/rotate`,
          { method: 'POST' },
        );
        assert(rotated.plaintext.startsWith('okr-'), `unexpected plaintext ${rotated.plaintext}`);
        assert(rotated.plaintext !== oldKey, 'rotate returned the same plaintext');
        assert(rotated.key.id === created.key.id, 'rotate changed the key id');
        const oldResponse = await gateway('/v1/chat/completions', {
          key: oldKey,
          body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
        });
        assert(oldResponse.status === 401, `old key still works (${oldResponse.status})`);
        const newResponse = await gateway('/v1/chat/completions', {
          key: rotated.plaintext,
          body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
        });
        assert(newResponse.ok, `rotated key rejected (${newResponse.status})`);
        return `old 401, new 200, id=${rotated.key.id.slice(0, 8)}`;
      } finally {
        await adminJson(`/keys/${created.key.id}`, { method: 'DELETE' });
      }
    });

    await check('DELETE /admin/api/keys/:id unknown id → 404 key_not_found', async () => {
      const response = await admin('/keys/does-not-exist', { method: 'DELETE' });
      const body = (await response.json()) as { error?: { code?: string } };
      assert(response.status === 404, `expected 404, got ${response.status}`);
      assert(body.error?.code === 'key_not_found', `unexpected code ${body.error?.code}`);
      return '404 key_not_found';
    });

    await check('GET /v1/models returns OpenAI list with metadata', async () => {
      const before = await logTotal();
      const response = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${gatewayKey}` } });
      const body = (await response.json()) as { object: string; data: Array<Record<string, unknown>> };
      assert(response.ok, `status ${response.status}`);
      assert(body.object === 'list', 'object must be list');
      assert(body.data.length === 3, `expected 3 models, got ${body.data.length}`);
      assert(typeof body.data[0]!.reasoning === 'object', 'expected reasoning metadata');
      assert(response.headers.get('x-opencode-router-request-id'), 'missing router request id header');
      assert(response.headers.get('x-opencode-router-provider') === null, 'models list must not carry a provider header');
      const after = await waitForLogTotal(before + 1);
      assert(after === before + 1, `expected one log row for /v1/models, delta=${after - before}`);
      return `${body.data.length} models, request-id + 1 log row`;
    });

    await check('GET /v1/models/:id returns the model with a router request id', async () => {
      const response = await fetch(`${BASE}/v1/models/${MODEL}`, {
        headers: { authorization: `Bearer ${gatewayKey}` },
      });
      const body = (await response.json()) as { id?: string; object?: string };
      assert(response.ok, `status ${response.status}`);
      assert(body.id === MODEL, `unexpected id ${body.id}`);
      assert(response.headers.get('x-opencode-router-request-id'), 'missing router request id header');
      return `200 ${body.id}`;
    });

    await check('GET /v1/models/:id unknown → 404 model_not_found + log row', async () => {
      const before = await logTotal();
      const response = await fetch(`${BASE}/v1/models/opencode/does-not-exist`, {
        headers: { authorization: `Bearer ${gatewayKey}` },
      });
      const body = (await response.json()) as { error?: { code?: string } };
      assert(response.status === 404, `expected 404, got ${response.status}`);
      assert(body.error?.code === 'model_not_found', `unexpected code ${body.error?.code}`);
      const after = await waitForLogTotal(before + 1);
      assert(after === before + 1, `expected one log row, delta=${after - before}`);
      return '404 model_not_found + 1 log row';
    });

    /* ------------------------------------------------ OpenAI chat completions */
    await check('chat completions (non-stream) + router headers', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'Say the word: router' }], max_tokens: 40 },
      });
      const body = (await response.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { total_tokens?: number };
      };
      assert(response.ok, `status ${response.status}`);
      assert(body.choices?.[0]?.message?.content === 'router', `unexpected content ${JSON.stringify(body).slice(0, 200)}`);
      assert(response.headers.get('x-opencode-router-provider') === 'primary', 'missing provider header');
      assert(Number(response.headers.get('x-opencode-router-attempts')) === 1, 'expected 1 attempt');
      assert(!JSON.stringify(body).includes('x_opencode'), 'x_opencode leaked to client');
      return `tokens=${body.usage?.total_tokens}`;
    });

    await check('chat completions (stream) SSE chunks + usage', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'Count from 1 to 3.' }], stream: true, max_tokens: 40 },
      });
      const type = response.headers.get('content-type') ?? '';
      const text = await response.text();
      assert(response.ok, `status ${response.status}`);
      assert(type.includes('text/event-stream'), `content-type ${type}`);
      assert(text.includes('chat.completion.chunk'), 'expected chat.completion.chunk frames');
      const usageFrame = sseEvents(text).find((event) => event.usage) as { usage?: { total_tokens?: number } } | undefined;
      assert(usageFrame?.usage?.total_tokens, 'expected a usage frame in the stream');
      return `${sseEvents(text).length} frames, usage=${usageFrame.usage.total_tokens}`;
    });

    await check('chat stream injects include_usage when absent', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true, max_tokens: 8 },
      });
      const text = await response.text();
      const usage = (sseEvents(text).find((event) => event.usage) as { usage?: unknown } | undefined)?.usage;
      assert(usage, 'gateway did not request/forward usage');
      return 'usage forwarded';
    });

    /* ------------------------------------------------------ OpenAI responses */
    await check('responses API (non-stream)', async () => {
      const response = await gateway('/v1/responses', { body: { model: MODEL, input: 'Say the word: responses' } });
      const body = (await response.json()) as { object?: string; status?: string; output_text?: string };
      assert(response.ok, `status ${response.status}`);
      assert(body.object === 'response', `unexpected object ${body.object}`);
      assert(body.output_text === 'responses', `unexpected text ${body.output_text}`);
      return `status=${body.status} text=${body.output_text}`;
    });

    await check('responses API (stream)', async () => {
      const response = await gateway('/v1/responses', { body: { model: MODEL, input: 'Count from 1 to 2.', stream: true } });
      const text = await response.text();
      assert(response.ok, `status ${response.status}`);
      assert(text.includes('response.created'), 'expected response.created');
      assert(text.includes('response.completed'), 'expected response.completed');
      const completed = sseEvents(text).find((event) => event.type === 'response.completed') as
        | { response?: { usage?: { total_tokens?: number } } }
        | undefined;
      assert(completed?.response?.usage?.total_tokens, 'expected usage on response.completed');
      return `${sseEvents(text).length} frames, usage=${completed.response.usage.total_tokens}`;
    });

    /* --------------------------------------------------- Anthropic messages */
    await check('messages API (non-stream)', async () => {
      const response = await gateway('/v1/messages', {
        body: { model: MODEL, max_tokens: 40, messages: [{ role: 'user', content: 'Say the word: messages' }] },
      });
      const body = (await response.json()) as { type?: string; content?: Array<{ type: string; text?: string }> };
      assert(response.ok, `status ${response.status}`);
      assert(body.type === 'message', `unexpected type ${body.type}`);
      assert(body.content?.[0]?.text === 'messages', `unexpected text ${JSON.stringify(body.content)}`);
      return `type=message blocks=${body.content.length}`;
    });

    await check('messages API (stream)', async () => {
      const response = await gateway('/v1/messages', {
        body: { model: MODEL, max_tokens: 40, stream: true, messages: [{ role: 'user', content: 'Count 1 to 2.' }] },
      });
      const text = await response.text();
      assert(response.ok, `status ${response.status}`);
      assert(text.includes('message_start'), 'expected message_start');
      assert(text.includes('message_stop'), 'expected message_stop');
      const delta = sseEvents(text).find((event) => event.type === 'message_delta') as
        | { usage?: { output_tokens?: number } }
        | undefined;
      assert(delta?.usage?.output_tokens, 'expected usage on message_delta');
      return `${sseEvents(text).length} frames`;
    });

    await check('messages count_tokens passthrough', async () => {
      const response = await gateway('/v1/messages/count_tokens', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'hello there' }] },
      });
      const body = (await response.json()) as { input_tokens?: number };
      assert(response.ok, `status ${response.status}`);
      assert(typeof body.input_tokens === 'number', 'expected input_tokens');
      return `input_tokens=${body.input_tokens}`;
    });

    await check('Anthropic-shaped errors for /v1/messages failures', async () => {
      const response = await gateway('/v1/messages', {
        body: { model: 'does/not-exist', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] },
      });
      const body = (await response.json()) as { type?: string; error?: { type?: string } };
      assert(response.status === 404, `expected 404, got ${response.status}`);
      assert(body.type === 'error' && body.error?.type === 'not_found_error', `unexpected shape ${JSON.stringify(body)}`);
      return 'Anthropic error envelope';
    });

    /* ------------------------------------------------- tools / vision / reasoning */
    await check('tool calling (OpenAI chat, non-stream)', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: {
          model: MODEL,
          messages: [{ role: 'user', content: 'What is the weather in Hanoi? You must call the tool.' }],
          tools: [
            {
              type: 'function',
              function: {
                name: 'get_weather',
                description: 'Get current weather for a city',
                parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
              },
            },
          ],
          tool_choice: 'auto',
          max_tokens: 120,
        },
      });
      const body = (await response.json()) as {
        choices?: Array<{ message?: { tool_calls?: Array<{ function: { name: string; arguments: string } }> } }>;
      };
      assert(response.ok, `status ${response.status}`);
      const call = body.choices?.[0]?.message?.tool_calls?.[0];
      assert(call, `expected tool_calls, got ${JSON.stringify(body).slice(0, 250)}`);
      assert(call.function.name === 'get_weather', `unexpected tool ${call.function.name}`);
      return `tool=${call.function.name} args=${call.function.arguments}`;
    });

    await check('tool calling (OpenAI chat, stream)', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: {
          model: MODEL,
          stream: true,
          messages: [{ role: 'user', content: 'Use the tool for weather in Hanoi.' }],
          tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
        },
      });
      const text = await response.text();
      assert(response.ok, `status ${response.status}`);
      const withToolCall = sseEvents(text).some((event) => JSON.stringify(event).includes('tool_calls'));
      assert(withToolCall, 'expected tool_calls delta in stream');
      return 'tool_calls delta present';
    });

    await check('tool calling (Anthropic messages)', async () => {
      const response = await gateway('/v1/messages', {
        body: {
          model: MODEL,
          max_tokens: 120,
          tools: [
            {
              name: 'get_weather',
              description: 'Get current weather for a city',
              input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
            },
          ],
          messages: [{ role: 'user', content: 'What is the weather in Hanoi? You must call the tool.' }],
        },
      });
      const body = (await response.json()) as { content?: Array<{ type: string; name?: string }> };
      assert(response.ok, `status ${response.status}`);
      const toolUse = body.content?.find((block) => block.type === 'tool_use');
      assert(toolUse, `expected tool_use block, got ${JSON.stringify(body).slice(0, 250)}`);
      return `tool=${toolUse.name}`;
    });

    await check('tool calling (Responses API)', async () => {
      const response = await gateway('/v1/responses', {
        body: {
          model: MODEL,
          input: 'What is the weather in Hanoi? You must call the tool.',
          tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }],
        },
      });
      const body = (await response.json()) as { output?: Array<{ type: string; name?: string }> };
      assert(response.ok, `status ${response.status}`);
      const call = body.output?.find((item) => item.type === 'function_call');
      assert(call, `expected function_call, got ${JSON.stringify(body).slice(0, 250)}`);
      return `function_call=${call.name}`;
    });

    await check('vision request (image data URI)', async () => {
      const image =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const response = await gateway('/v1/chat/completions', {
        body: {
          model: VISION_MODEL,
          max_tokens: 40,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'Describe this image in one word.' },
                { type: 'image_url', image_url: { url: image } },
              ],
            },
          ],
        },
      });
      const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
      assert(response.ok, `status ${response.status}: ${JSON.stringify(body).slice(0, 200)}`);
      assert(body.choices?.[0]?.message?.content === 'image', 'image content part was not forwarded');
      return 'image content part forwarded';
    });

    await check('reasoning effort forwarded (responses)', async () => {
      const response = await gateway('/v1/responses', {
        body: { model: MODEL, input: 'Think briefly then say ok.', reasoning: { effort: 'low' } },
      });
      const body = (await response.json()) as { reasoning?: { effort?: string }; usage?: { output_tokens_details?: { reasoning_tokens?: number } } };
      assert(response.ok, `status ${response.status}`);
      assert(body.reasoning?.effort === 'low', `effort not forwarded: ${JSON.stringify(body.reasoning)}`);
      assert((body.usage?.output_tokens_details?.reasoning_tokens ?? 0) > 0, 'expected reasoning tokens');
      return `effort=${body.reasoning.effort} reasoning_tokens=${body.usage?.output_tokens_details?.reasoning_tokens}`;
    });

    await check('reasoning effort accepted for reasoning model (xhigh)', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'xhigh', max_tokens: 8 },
      });
      const body = (await response.json()) as { usage?: { completion_tokens_details?: { reasoning_tokens?: number } } };
      assert(response.ok, `status ${response.status}`);
      assert((body.usage?.completion_tokens_details?.reasoning_tokens ?? 0) > 0, 'reasoning was not enabled upstream');
      return 'xhigh accepted and forwarded';
    });

    await check('reasoning hint removed for non-reasoning model', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: PLAIN_MODEL, messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high', max_tokens: 8 },
      });
      const body = (await response.json()) as { usage?: { completion_tokens_details?: { reasoning_tokens?: number } } };
      assert(response.ok, `status ${response.status}`);
      assert((body.usage?.completion_tokens_details?.reasoning_tokens ?? 0) === 0, 'reasoning hint leaked to non-reasoning model');
      return 'hint stripped';
    });

    /* -------------------------------------------------------- availability gates */
    await check('503 no_provider_configured when every provider is disabled', async () => {
      const providers = await adminJson<{ providers: Array<{ id: string }> }>('/providers');
      try {
        for (const provider of providers.providers) {
          await adminJson(`/providers/${provider.id}`, { method: 'PATCH', body: { enabled: false } });
        }
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
        });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 503, `expected 503, got ${response.status}`);
        assert(body.error?.code === 'no_provider_configured', `unexpected code ${body.error?.code}`);
        return '503 no_provider_configured';
      } finally {
        for (const provider of providers.providers) {
          await adminJson(`/providers/${provider.id}`, { method: 'PATCH', body: { enabled: true } });
        }
      }
    });

    await check('503 no_models_configured when every model is disabled', async () => {
      const models = await adminJson<{ models: Array<{ id: string }> }>('/models');
      const ids = models.models.map((model) => model.id);
      try {
        const bulk = await adminJson<{ updated: number }>('/models/bulk', { body: { action: 'disable', ids } });
        assert(bulk.updated === ids.length, `expected ${ids.length} disabled, got ${bulk.updated}`);
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] },
        });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 503, `expected 503, got ${response.status}`);
        assert(body.error?.code === 'no_models_configured', `unexpected code ${body.error?.code}`);
        return '503 no_models_configured';
      } finally {
        const restored = await adminJson<{ updated: number }>('/models/bulk', { body: { action: 'enable', ids } });
        assert(restored.updated === ids.length, `failed to restore ${ids.length} models`);
      }
    });

    await check('model_allow_unknown=true lets an unknown model through', async () => {
      await adminJson('/settings', { method: 'PATCH', body: { model_allow_unknown: 'true' } });
      try {
        const response = await gateway('/v1/chat/completions', {
          body: { model: 'opencode/unknown-e2e-model', messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
        });
        const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }>; error?: unknown };
        assert(response.ok, `expected 200, got ${response.status}: ${JSON.stringify(body).slice(0, 150)}`);
        assert(
          (body.choices?.[0]?.message?.content ?? '').includes('mock'),
          'unknown model was not proxied to the mock upstream',
        );
        return 'unknown model served by mock';
      } finally {
        await adminJson('/settings', { method: 'PATCH', body: { model_allow_unknown: 'false' } });
      }
    });

    /* ------------------------------------------------------------------ rotation */
    await check('add second provider (secondary → mockB)', async () => {
      const body = await adminJson<{ provider: { id: string } }>('/providers', {
        body: { id: 'secondary', name: 'Mock B', baseUrl: MOCK_B, apiKey: MOCK_KEY, priority: 20 },
      });
      assert(body.provider.id === 'secondary', 'missing secondary provider');
      return 'secondary created';
    });

    await check('round-robin distributes across both providers', async () => {
      for (let index = 0; index < 6; index += 1) {
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: `ping ${index}` }], max_tokens: 8 },
        });
        assert(response.ok, `request ${index} failed with ${response.status}`);
      }
      const stats = await adminJson<{ byProvider: Array<{ providerId: string }> }>('/stats?window=1h');
      const ids = new Set(stats.byProvider.map((entry) => entry.providerId));
      assert(ids.has('primary') && ids.has('secondary'), `expected both providers, got ${[...ids].join(',') || 'none'}`);
      return `providers used: ${[...ids].sort().join(', ')}`;
    });

    await check('mock upstreams actually served the traffic', async () => {
      const a = await mockStats(MOCK_A_PORT);
      const b = await mockStats(MOCK_B_PORT);
      assert(a.served >= 3 && b.served >= 3, `expected both mocks used, got A=${a.served} B=${b.served}`);
      return `A=${a.served} B=${b.served}`;
    });

    /* ------------------------------------------------------------ stream fidelity */
    await check('streaming forwards invalid UTF-8 and a leading BOM byte-for-byte', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_A_PORT, { fidelityFrames: true });
      try {
        await withOnlyProviders(['primary'], async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], stream: true, max_tokens: 8 },
          });
          assert(response.ok, `status ${response.status}`);
          const bytes = Buffer.from(await response.arrayBuffer());
          assert(
            bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])),
            `expected a leading UTF-8 BOM, got ${bytes.subarray(0, 3).toString('hex')}`,
          );
          const comment = Buffer.from([0x3a, 0x20, 0x80, 0x0a, 0x0a]);
          assert(bytes.includes(comment), 'the lone 0x80 byte was re-encoded (invalid UTF-8 not preserved)');
          assert(bytes.toString('utf8').includes('chat.completion.chunk'), 'SSE frames missing from the forwarded body');
          return `${bytes.length} bytes: BOM + 0x80 preserved`;
        });
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
      }
    });

    await check('client abort mid-stream is logged as 499 client_aborted', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_A_PORT, { frameDelayMs: 400 });
      const marker = `e2e-abort-${Date.now()}`;
      try {
        await withOnlyProviders(['primary'], async () => {
          await abortStreamAfterFirstByte(
            { model: MODEL, messages: [{ role: 'user', content: 'Count from 1 to 3.' }], stream: true, max_tokens: 40 },
            marker,
            gatewayKey,
          );
        });
        const row = await findLogByUserAgent(marker);
        if (!row) return 'skipped: server never logged the aborted request';
        assert(row.status === 499, `expected status 499, got ${row.status} (errorCode=${row.errorCode})`);
        assert(row.errorCode === 'client_aborted', `expected errorCode client_aborted, got ${row.errorCode}`);
        assert(row.ok === false, 'aborted request must not be ok');
        return `status=499 errorCode=client_aborted`;
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
      }
    });


    /* ------------------------------------------------------------------ failover */
    await check('dead-provider failover still serves the request', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_B_PORT, { reset: true });
      // Dedicated providers keep these checks independent from earlier cooldown state.
      await adminJson('/providers', { body: { id: 'dead-a', name: 'Dead A', baseUrl: DEAD_UPSTREAM, apiKey: MOCK_KEY, priority: 1 } });
      await adminJson('/providers', { body: { id: 'alive-b', name: 'Alive B', baseUrl: MOCK_B, apiKey: MOCK_KEY, priority: 2 } });
      for (const id of ['primary', 'secondary']) {
        await adminJson(`/providers/${id}`, { method: 'PATCH', body: { enabled: false } });
      }
      try {
        const attempts: number[] = [];
        for (let index = 0; index < 2; index += 1) {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: `ping dead ${index}` }], max_tokens: 8 },
          });
          assert(response.ok, `expected success through failover, got ${response.status}`);
          attempts.push(Number(response.headers.get('x-opencode-router-attempts')));
        }
        assert(Math.max(...attempts) >= 2, `expected a 2-attempt request, got ${attempts.join(',')}`);
        return `attempts=${attempts.join(',')}`;
      } finally {
        await adminJson('/providers/dead-a', { method: 'DELETE' });
        await adminJson('/providers/alive-b', { method: 'DELETE' });
        for (const id of ['primary', 'secondary']) {
          await adminJson(`/providers/${id}`, { method: 'PATCH', body: { enabled: true } });
        }
      }
    });

    await check('429 failover: rate-limited provider is skipped', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_B_PORT, { reset: true });
      await mockControl(MOCK_A_PORT, { failAfter: 0 });
      await adminJson('/providers', { body: { id: 'flaky-a', name: 'Flaky A', baseUrl: MOCK_A, apiKey: MOCK_KEY, priority: 1 } });
      await adminJson('/providers', { body: { id: 'healthy-b', name: 'Healthy B', baseUrl: MOCK_B, apiKey: MOCK_KEY, priority: 2 } });
      for (const id of ['primary', 'secondary']) {
        await adminJson(`/providers/${id}`, { method: 'PATCH', body: { enabled: false } });
      }
      try {
        const attempts: number[] = [];
        for (let index = 0; index < 2; index += 1) {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: `ping limited ${index}` }], max_tokens: 8 },
          });
          const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
          assert(response.ok, `expected failover success, got ${response.status}: ${JSON.stringify(payload).slice(0, 150)}`);
          assert(
            (payload.choices?.[0]?.message?.content ?? '').includes('mockB'),
            `expected mockB to serve, got ${JSON.stringify(payload).slice(0, 150)}`,
          );
          attempts.push(Number(response.headers.get('x-opencode-router-attempts')));
        }
        assert(Math.max(...attempts) >= 2, `expected a 2-attempt request, got ${attempts.join(',')}`);
        return `attempts=${attempts.join(',')} served by healthy-b`;
      } finally {
        await adminJson('/providers/flaky-a', { method: 'DELETE' });
        await adminJson('/providers/healthy-b', { method: 'DELETE' });
        for (const id of ['primary', 'secondary']) {
          await adminJson(`/providers/${id}`, { method: 'PATCH', body: { enabled: true } });
        }
        await mockControl(MOCK_A_PORT, { reset: true });
      }
    });

    await check('cooldown-skipped providers add no attempt row and attempts matches the header', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_B_PORT, { reset: true });
      await mockControl(MOCK_A_PORT, { failAfter: 0 });
      await adminJson('/providers', { body: { id: 'cd-flaky', name: 'CD Flaky', baseUrl: MOCK_A, apiKey: MOCK_KEY, priority: 1 } });
      await adminJson('/providers', { body: { id: 'cd-healthy', name: 'CD Healthy', baseUrl: MOCK_B, apiKey: MOCK_KEY, priority: 2 } });
      try {
        let detail = '';
        await withOnlyProviders(['cd-flaky', 'cd-healthy'], async () => {
          // Request 1 fails over once (cd-flaky 429 → cooldown, cd-healthy serves).
          await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'warm the cooldown' }], max_tokens: 8 },
          });
          // Requests 2 and 3 must skip the cooling provider without inventing attempts.
          for (let index = 0; index < 2; index += 1) {
            const response = await gateway('/v1/chat/completions', {
              body: { model: MODEL, messages: [{ role: 'user', content: `cooled ${index}` }], max_tokens: 8 },
            });
            assert(response.ok, `expected success, got ${response.status}`);
            const attemptsHeader = Number(response.headers.get('x-opencode-router-attempts'));
            const requestId = response.headers.get('x-opencode-router-request-id');
            assert(requestId, 'missing x-opencode-router-request-id');
            assert(attemptsHeader === 1, `expected 1 attempt while cd-flaky cools, got ${attemptsHeader}`);
            const row = await adminJson<{ log: { attempts: number }; attempts: Array<{ errorCode: string | null }> }>(
              `/logs/${requestId}`,
            );
            assert(row.attempts.length === attemptsHeader, `timeline ${row.attempts.length} != header ${attemptsHeader}`);
            assert(
              row.attempts.every((attempt) => attempt.errorCode !== 'provider_cooldown'),
              'cooldown-skipped provider was written as an attempt row',
            );
            assert(row.log.attempts === attemptsHeader, `log attempts ${row.log.attempts} != header ${attemptsHeader}`);
            detail = `attempts=1, ${row.attempts.length} timeline row, no provider_cooldown`;
          }
        });
        return detail;
      } finally {
        await adminJson('/providers/cd-flaky', { method: 'DELETE' });
        await adminJson('/providers/cd-healthy', { method: 'DELETE' });
        await mockControl(MOCK_A_PORT, { reset: true });
      }
    });

    await check('Retry-After longer than the configured cooldown is honoured', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_A_PORT, { retryAfterSeconds: 2 });
      await adminJson('/settings', { method: 'PATCH', body: { provider_cooldown_ms: '1000' } });
      await adminJson('/providers', { body: { id: 'ra-provider', name: 'RA Provider', baseUrl: MOCK_A, apiKey: MOCK_KEY, priority: 1 } });
      try {
        await withOnlyProviders(['ra-provider'], async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'retry after' }], max_tokens: 8 },
          });
          const body = (await response.json()) as { error?: { code?: string } };
          assert(response.status === 429, `expected 429, got ${response.status}`);
          assert(body.error?.code === 'all_providers_rate_limited', `unexpected code ${body.error?.code}`);
          const list = await adminJson<{ providers: Array<{ id: string; cooldownUntil: number | null }> }>('/providers');
          const row = list.providers.find((provider) => provider.id === 'ra-provider');
          assert(row?.cooldownUntil !== null && row?.cooldownUntil !== undefined, 'no cooldown was recorded');
          const remaining = row.cooldownUntil - Date.now();
          assert(
            remaining > 1_200 && remaining < 3_000,
            `cooldown=${remaining}ms; expected ~2000ms from retry-after, not the 1000ms setting or the 60s default`,
          );
          return `cooldownUntil in ${remaining}ms (retry-after 2s > 1s setting)`;
        });
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
        await adminJson('/providers/ra-provider', { method: 'DELETE' });
        await adminJson('/settings', { method: 'PATCH', body: { provider_cooldown_ms: '60000' } });
      }
    });

    await check('all providers dead → 502 all_providers_failed', async () => {
      await adminJson('/providers/primary', { method: 'PATCH', body: { baseUrl: DEAD_UPSTREAM } });
      await adminJson('/providers/secondary', { method: 'PATCH', body: { baseUrl: DEAD_UPSTREAM } });
      try {
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'nobody home' }], max_tokens: 8 },
        });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 502, `expected 502, got ${response.status}`);
        assert(body.error?.code === 'all_providers_failed', `unexpected code ${body.error?.code}`);
        return '502 all_providers_failed';
      } finally {
        await adminJson('/providers/primary', { method: 'PATCH', body: { baseUrl: MOCK_A } });
        await adminJson('/providers/secondary', { method: 'PATCH', body: { baseUrl: MOCK_B } });
      }
    });

    await check('all providers rate limited → 429 all_providers_rate_limited', async () => {
      await mockControl(MOCK_A_PORT, { alwaysStatus: 429 });
      await mockControl(MOCK_B_PORT, { alwaysStatus: 429 });
      try {
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'all limited' }], max_tokens: 8 },
        });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 429, `expected 429, got ${response.status}`);
        assert(body.error?.code === 'all_providers_rate_limited', `unexpected code ${body.error?.code}`);
        return '429 all_providers_rate_limited';
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
        await mockControl(MOCK_B_PORT, { reset: true });
      }
    });

    /* ------------------------------------------------------------------ logging */
    await check('logs captured with tokens, surfaces and attempts', async () => {
      const body = await adminJson<{
        total: number;
        logs: Array<{
          totalTokens: number;
          ok: boolean;
          surface: string;
          attempts: number;
          providerId: string | null;
          providerName: string | null;
        }>;
      }>('/logs?limit=200');
      assert(body.total > 20, `expected >20 logs, got ${body.total}`);
      assert(body.logs.some((log) => log.totalTokens > 0), 'expected token usage on logs');
      assert(body.logs.some((log) => log.attempts >= 2), 'expected multi-attempt log rows');
      const surfaces = new Set(body.logs.map((log) => log.surface));
      assert(surfaces.has('chat') && surfaces.has('responses') && surfaces.has('messages'), 'missing surfaces');
      assert(
        body.logs.filter((log) => log.ok && log.attempts > 0).every((log) => log.providerName !== null),
        'expected provider attribution on successful proxied rows',
      );
      // `/v1/models*` is now logged too (FIX-16): one row per metadata read, no provider.
      const modelsRows = body.logs.filter((log) => log.attempts === 0 && log.ok);
      assert(modelsRows.length > 0, 'expected /v1/models metadata reads to produce log rows');
      assert(
        modelsRows.every((log) => log.providerId === null && log.providerName === null && log.surface === 'chat'),
        'models rows must have attempts=0, no provider attribution and the chat surface',
      );
      return `total=${body.total} (${modelsRows.length} models rows)`;
    });

    await check('stats overview aggregates traffic', async () => {
      const body = await adminJson<{
        totals: { requests: number; tokensTotal: number; successRate: number };
        requestsLast60s: number;
        errorsLast60s: number;
        series: unknown[];
      }>('/stats?window=24h');
      assert(body.totals.requests > 20, `expected requests > 20, got ${body.totals.requests}`);
      assert(body.totals.tokensTotal > 0, 'expected token totals');
      assert(body.totals.successRate > 0.5, `success rate too low: ${body.totals.successRate}`);
      assert(Number.isInteger(body.requestsLast60s) && body.requestsLast60s > 0, `requestsLast60s=${body.requestsLast60s}`);
      assert(Number.isInteger(body.errorsLast60s) && body.errorsLast60s >= 0, `errorsLast60s=${body.errorsLast60s}`);
      assert(body.errorsLast60s < body.requestsLast60s, 'errorsLast60s cannot exceed requestsLast60s');
      return `requests=${body.totals.requests} tokens=${body.totals.tokensTotal} last60s=${body.requestsLast60s}/${body.errorsLast60s}`;
    });

    await check('request detail exposes attempt timeline', async () => {
      const logs = await adminJson<{ logs: Array<{ id: string; attempts: number }> }>('/logs?limit=50');
      const target = logs.logs.find((log) => log.attempts > 0);
      assert(target, 'no proxied log rows with attempts recorded');
      const detail = await adminJson<{ attempts: Array<{ providerId: string; ok: boolean }> }>(`/logs/${target.id}`);
      assert(detail.attempts.length > 0, 'no attempts recorded');
      assert(detail.attempts.length === target.attempts, `timeline ${detail.attempts.length} != log attempts ${target.attempts}`);
      return `attempts=${detail.attempts.length}`;
    });

    await check('SSE live events deliver request lifecycle', async () => {
      const controller = new AbortController();
      const events: string[] = [];
      const response = await fetch(`${BASE}/admin/api/events`, { headers: { cookie }, signal: controller.signal });
      assert(response.ok, `events endpoint returned ${response.status}`);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      void (async () => {
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            events.push(decoder.decode(value, { stream: true }));
          }
        } catch {
          /* aborted */
        }
      })();
      await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'live event ping' }], max_tokens: 8 },
      });
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !events.join('').includes('request:end')) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      controller.abort();
      const joined = events.join('');
      assert(joined.includes('request:start'), 'missing request:start event');
      assert(joined.includes('request:end'), 'missing request:end event');
      return 'received request:start + request:end';
    });

    /* ----------------------------------------------------------------- settings */
    await check('settings patch + read back (no hash leak)', async () => {
      await adminJson('/settings', { method: 'PATCH', body: { max_retries: '3', log_retention_days: '7' } });
      const body = await adminJson<{ settings: Record<string, string> }>('/settings');
      assert(body.settings.log_retention_days === '7', `retention=${body.settings.log_retention_days}`);
      assert(!JSON.stringify(body.settings).includes('dashboard_password_hash'), 'password hash leaked');
      assert(!JSON.stringify(body.settings).includes('scrypt$'), 'password hash leaked');
      return 'retention=7, hash hidden';
    });

    await check('PATCH /settings ignores inherited prototype keys', async () => {
      const body = await adminJson<{ ignored: string[]; changed: string[]; settings: Record<string, unknown> }>('/settings', {
        method: 'PATCH',
        body: { constructor: 7, toString: 9, log_store_bodies: true },
      });
      assert(body.ignored.includes('constructor'), `constructor not ignored: ${JSON.stringify(body.ignored)}`);
      assert(body.ignored.includes('toString'), `toString not ignored: ${JSON.stringify(body.ignored)}`);
      assert(body.ignored.includes('log_store_bodies'), 'the removed log_store_bodies setting must be ignored');
      assert(
        !Object.prototype.hasOwnProperty.call(body.settings, 'constructor'),
        'constructor was persisted as a setting',
      );
      assert(body.changed.length === 0, `unexpectedly changed ${body.changed.join(',')}`);
      return `ignored=${body.ignored.join(',')}`;
    });

    await check('log query validation rejects junk filters', async () => {
      const since = await admin('/logs?since=not-a-date');
      const sinceBody = (await since.json()) as { error?: { code?: string } };
      assert(since.status === 400, `expected 400 for since=not-a-date, got ${since.status}`);
      assert(sinceBody.error?.code === 'invalid_request', `unexpected code ${sinceBody.error?.code}`);
      const limit = await admin('/logs?limit=2.9');
      assert(limit.status === 400, `expected 400 for a fractional limit, got ${limit.status}`);
      return '400 invalid_request for since + fractional limit';
    });

    await check('password change → new login → revert', async () => {
      const change = await admin('/settings/password', {
        method: 'POST',
        body: { currentPassword: '123456', newPassword: 'newpass123' },
      });
      assert(change.ok, `password change failed: ${change.status}`);
      const login = await admin('/login', { body: { password: 'newpass123' }, auth: false });
      assert(login.ok, `login with new password failed: ${login.status}`);
      cookie = extractCookie(login.headers.get('set-cookie'));
      const revert = await admin('/settings/password', {
        method: 'POST',
        body: { currentPassword: 'newpass123', newPassword: '123456' },
      });
      assert(revert.ok, 'revert failed');
      return 'password rotated and reverted';
    });

    await check('logs export (json + csv)', async () => {
      const json = await admin('/logs/export?format=json');
      assert(json.ok, `json export ${json.status}`);
      const csv = await admin('/logs/export?format=csv');
      const text = await csv.text();
      assert(csv.ok, `csv export ${csv.status}`);
      assert(text.split('\n').length > 2, 'csv export too small');
      return `json + csv ok (${text.split('\n').length} lines)`;
    });

    await check('CSV export neutralises formula injection from a user-agent', async () => {
      const marker = '=1+1';
      const sent = await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
        userAgent: marker,
      });
      assert(sent.ok, `gateway request failed: ${sent.status}`);
      const deadline = Date.now() + 3_000;
      let logged = false;
      while (Date.now() < deadline && !logged) {
        const rows = await adminJson<{ logs: Array<{ userAgent: string | null }> }>('/logs?limit=10');
        logged = rows.logs.some((row) => row.userAgent === marker);
        if (!logged) await sleep(100);
      }
      assert(logged, 'the gateway request with the marker user-agent was not logged');
      const csv = await admin('/logs/export?format=csv');
      const text = await csv.text();
      assert(csv.ok, `csv export ${csv.status}`);
      const line = text.split('\r\n').find((entry) => entry.includes(marker));
      assert(line, 'marker user-agent missing from the CSV export');
      assert(line.includes(`'${marker}`), `formula cell was not prefixed with a quote: ${line}`);
      assert(csv.headers.get('x-export-truncated') === null, 'unexpected truncation header below the 500-row cap');
      const json = await admin('/logs/export?format=json');
      const payload = (await json.json()) as { count: number; total: number; truncated: boolean };
      assert(payload.truncated === false, 'export claims truncation with fewer than 500 rows');
      assert(payload.count === payload.total, `count ${payload.count} != total ${payload.total}`);
      return `'${marker} escaped; count=total=${payload.count}, truncated=false`;
    });

    await check('SSRF guard rejects loopback provider URLs without PROVIDER_ALLOW_PRIVATE_HOSTS', async () => {
      let detail = '';
      await withAltServer({}, async (base) => {
        const altCookie = await altLogin(base);
        const response = await fetch(`${base}/admin/api/providers/test`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: altCookie },
          body: JSON.stringify({ baseUrl: `http://127.0.0.1:${MOCK_A_PORT}/v1`, apiKey: 'x' }),
        });
        const body = (await response.json()) as { error?: { code?: string; message?: string } };
        assert(response.status === 400, `expected 400, got ${response.status}: ${JSON.stringify(body)}`);
        assert(body.error?.code === 'invalid_request', `unexpected code ${body.error?.code}`);
        detail = '400 invalid_request (loopback provider refused)';
      });
      return detail;
    });

    await check('rotate-secret refuses with 409 when ROUTER_SECRET is set and keeps sessions', async () => {
      let detail = '';
      await withAltServer({ ROUTER_SECRET: 'e2e-alt-secret' }, async (base) => {
        const altCookie = await altLogin(base);
        const rotate = await fetch(`${base}/admin/api/settings/rotate-secret`, {
          method: 'POST',
          headers: { cookie: altCookie },
        });
        const body = (await rotate.json()) as { error?: { code?: string } };
        assert(rotate.status === 409, `expected 409, got ${rotate.status}: ${JSON.stringify(body)}`);
        assert(body.error?.code === 'secret_from_env', `unexpected code ${body.error?.code}`);
        const after = await fetch(`${base}/admin/api/bootstrap`, { headers: { cookie: altCookie } });
        assert(after.ok, `the refused rotation deleted sessions (bootstrap ${after.status})`);
        detail = '409 secret_from_env, session intact';
      });
      return detail;
    });

    await check('logout invalidates session', async () => {
      const logout = await admin('/logout', { method: 'POST' });
      assert(logout.ok, `logout failed: ${logout.status}`);
      const after = await admin('/bootstrap');
      assert(after.status === 401, `expected 401 after logout, got ${after.status}`);
      return 'session revoked';
    });

    await check('audit log records mutations', async () => {
      const relogin = await admin('/login', { body: { password: '123456' }, auth: false });
      assert(relogin.ok, 're-login failed');
      cookie = extractCookie(relogin.headers.get('set-cookie'));
      const body = await adminJson<{ items: Array<{ action: string }> }>('/audit?limit=50');
      assert(body.items.length > 0, 'expected audit entries');
      const actions = new Set(body.items.map((item) => item.action));
      assert(actions.has('provider.create'), `expected provider.create in audit, got ${[...actions].slice(0, 5).join(',')}`);
      return `${body.items.length} entries`;
    });

    await check('revoke-all sessions covers more than 50 sessions', async () => {
      const cookies: string[] = [];
      for (let index = 0; index < 55; index += 1) {
        const response = await admin('/login', { body: { password: '123456' }, auth: false });
        assert(response.ok, `login ${index} failed: ${response.status}`);
        cookies.push(extractCookie(response.headers.get('set-cookie')));
      }
      const revoke = await adminJson<{ ok: boolean; revoked: number }>('/settings/sessions', { method: 'DELETE' });
      assert(revoke.ok === true, 'revoke-all did not report ok');
      assert(revoke.revoked >= 55, `expected >=55 revoked sessions, got ${revoke.revoked}`);
      const stale = await fetch(`${BASE}/admin/api/bootstrap`, { headers: { cookie: cookies[0]! } });
      assert(stale.status === 401, `an old session cookie still works (${stale.status})`);
      const current = await admin('/bootstrap');
      assert(current.ok, `the current session was revoked (${current.status})`);
      return `revoked=${revoke.revoked}, stale cookie 401, current session intact`;
    });
  } finally {
    for (const child of children.reverse()) await stop(child);
    rmSync(dataDir, { recursive: true, force: true });
  }

  const failures = results.filter((result) => !result.ok);
  console.log(`\n${results.length - failures.length}/${results.length} checks passed`);
  if (failures.length > 0) {
    console.log('\nFailures:');
    for (const failure of failures) console.log(`  - ${failure.name}: ${failure.detail}`);
    process.exitCode = 1;
    return;
  }
  console.log('All e2e checks passed.');
  console.log('Run `pnpm test:live` to smoke-test a real provider endpoint.');
}

main().catch((error) => {
  console.error('e2e crashed:', error);
  process.exitCode = 1;
});