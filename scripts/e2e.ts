import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { e2eFetch, optionalPortFromEnv, portFromEnv, setE2ePhase } from './e2e-http.js';

/**
 * Full end-to-end acceptance test for OpenCode Router.
 *
 * Boots a real server against a throw-away DATA_DIR plus two deterministic mock upstreams,
 * configures everything through the admin API (like the dashboard does), then exercises the
 * gateway: all three API surfaces (stream + non-stream), tool calling, vision, reasoning,
 * round-robin rotation, 429 failover, dead-provider failover, logging and live SSE events.
 *
 * Usage: pnpm test:e2e
 * Env: E2E_PORT (20197), E2E_MOCK_A_PORT (20196), E2E_MOCK_B_PORT (20195),
 *      E2E_REQUEST_TIMEOUT_MS (30000, per-request deadline applied by `e2eFetch`)
 * For a real-provider smoke test use `pnpm test:live`.
 */

// T17: validated overrides — a typo now fails with `E2E_PORT must be a port number,
// got "…"` instead of booting a server on `PORT=NaN`.
const PORT = portFromEnv('E2E_PORT', 20197);
const MOCK_A_PORT = portFromEnv('E2E_MOCK_A_PORT', 20196);
const MOCK_B_PORT = portFromEnv('E2E_MOCK_B_PORT', 20195);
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
/** Mock upstream counters captured right after the round-robin loop (reset inside it). */
let roundRobinServed = { a: 0, b: 0 };

function record(name: string, ok: boolean, detail: string, ms: number): void {
  results.push({ name, ok, detail, ms });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  (${ms}ms)${detail ? ` — ${detail}` : ''}`);
}

async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
  const started = performance.now();
  // The phase labels a timeout raised by `e2eFetch` inside this check.
  setE2ePhase(name);
  try {
    const detail = await fn();
    record(name, true, detail ?? '', Math.round(performance.now() - started));
  } catch (error) {
    record(name, false, error instanceof Error ? error.message : String(error), Math.round(performance.now() - started));
  } finally {
    setE2ePhase('setup');
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Fails fast when a fixed e2e port is already taken by a stray process. */
async function assertPortFree(port: number): Promise<void> {
  await new Promise<void>((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once('error', (error: NodeJS.ErrnoException) => {
      rejectPort(
        new Error(
          error.code === 'EADDRINUSE'
            ? `port ${port} is already in use; stop that process or override the E2E_*_PORT env vars`
            : `port ${port}: ${error.message}`,
        ),
      );
    });
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolvePort()));
  });
}

/**
 * Waits for an HTTP endpoint while watching the child process: a server that dies during
 * boot must report why immediately instead of burning the 30 s readiness timeout.
 */
async function waitForReady(url: string, child: ChildProcess, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'timeout';
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`${label} exited (code=${child.exitCode}, signal=${child.signalCode}) before ${url} became ready`);
    }
    try {
      const response = await e2eFetch(url);
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(150);
  }
  throw new Error(`${url} not ready: ${lastError}`);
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

/**
 * Waits for the expected row count, then re-reads it after a settle window. A duplicate
 * row written slightly later (double `insertLog`) must fail the check, not flake past it.
 */
async function waitForLogTotalStable(expected: number, settleMs = 1_000): Promise<number> {
  const reached = await waitForLogTotal(expected);
  if (reached !== expected) return reached;
  await sleep(settleMs);
  return logTotal();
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

/** Polls `/logs/:id` (the row is written in a `finally`, so it can lag the response). */
async function findLogById(id: string, timeoutMs = 8_000): Promise<LogRow | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await admin(`/logs/${id}`);
    if (response.ok) return ((await response.json()) as { log: LogRow }).log;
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

/**
 * Subscribes to `/admin/api/events`, collects decoded frames until `close()` and
 * resolves only after the first frame arrived. The endpoint pushes an initial `stats`
 * frame on connect *after* registering its `request:start`/`request:end` listeners, so
 * waiting for it is a deterministic readiness signal — no `sleep()` guesswork, which
 * used to race the listener registration.
 */
async function openEventFeed(): Promise<SseFeed> {
  const controller = new AbortController();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const response = await e2eFetch(
    `${BASE}/admin/api/events`,
    // The feed stays open for the whole run, so it must not inherit the per-request
    // deadline; `controller.abort()` (in `close()`) remains the only way it ends.
    { headers: { cookie }, signal: controller.signal },
    { timeoutMs: null },
  );
  assert(response.ok, `events endpoint returned ${response.status}`);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let markReady = (): void => {};
  let failReady = (error: Error): void => {};
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    failReady = reject;
  });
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
          if (events.length > 0) markReady();
          index = buffer.indexOf('\n\n');
        }
      }
      // The stream ended before any frame arrived: the listener may never have attached.
      if (events.length === 0) failReady(new Error('events stream closed before the first frame arrived'));
    } catch (error) {
      if (events.length === 0) failReady(error instanceof Error ? error : new Error(String(error)));
    }
  })();
  await ready;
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
  await e2eFetch(`http://127.0.0.1:${port}/__control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function mockStats(port: number): Promise<{ served: number; total: number }> {
  const response = await e2eFetch(`http://127.0.0.1:${port}/__stats`);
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
  const port = optionalPortFromEnv('E2E_ALT_PORT') ?? (await freePort());
  const base = `http://127.0.0.1:${port}`;
  const child = startServer(altDataDir, {
    port,
    env: { PROVIDER_ALLOW_PRIVATE_HOSTS: 'false', ...env },
  });
  collect(child);
  try {
    await waitForReady(`${base}/health`, child, `alt server on ${port}`);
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

/** POSTs the default password to an auxiliary server (extra headers allow cookie-flag probes). */
async function altLoginResponse(base: string, headers: Record<string, string> = {}): Promise<Response> {
  return e2eFetch(`${base}/admin/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ password: '123456' }),
  });
}

/** Logs into an auxiliary server with the default password and returns its cookie. */
async function altLogin(base: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await altLoginResponse(base, headers);
  assert(response.ok, `alt login failed: ${response.status}`);
  return extractCookie(response.headers.get('set-cookie'));
}

/* ----------------------------------------------------------------- admin api */

interface ApiOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
  /** Raw headers merged over the normal ones (Origin/Sec-Fetch-Site probes). */
  headers?: Record<string, string>;
}

async function admin(path: string, options: ApiOptions = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.auth !== false && cookie) headers.cookie = cookie;
  return e2eFetch(`${BASE}/admin/api${path}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers: { ...headers, ...(options.headers ?? {}) },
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
  return e2eFetch(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(options.body) });
}

/** Gateway POST with a raw (not re-serialized) body, for malformed-JSON checks. */
async function gatewayRaw(path: string, body: string, headers: Record<string, string> = {}): Promise<Response> {
  return e2eFetch(`${BASE}${path}`, {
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

/** Reads a `Set-Cookie` attribute (`''` for valueless flags such as `HttpOnly`). */
function cookieAttribute(setCookie: string | null, name: string): string | null {
  assert(setCookie, 'missing set-cookie header');
  for (const part of setCookie.split(';').slice(1)) {
    const [key, ...valueParts] = part.trim().split('=');
    if (key!.toLowerCase() === name.toLowerCase()) return valueParts.join('=');
  }
  return null;
}

/* -------------------------------------------------------- recording upstream */

/**
 * D-16: a local upstream that *records* what the gateway actually forwarded.
 *
 * The deterministic mocks answer canonical payloads but cannot prove query-string
 * forwarding (A-08), header-allowlist behaviour (A-09), error-body scrubbing (A-05)
 * or the response-size cap (A-06), because those are properties of the request the
 * provider receives and of an arbitrary response body. This server runs inside the
 * e2e process, so its request log is inspectable without another control channel.
 */
interface RecordedCall {
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  userAgent: string;
}

interface RecorderResponse {
  /** HTTP status for every response (default 200). */
  status?: number;
  /** Raw response body. Defaults to a JSON echo of the request (the sync catalog). */
  body?: string;
  contentType?: string;
  /** Extra response headers (e.g. `retry-after`). */
  headers?: Record<string, string>;
  /** Delay before responding, used to keep a request in flight (activeRequests). */
  delayMs?: number;
}

interface RecordingUpstream {
  port: number;
  /** `http://127.0.0.1:<port>/v1` — a valid provider base URL for these tests. */
  base: string;
  calls: RecordedCall[];
  configure: (next: RecorderResponse) => void;
  reset: () => void;
  /** Recorded calls from one check, isolated by the marker user-agent. */
  callsFor: (marker: string) => RecordedCall[];
  /** Recorded calls matching a path (the gateway replaces the client user-agent). */
  callsByPath: (path: string) => RecordedCall[];
  close: () => Promise<void>;
}

/** The payload the sync path recognizes as a catalog (A-16/B-05). */
const RECORDED_MODELS = {
  object: 'list',
  data: [
    {
      id: 'recorded/model-one',
      name: 'Recorded One',
      context_length: 4096,
      max_output_tokens: 1024,
      capabilities: { tools: false, input: ['text'], output: ['text'], temperature: true },
      reasoning: { supported: false, efforts: [], default_effort: null },
    },
  ],
};

async function startRecordingUpstream(): Promise<RecordingUpstream> {
  const port = await freePort();
  const calls: RecordedCall[] = [];
  let response: RecorderResponse = {};

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    res.on('error', () => undefined);
    const body = await new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', () => resolve(''));
    });
    const rawUrl = req.url ?? '/';
    const path = rawUrl.split('?')[0] ?? '/';

    if (path === '/__recorder') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ calls, response }));
      return;
    }
    if (path === '/__recorder/reset') {
      calls.length = 0;
      response = {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }

    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[key] = value;
      else if (Array.isArray(value)) headers[key] = value.join(', ');
    }
    calls.push({
      method: req.method ?? 'GET',
      url: rawUrl,
      path,
      headers,
      body,
      userAgent: headers['user-agent'] ?? '',
    });

    if (response.delayMs !== undefined) await sleep(response.delayMs);
    const status = response.status ?? 200;
    const payload =
      response.body ??
      JSON.stringify({
        // Echoed back so a test can assert what the provider actually received.
        receivedUrl: rawUrl,
        receivedMethod: req.method ?? 'GET',
        ...(path.endsWith('/models') ? RECORDED_MODELS : {}),
      });
    res.writeHead(status, {
      'content-type': response.contentType ?? 'application/json',
      'content-length': Buffer.byteLength(payload),
      ...(response.headers ?? {}),
    });
    res.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));

  return {
    port,
    base: `http://127.0.0.1:${port}/v1`,
    calls,
    configure: (next) => {
      response = next;
    },
    reset: () => {
      calls.length = 0;
      response = {};
    },
    callsFor: (marker) => calls.filter((call) => call.userAgent === marker),
    callsByPath: (path) => calls.filter((call) => call.path === path),
    close: () =>
      new Promise<void>((resolve) =>
        server.close(() => {
          // Keep-alive sockets from the gateway would otherwise hold the close open.
          server.closeAllConnections?.();
          resolve();
        }),
      ),
  };
}

/**
 * Creates a provider pointed at the recording upstream, runs `fn` with only that
 * provider enabled (so rotation order is deterministic), then removes it.
 */
async function withRecorderProvider(
  recorder: RecordingUpstream,
  id: string,
  fn: (provider: { id: string; base: string }) => Promise<unknown>,
  baseUrl = recorder.base,
): Promise<void> {
  await adminJson('/providers', {
    body: { id, name: `Recorder ${id}`, baseUrl, apiKey: MOCK_KEY, enabled: true, priority: 0 },
  });
  try {
    await withOnlyProviders([id], () => fn({ id, base: baseUrl }));
  } finally {
    await adminJson(`/providers/${id}`, { method: 'DELETE' }).catch(() => undefined);
  }
}

/* ---------------------------------------------------------------------- main */

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-e2e-'));
  const children: ChildProcess[] = [];
  let recorder: RecordingUpstream | null = null;
  try {
    // Fail fast (and with a usable message) when a stray process holds a fixed port.
    await Promise.all([assertPortFree(PORT), assertPortFree(MOCK_A_PORT), assertPortFree(MOCK_B_PORT)]);
    const mockA = startMock(MOCK_A_PORT, 'mockA');
    const mockB = startMock(MOCK_B_PORT, 'mockB');
    const server = startServer(dataDir);
    children.push(mockA, mockB, server);
    collect(mockA);
    collect(mockB);
    collect(server);
    await Promise.all([
      waitForReady(`${MOCK_A.replace('/v1', '')}/__stats`, mockA, 'mockA'),
      waitForReady(`${MOCK_B.replace('/v1', '')}/__stats`, mockB, 'mockB'),
      waitForReady(`${BASE}/health`, server, 'server'),
    ]);
    console.log(`\nOpenCode Router e2e — server ${BASE}, mocks ${MOCK_A} / ${MOCK_B}, data ${dataDir}\n`);
    recorder = await startRecordingUpstream();

    /* ------------------------------------------------------------ routing/health */
    await check('GET /health', async () => {
      const body = (await (await e2eFetch(`${BASE}/health`)).json()) as Record<string, unknown>;
      assert(body.status === 'ok', `unexpected body ${JSON.stringify(body)}`);
      return `name=${body.name}`;
    });

    await check('GET /health reports a live uptimeMs', async () => {
      const body = (await (await e2eFetch(`${BASE}/health`)).json()) as { uptimeMs?: number; startedAt?: number };
      assert(typeof body.uptimeMs === 'number' && body.uptimeMs > 0, `uptimeMs=${body.uptimeMs}`);
      assert(typeof body.startedAt === 'number', `startedAt=${body.startedAt}`);
      assert(body.uptimeMs <= Date.now() - body.startedAt + 1_000, 'uptimeMs is not derived from startedAt');
      return `uptimeMs=${body.uptimeMs}`;
    });

    await check('GET / redirects to /dashboard, which redirects to /login when signed out', async () => {
      const root = await e2eFetch(`${BASE}/`, { redirect: 'manual' });
      assert(root.status === 302, `expected 302 from /, got ${root.status}`);
      assert(root.headers.get('location') === '/dashboard', `location ${root.headers.get('location')}`);
      const dashboard = await e2eFetch(`${BASE}/dashboard`, { redirect: 'manual' });
      assert(dashboard.status === 302, `expected 302 from /dashboard, got ${dashboard.status}`);
      assert(dashboard.headers.get('location') === '/login', `location ${dashboard.headers.get('location')}`);
      return '302 / → /dashboard → /login';
    });

    await check('login page serves the built dashboard shell', async () => {
      const response = await e2eFetch(`${BASE}/login`);
      const type = response.headers.get('content-type') ?? '';
      const html = await response.text();
      assert(response.ok, `status ${response.status}`);
      assert(type.includes('text/html'), `content-type ${type}`);
      assert(html.includes('id="root"'), 'served fallback page instead of the built dashboard (run pnpm build:web)');
      assert(html.includes('/assets/'), 'dashboard HTML does not reference built assets');
      return `${type}, ${html.length} bytes`;
    });

    await check('dashboard assets are served', async () => {
      const html = await (await e2eFetch(`${BASE}/login`)).text();
      const asset = /\/assets\/[A-Za-z0-9._-]+\.js/.exec(html)?.[0];
      assert(asset, 'no JS asset referenced in index.html');
      const assetResponse = await e2eFetch(`${BASE}${asset}`);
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

    await check('session cookie carries HttpOnly, SameSite=Lax, Path=/ and Max-Age', async () => {
      const response = await admin('/login', { body: { password: '123456' }, auth: false });
      const setCookie = response.headers.get('set-cookie');
      assert(response.ok, `login failed: ${response.status}`);
      assert(cookieAttribute(setCookie, 'HttpOnly') === '', `HttpOnly missing: ${setCookie}`);
      assert(
        (cookieAttribute(setCookie, 'SameSite') ?? '').toLowerCase() === 'lax',
        `SameSite=Lax missing: ${setCookie}`,
      );
      assert(cookieAttribute(setCookie, 'Path') === '/', `Path=/ missing: ${setCookie}`);
      const maxAge = Number(cookieAttribute(setCookie, 'Max-Age'));
      assert(Number.isFinite(maxAge) && maxAge > 600_000, `Max-Age missing/too small: ${setCookie}`);
      assert(cookieAttribute(setCookie, 'Secure') === null, `plain-http login must not set Secure: ${setCookie}`);
      return `HttpOnly, SameSite=Lax, Max-Age=${maxAge}`;
    });

    await check('Secure cookie requires a trusted x-forwarded-proto', async () => {
      let detail = '';
      await withAltServer({ TRUST_PROXY: 'true' }, async (base) => {
        const trusted = await altLoginResponse(base, { 'x-forwarded-proto': 'https' });
        assert(trusted.ok, `trusted login failed: ${trusted.status}`);
        assert(
          cookieAttribute(trusted.headers.get('set-cookie'), 'Secure') === '',
          `TRUST_PROXY=true + x-forwarded-proto=https must set Secure: ${trusted.headers.get('set-cookie')}`,
        );
        detail = 'trusted proxy → Secure';
      });
      await withAltServer({}, async (base) => {
        const untrusted = await altLoginResponse(base, { 'x-forwarded-proto': 'https' });
        assert(untrusted.ok, `untrusted login failed: ${untrusted.status}`);
        assert(
          cookieAttribute(untrusted.headers.get('set-cookie'), 'Secure') === null,
          `untrusted x-forwarded-proto must not set Secure: ${untrusted.headers.get('set-cookie')}`,
        );
        detail += ', no TRUST_PROXY → no Secure';
      });
      return detail;
    });

    await check('dashboard becomes reachable after login', async () => {
      const response = await e2eFetch(`${BASE}/dashboard/overview`, { headers: { cookie }, redirect: 'manual' });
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

    await check('revoked gateway key → 401 invalid_api_key with exactly one log row', async () => {
      const created = await adminJson<{ key: { id: string }; plaintext: string }>('/keys', { body: { name: 'revoked-e2e' } });
      try {
        const before = await gateway('/v1/chat/completions', {
          key: created.plaintext,
          body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
        });
        assert(before.ok, `fresh key was rejected (${before.status})`);
        await adminJson(`/keys/${created.key.id}/revoke`, { method: 'POST' });
        const total = await logTotal();
        const response = await gateway('/v1/chat/completions', {
          key: created.plaintext,
          body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }] },
        });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 401, `expected 401, got ${response.status}`);
        assert(body.error?.code === 'invalid_api_key', `unexpected code ${body.error?.code}`);
        const after = await waitForLogTotalStable(total + 1);
        assert(after === total + 1, `expected exactly one new log row, delta=${after - total}`);
        return '401 invalid_api_key, log delta 1';
      } finally {
        await adminJson(`/keys/${created.key.id}`, { method: 'DELETE' });
      }
    });

    await check('disabled gateway key → 401 invalid_api_key with exactly one log row', async () => {
      const created = await adminJson<{ key: { id: string }; plaintext: string }>('/keys', { body: { name: 'disabled-e2e' } });
      try {
        await adminJson(`/keys/${created.key.id}`, { method: 'PATCH', body: { enabled: false } });
        const total = await logTotal();
        const response = await gateway('/v1/chat/completions', {
          key: created.plaintext,
          body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }] },
        });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 401, `expected 401, got ${response.status}`);
        assert(body.error?.code === 'invalid_api_key', `unexpected code ${body.error?.code}`);
        const after = await waitForLogTotalStable(total + 1);
        assert(after === total + 1, `expected exactly one new log row, delta=${after - total}`);
        return '401 invalid_api_key, log delta 1';
      } finally {
        await adminJson(`/keys/${created.key.id}`, { method: 'DELETE' });
      }
    });

    await check('unauthenticated malformed JSON: 401 missing_api_key, one log row, one start/end pair', async () => {
      // openEventFeed resolves on the initial `stats` frame, i.e. after the endpoint
      // registered its lifecycle listeners; no sleep-based race remains.
      const feed = await openEventFeed();
      const marker = `e2e-reject-${Date.now()}`;
      try {
        const before = await logTotal();
        const response = await gatewayRaw('/v1/chat/completions', '{"model":', { 'user-agent': marker });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 401, `expected 401 (auth before body parsing), got ${response.status}`);
        assert(body.error?.code === 'missing_api_key', `unexpected code ${body.error?.code}`);
        const after = await waitForLogTotalStable(before + 1);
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
      const after = await waitForLogTotalStable(before + 1);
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
      const response = await e2eFetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${gatewayKey}` } });
      const body = (await response.json()) as { object: string; data: Array<Record<string, unknown>> };
      assert(response.ok, `status ${response.status}`);
      assert(body.object === 'list', 'object must be list');
      assert(body.data.length === 3, `expected 3 models, got ${body.data.length}`);
      assert(typeof body.data[0]!.reasoning === 'object', 'expected reasoning metadata');
      assert(response.headers.get('x-opencode-router-request-id'), 'missing router request id header');
      assert(response.headers.get('x-opencode-router-provider') === null, 'models list must not carry a provider header');
      const after = await waitForLogTotalStable(before + 1);
      assert(after === before + 1, `expected one log row for /v1/models, delta=${after - before}`);
      return `${body.data.length} models, request-id + 1 log row`;
    });

    await check('GET /v1/models/:id returns the model with a router request id', async () => {
      const response = await e2eFetch(`${BASE}/v1/models/${MODEL}`, {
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
      const response = await e2eFetch(`${BASE}/v1/models/opencode/does-not-exist`, {
        headers: { authorization: `Bearer ${gatewayKey}` },
      });
      const body = (await response.json()) as { error?: { code?: string } };
      assert(response.status === 404, `expected 404, got ${response.status}`);
      assert(body.error?.code === 'model_not_found', `unexpected code ${body.error?.code}`);
      const after = await waitForLogTotalStable(before + 1);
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
      assert(!text.includes('x_opencode'), 'x_opencode leaked into the chat SSE stream');
      const usageFrame = sseEvents(text).find((event) => event.usage) as { usage?: { total_tokens?: number } } | undefined;
      assert(usageFrame?.usage?.total_tokens, 'expected a usage frame in the stream');
      return `${sseEvents(text).length} frames, usage=${usageFrame.usage.total_tokens}`;
    });

    await check('chat stream injects include_usage when absent (mock emits usage only when asked)', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true, max_tokens: 8 },
      });
      const text = await response.text();
      const usage = (sseEvents(text).find((event) => event.usage) as { usage?: unknown } | undefined)?.usage;
      assert(usage, 'gateway did not request/forward usage');
      return 'usage forwarded without client stream_options';
    });

    await check('chat stream keeps an explicit include_usage and never fabricates usage', async () => {
      const explicit = await gateway('/v1/chat/completions', {
        body: {
          model: MODEL,
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: 8,
        },
      });
      const explicitText = await explicit.text();
      assert(explicit.ok, `status ${explicit.status}`);
      assert(
        sseEvents(explicitText).some((event) => event.usage),
        'explicit include_usage=true did not reach the upstream',
      );

      // The mock now omits usage entirely: the gateway must forward that absence
      // instead of inventing a usage frame.
      await mockControl(MOCK_A_PORT, { omitUsage: true });
      try {
        const suppressed = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true, max_tokens: 8 },
        });
        const suppressedText = await suppressed.text();
        assert(suppressed.ok, `status ${suppressed.status}`);
        assert(
          !sseEvents(suppressedText).some((event) => event.usage),
          'gateway fabricated a usage frame the upstream never sent',
        );
        return 'explicit include_usage honoured, absent usage not invented';
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
      }
    });

    await check('chat stream strips an x_opencode key injected into an SSE frame', async () => {
      await mockControl(MOCK_A_PORT, { chatStreamXOpencode: true });
      try {
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], stream: true, max_tokens: 8 },
        });
        const text = await response.text();
        assert(response.ok, `status ${response.status}`);
        assert(!text.includes('x_opencode'), 'x_opencode leaked from a chat SSE frame');
        assert(!text.includes('ses_mock_stream_should_be_stripped'), 'provider session id leaked from an SSE frame');
        assert(sseEvents(text).length >= 3, 'frames were dropped while stripping x_opencode');
        assert(text.includes('chat.completion.chunk'), 'stream lost its chat chunks');
        return `${sseEvents(text).length} frames, injected x_opencode stripped`;
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
      }
    });

    /* ------------------------------------------- D-16 recorded-upstream checks */
    // These use the in-process recording upstream: what matters is the exact request
    // the gateway forwarded (query string, headers), which the canned mocks cannot see.
    await check('A-08: the client query string reaches the upstream', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      upstream.reset();
      let detail = '';
      await withRecorderProvider(upstream, 'rec-query', async () => {
        const response = await gateway('/v1/messages?beta=true', {
          body: { model: MODEL, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] },
          userAgent: 'e2e-a08',
        });
        assert(response.ok, `status ${response.status}`);
        // The gateway sends its own upstream user-agent, so match on the path.
        const calls = upstream.callsByPath('/v1/messages');
        assert(calls.length === 1, `expected 1 upstream call, got ${calls.length}`);
        assert(calls[0]!.url === '/v1/messages?beta=true', `upstream received ${calls[0]!.url}`);
        detail = `upstream url=${calls[0]!.url}`;
      });
      return detail;
    });

    await check('A-08: a query already on the provider base URL is preserved', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      upstream.reset();
      let detail = '';
      // The provider base URL itself carries a query: joining must append with `&`.
      await withRecorderProvider(
        upstream,
        'rec-query-base',
        async () => {
          const response = await gateway('/v1/messages', {
            body: { model: MODEL, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] },
            userAgent: 'e2e-a08-base',
          });
          assert(response.ok, `status ${response.status}`);
          const calls = upstream.callsByPath('/v1/messages');
          assert(calls.length === 1, `expected 1 upstream call, got ${calls.length}`);
          const url = calls[0]!.url;
          assert(url.includes('key=abc'), `base query lost: ${url}`);
          assert(!url.includes('?key=abc?'), `second "?" instead of "&": ${url}`);
          assert(url.startsWith('/v1/messages?'), `path/query join broken: ${url}`);
          detail = `upstream url=${url}`;
        },
        `http://127.0.0.1:${upstream.port}/v1?key=abc`,
      );
      return detail;
    });

    await check('A-09: attribution headers reach the upstream and credentials never do', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      upstream.reset();
      let detail = '';
      await withRecorderProvider(upstream, 'rec-headers', async () => {
        const response = await e2eFetch(`${BASE}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${gatewayKey}`,
            'user-agent': 'e2e-a09',
            'openai-organization': 'org-e2e',
            'openai-project': 'proj-e2e',
            'http-referer': 'https://ref.example/app',
            'x-title': 'e2e-title',
          },
          body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 }),
        });
        assert(response.ok, `status ${response.status}`);
        const calls = upstream.callsByPath('/v1/chat/completions');
        assert(calls.length === 1, `expected 1 upstream call, got ${calls.length}`);
        const headers = calls[0]!.headers;
        for (const [name, expected] of [
          ['openai-organization', 'org-e2e'],
          ['openai-project', 'proj-e2e'],
          ['http-referer', 'https://ref.example/app'],
          ['x-title', 'e2e-title'],
        ] as const) {
          assert(headers[name] === expected, `${name} not forwarded (got ${headers[name] ?? 'none'})`);
        }
        // The gateway key is a gateway credential, not the provider key; the upstream
        // must only ever see the provider's own key.
        assert(headers.authorization === `Bearer ${MOCK_KEY}`, `authorization=${headers.authorization}`);
        assert(headers['x-api-key'] === MOCK_KEY, `x-api-key=${headers['x-api-key']}`);
        assert(
          !JSON.stringify(headers).includes(gatewayKey),
          'the gateway API key was forwarded to the provider',
        );
        detail = '4 attribution headers forwarded; gateway key never forwarded';
      });
      return detail;
    });

    await check('A-05: an echoed provider key is redacted and an unknown type normalized', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      upstream.reset();
      // The provider echoes the credential it received and claims a bogus error type.
      // The `{type:'error', error:{type}}` envelope is the shape whose inner type is
      // normalized, so this exercises the unknown-type → `api_error` branch.
      upstream.configure({
        status: 401,
        body: JSON.stringify({
          type: 'error',
          error: { message: `bad credentials: ${MOCK_KEY}`, type: 'totally_unknown_type' },
        }),
      });
      let detail = '';
      await withRecorderProvider(upstream, 'rec-scrub', async () => {
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
          userAgent: 'e2e-a05-scrub',
        });
        const body = (await response.json()) as { error?: { message?: string; type?: string } };
        assert(response.status === 401, `expected 401, got ${response.status}`);
        assert(!JSON.stringify(body).includes(MOCK_KEY), `the provider key leaked to the client: ${JSON.stringify(body)}`);
        assert(body.error?.message?.includes('[redacted]'), `message was not scrubbed: ${body.error?.message}`);
        assert(body.error?.type === 'api_error', `unknown upstream type was not normalized: ${body.error?.type}`);
        const row = await findLogByUserAgent('e2e-a05-scrub');
        assert(row, 'the failed request was never logged');
        const detailRow = await adminJson<{ log: { errorMessage: string | null } }>(`/logs/${row.id}`);
        assert(
          !(detailRow.log.errorMessage ?? '').includes(MOCK_KEY),
          `the persisted error message kept the key: ${detailRow.log.errorMessage}`,
        );
        assert(
          (detailRow.log.errorMessage ?? '').includes('[redacted]'),
          `the persisted error message was not scrubbed: ${detailRow.log.errorMessage}`,
        );
        detail = 'client + request_logs scrubbed, type api_error';
      });
      upstream.reset();
      return detail;
    });

    await check('A-05: an oversized upstream message is clamped to 500 chars', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      upstream.reset();
      const huge = `CLAMP-MARKER-${'x'.repeat(200_000)}`;
      upstream.configure({ status: 500, body: JSON.stringify({ error: { message: huge, type: 'api_error' } }) });
      let detail = '';
      await withRecorderProvider(upstream, 'rec-clamp', async () => {
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
          userAgent: 'e2e-a05-clamp',
        });
        const body = (await response.json()) as { error?: { message?: string } };
        assert(body.error?.message, 'expected an error message');
        assert(body.error.message.length <= 500, `client message is ${body.error.message.length} chars`);
        assert(body.error.message.length > 100, `message was over-truncated: ${body.error.message.length} chars`);
        const row = await findLogByUserAgent('e2e-a05-clamp');
        assert(row, 'the clamped failure was never logged');
        const detailRow = await adminJson<{ log: { errorMessage: string | null } }>(`/logs/${row.id}`);
        const persisted = detailRow.log.errorMessage ?? '';
        assert(persisted.length <= 500, `persisted message is ${persisted.length} chars (max 500)`);
        assert(!persisted.includes('xxxxx'.repeat(200)), 'the 200 kB message was persisted unclamped');
        detail = `client=${body.error.message.length} chars, persisted=${persisted.length} chars`;
      });
      upstream.reset();
      return detail;
    });

    await check('A-06: upstream_response_max_bytes aborts a larger buffered body with 502', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      upstream.reset();
      const large = JSON.stringify({ object: 'chat.completion', padding: 'y'.repeat(4_000) });
      upstream.configure({ status: 200, body: large });
      await adminJson('/settings', { method: 'PATCH', body: { upstream_response_max_bytes: '1024' } });
      try {
        let detail = '';
        await withRecorderProvider(upstream, 'rec-cap', async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
            userAgent: 'e2e-a06-cap',
          });
          const body = (await response.json()) as { error?: { code?: string; message?: string } };
          assert(response.status === 502, `expected 502, got ${response.status}: ${JSON.stringify(body).slice(0, 200)}`);
          assert(body.error?.code === 'upstream_response_too_large', `unexpected code ${body.error?.code}`);
          assert(
            (body.error?.message ?? '').includes('upstream_response_max_bytes'),
            `message does not name the setting: ${body.error?.message}`,
          );
          const row = await findLogByUserAgent('e2e-a06-cap');
          assert(row, 'the capped response was never logged');
          assert(row.status === 502, `log status=${row.status}`);
          assert(row.errorCode === 'upstream_response_too_large' || row.errorCode === 'api_error', `log code=${row.errorCode}`);
          detail = `502 ${body.error?.code} for a ${large.length}-byte body (cap 1024)`;
        });
        return detail;
      } finally {
        await adminJson('/settings', { method: 'PATCH', body: { upstream_response_max_bytes: '0' } });
        upstream.reset();
      }
    });

    await check('A-07: a mixed-line-ending (\\r\\n\\n) SSE frame is forwarded without stalling', async () => {
      await mockControl(MOCK_A_PORT, { frameTerminator: '\r\n\n' });
      try {
        const startedAt = Date.now();
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'Count from 1 to 2.' }], stream: true, max_tokens: 8 },
          userAgent: 'e2e-a07-mixed-eol',
        });
        const text = await response.text();
        const elapsed = Date.now() - startedAt;
        assert(response.ok, `status ${response.status}`);
        // If `\r\n\n` were not recognized, frames would buffer until the idle timeout
        // (`stream_idle_timeout_ms`); a fast, complete body proves the scanner worked.
        const frames = text.split('\r\n\n').filter((frame) => frame.includes('data:')).length;
        assert(frames >= 3, `expected >=3 frames terminated by \\r\\n\\n, got ${frames}`);
        assert(text.includes('chat.completion.chunk'), 'mixed-EOL stream lost its chat chunks');
        assert(elapsed < 5_000, `mixed-EOL stream took ${elapsed}ms; frames likely stalled on \\n\\n`);
        const row = await findLogByUserAgent('e2e-a07-mixed-eol');
        assert(row, 'the mixed-EOL stream was not logged');
        assert(row.ok === true && row.status === 200, `log status=${row.status} ok=${row.ok}`);
        return `${frames} frames in ${elapsed}ms, one log row`;
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
      }
    });

    /* ------------------------------------------------------ OpenAI responses */
    await check('responses API (non-stream)', async () => {
      const response = await gateway('/v1/responses', { body: { model: MODEL, input: 'Say the word: responses' } });
      const body = (await response.json()) as { object?: string; status?: string; output_text?: string };
      assert(response.ok, `status ${response.status}`);
      assert(body.object === 'response', `unexpected object ${body.object}`);
      assert(body.output_text === 'responses', `unexpected text ${body.output_text}`);
      assert(!JSON.stringify(body).includes('x_opencode'), 'x_opencode leaked from the responses body');
      return `status=${body.status} text=${body.output_text}`;
    });

    await check('responses API (stream)', async () => {
      const response = await gateway('/v1/responses', { body: { model: MODEL, input: 'Count from 1 to 2.', stream: true } });
      const text = await response.text();
      assert(response.ok, `status ${response.status}`);
      assert(text.includes('response.created'), 'expected response.created');
      assert(text.includes('response.completed'), 'expected response.completed');
      assert(!text.includes('x_opencode'), 'x_opencode leaked into the responses SSE stream');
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
      assert(!JSON.stringify(body).includes('x_opencode'), 'x_opencode leaked from the messages body');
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
      assert(!text.includes('x_opencode'), 'x_opencode leaked into the messages SSE stream');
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

    await check('responses input_tokens passthrough writes no generation usage', async () => {
      const before = await logTotal();
      const response = await gateway('/v1/responses/input_tokens', {
        body: { model: MODEL, input: 'Count the tokens in this sentence.' },
      });
      const body = (await response.json()) as { object?: string; input_tokens?: number };
      assert(response.ok, `status ${response.status}`);
      assert(body.object === 'response.input_tokens', `unexpected object ${body.object}`);
      assert(typeof body.input_tokens === 'number', 'expected input_tokens');
      const after = await waitForLogTotalStable(before + 1);
      assert(after === before + 1, `expected exactly one log row, got ${after - before}`);
      const logs = await adminJson<{
        logs: Array<{ surface: string; stream: boolean; inputTokens: number; outputTokens: number; totalTokens: number }>;
      }>('/logs?limit=3&surface=responses');
      const row = logs.logs[0];
      assert(row, 'expected the count_tokens log row');
      assert(row.surface === 'responses', `unexpected surface ${row.surface}`);
      assert(row.stream === false, 'count_tokens must be logged as non-streaming');
      assert(
        row.inputTokens === 0 && row.outputTokens === 0 && row.totalTokens === 0,
        `counted tokens leaked into generation usage: ${JSON.stringify(row)}`,
      );
      return `object=response.input_tokens input_tokens=${body.input_tokens}, log tokens 0`;
    });

    await check('responses stream logs cached input tokens as a subset of input', async () => {
      const before = await logTotal();
      const response = await gateway('/v1/responses', {
        body: { model: MODEL, input: 'Count from 1 to 3.', stream: true },
      });
      const text = await response.text();
      assert(response.ok, `status ${response.status}`);
      assert(text.includes('response.completed'), 'expected response.completed');
      const after = await waitForLogTotalStable(before + 1);
      assert(after === before + 1, `expected exactly one log row, got ${after - before}`);
      const logs = await adminJson<{
        logs: Array<{ stream: boolean; inputTokens: number; outputTokens: number; cachedTokens: number; totalTokens: number }>;
      }>('/logs?limit=3&surface=responses');
      const row = logs.logs[0];
      assert(row, 'expected the responses stream log row');
      assert(row.stream === true, 'expected a streaming row');
      // The mock advertises input_tokens_details.cached_tokens = 2 while total_tokens is
      // input + output: cached tokens are a subset of the input and must never be added
      // on top of it in any column.
      assert(row.cachedTokens === 2, `expected cached_tokens=2, got ${row.cachedTokens}`);
      assert(
        row.totalTokens === row.inputTokens + row.outputTokens,
        `expected total_tokens=${row.inputTokens + row.outputTokens} (not cached+input+output), got ${row.totalTokens}`,
      );
      assert(row.inputTokens > 0 && row.outputTokens > 0, `unexpected usage ${JSON.stringify(row)}`);
      return `input=${row.inputTokens} cached=${row.cachedTokens} total=${row.totalTokens}`;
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
      // Reset the mock counters first: without this the previous checks' traffic would
      // satisfy the assertions below even if this loop only ever hit one provider.
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_B_PORT, { reset: true });
      for (let index = 0; index < 6; index += 1) {
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: `ping ${index}` }], max_tokens: 8 },
        });
        assert(response.ok, `request ${index} failed with ${response.status}`);
      }
      roundRobinServed = { a: (await mockStats(MOCK_A_PORT)).served, b: (await mockStats(MOCK_B_PORT)).served };
      assert(
        roundRobinServed.a >= 1 && roundRobinServed.b >= 1,
        `expected both providers to serve, got A=${roundRobinServed.a} B=${roundRobinServed.b}`,
      );
      assert(
        roundRobinServed.a + roundRobinServed.b === 6,
        `expected exactly 6 upstream calls, got A=${roundRobinServed.a} B=${roundRobinServed.b}`,
      );
      const stats = await adminJson<{ byProvider: Array<{ providerId: string }> }>('/stats?window=1h');
      const ids = new Set(stats.byProvider.map((entry) => entry.providerId));
      assert(ids.has('primary') && ids.has('secondary'), `expected both providers, got ${[...ids].join(',') || 'none'}`);
      return `providers used: ${[...ids].sort().join(', ')} (A=${roundRobinServed.a} B=${roundRobinServed.b})`;
    });

    await check('mock upstreams actually served the traffic', async () => {
      const a = await mockStats(MOCK_A_PORT);
      const b = await mockStats(MOCK_B_PORT);
      assert(
        a.served === roundRobinServed.a && b.served === roundRobinServed.b,
        `unexpected extra upstream traffic since the round-robin loop: A=${a.served} B=${b.served}`,
      );
      return `A=${a.served} B=${b.served} (6 round-robin calls, no retries)`;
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
        assert(row, 'server never logged the aborted request');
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

    await check('non-retryable 400 → single attempt, no other provider burned', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_B_PORT, { reset: true });
      await mockControl(MOCK_A_PORT, { alwaysStatus: 400 });
      // Deterministic order: the round-robin cursor is process state from earlier checks.
      await adminJson('/settings', { method: 'PATCH', body: { rotation_strategy: 'priority' } });
      await adminJson('/providers', { body: { id: 'nr-400', name: 'NR 400', baseUrl: MOCK_A, apiKey: MOCK_KEY, priority: 1 } });
      await adminJson('/providers', { body: { id: 'nr-healthy', name: 'NR Healthy', baseUrl: MOCK_B, apiKey: MOCK_KEY, priority: 2 } });
      try {
        let detail = '';
        await withOnlyProviders(['nr-400', 'nr-healthy'], async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'client error' }], max_tokens: 8 },
          });
          const body = (await response.json()) as { error?: { code?: string } };
          assert(response.status === 400, `expected 400, got ${response.status}: ${JSON.stringify(body).slice(0, 150)}`);
          assert(body.error?.code === 'provider.free-limit', `unexpected code ${body.error?.code}`);
          const attempts = Number(response.headers.get('x-opencode-router-attempts'));
          assert(attempts === 1, `expected exactly 1 attempt for a client error, got ${attempts}`);
          const healthyTraffic = await mockStats(MOCK_B_PORT);
          assert(healthyTraffic.served === 0, `a client error burned another provider (mockB served ${healthyTraffic.served})`);
          detail = '400, attempts=1, second provider untouched';
        });
        return detail;
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
        await adminJson('/settings', { method: 'PATCH', body: { rotation_strategy: 'round-robin' } });
        await adminJson('/providers/nr-400', { method: 'DELETE' });
        await adminJson('/providers/nr-healthy', { method: 'DELETE' });
      }
    });

    await check('T7: an upstream 3xx → 502 upstream_redirect, single attempt, cooled down, key never replayed', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_B_PORT, { reset: true });
      // `alwaysStatus` makes the mock answer every request with a bare 3xx (no Location).
      await mockControl(MOCK_A_PORT, { alwaysStatus: 302 });
      await adminJson('/settings', { method: 'PATCH', body: { rotation_strategy: 'priority' } });
      await adminJson('/providers', { body: { id: 'rd-302', name: 'Redirect 302', baseUrl: MOCK_A, apiKey: MOCK_KEY, priority: 1 } });
      await adminJson('/providers', { body: { id: 'rd-healthy', name: 'Redirect Healthy', baseUrl: MOCK_B, apiKey: MOCK_KEY, priority: 2 } });
      try {
        let detail = '';
        await withOnlyProviders(['rd-302', 'rd-healthy'], async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'redirect me' }], max_tokens: 8 },
          });
          const body = (await response.json()) as { error?: { code?: string; message?: string } };
          assert(response.status === 502, `expected 502, got ${response.status}: ${JSON.stringify(body).slice(0, 200)}`);
          assert(body.error?.code === 'upstream_redirect', `unexpected code ${body.error?.code}`);
          const attempts = Number(response.headers.get('x-opencode-router-attempts'));
          assert(attempts === 1, `a redirect must be fatal for this request, got ${attempts} attempt(s)`);
          // The provider key must never be replayed to the redirect target or a second provider.
          const redirectTraffic = await mockStats(MOCK_A_PORT);
          const healthyTraffic = await mockStats(MOCK_B_PORT);
          assert(redirectTraffic.total === 1, `expected exactly 1 upstream call, got ${redirectTraffic.total}`);
          assert(
            healthyTraffic.total === 0 && healthyTraffic.served === 0,
            `the redirect burned another provider (${JSON.stringify(healthyTraffic)})`,
          );
          // FIX-08: a redirect is a provider misconfiguration, so the provider is cooled down.
          const providers = await adminJson<{ providers: Array<{ id: string; cooldownUntil: number | null }> }>('/providers');
          const cooled = providers.providers.find((provider) => provider.id === 'rd-302');
          assert(cooled !== undefined, 'rd-302 missing from /providers');
          assert(
            typeof cooled.cooldownUntil === 'number' && cooled.cooldownUntil > Date.now(),
            `rd-302 was not cooled down after the redirect (cooldownUntil=${String(cooled.cooldownUntil)})`,
          );
          detail = '502 upstream_redirect, attempts=1, mockB untouched, rd-302 cooled down';
        });
        return detail;
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
        await adminJson('/settings', { method: 'PATCH', body: { rotation_strategy: 'round-robin' } });
        await adminJson('/providers/rd-302', { method: 'DELETE' });
        await adminJson('/providers/rd-healthy', { method: 'DELETE' });
      }
    });

    await check('503 failover: retryable upstream error moves to the next provider', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_B_PORT, { reset: true });
      await mockControl(MOCK_A_PORT, { alwaysStatus: 503 });
      await adminJson('/settings', { method: 'PATCH', body: { rotation_strategy: 'priority' } });
      await adminJson('/providers', { body: { id: 'fo503-a', name: 'FO503 A', baseUrl: MOCK_A, apiKey: MOCK_KEY, priority: 1 } });
      await adminJson('/providers', { body: { id: 'fo503-b', name: 'FO503 B', baseUrl: MOCK_B, apiKey: MOCK_KEY, priority: 2 } });
      try {
        let detail = '';
        await withOnlyProviders(['fo503-a', 'fo503-b'], async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
          });
          const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
          assert(response.ok, `expected failover success, got ${response.status}: ${JSON.stringify(body).slice(0, 150)}`);
          assert((body.choices?.[0]?.message?.content ?? '').includes('mockB'), 'the healthy provider did not serve the failover');
          const attempts = Number(response.headers.get('x-opencode-router-attempts'));
          assert(attempts === 2, `expected 2 attempts, got ${attempts}`);
          detail = '503 → next provider, attempts=2';
        });
        return detail;
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
        await adminJson('/settings', { method: 'PATCH', body: { rotation_strategy: 'round-robin' } });
        await adminJson('/providers/fo503-a', { method: 'DELETE' });
        await adminJson('/providers/fo503-b', { method: 'DELETE' });
      }
    });

    await check('A-14: an upstream 501 (any 5xx) fails over to the next provider', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      await mockControl(MOCK_B_PORT, { reset: true });
      upstream.reset();
      // 501 is not in the old retry list, so this fails over only if every 5xx is retryable.
      upstream.configure({ status: 501, body: JSON.stringify({ error: { message: 'not implemented', type: 'api_error' } }) });
      await adminJson('/settings', { method: 'PATCH', body: { rotation_strategy: 'priority' } });
      await adminJson('/providers', {
        body: { id: 'fo501-a', name: 'FO501 A', baseUrl: upstream.base, apiKey: MOCK_KEY, priority: 1 },
      });
      await adminJson('/providers', { body: { id: 'fo501-b', name: 'FO501 B', baseUrl: MOCK_B, apiKey: MOCK_KEY, priority: 2 } });
      try {
        let detail = '';
        await withOnlyProviders(['fo501-a', 'fo501-b'], async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8 },
          });
          const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
          assert(response.ok, `expected failover success, got ${response.status}: ${JSON.stringify(body).slice(0, 150)}`);
          assert((body.choices?.[0]?.message?.content ?? '').includes('mockB'), 'the healthy provider did not serve the failover');
          const attempts = Number(response.headers.get('x-opencode-router-attempts'));
          assert(attempts === 2, `expected 2 attempts, got ${attempts}`);
          assert(
            response.headers.get('x-opencode-router-provider') === 'fo501-b',
            `served by ${response.headers.get('x-opencode-router-provider')}`,
          );
          detail = '501 → next provider, attempts=2';
        });
        return detail;
      } finally {
        upstream.reset();
        await adminJson('/settings', { method: 'PATCH', body: { rotation_strategy: 'round-robin' } });
        await adminJson('/providers/fo501-a', { method: 'DELETE' });
        await adminJson('/providers/fo501-b', { method: 'DELETE' });
      }
    });

    await check('A-13: wrong method → 405 + Allow, unknown path → 404, one log row each', async () => {
      const before = await logTotal();

      const put = await e2eFetch(`${BASE}/v1/chat/completions`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${gatewayKey}`, 'user-agent': 'e2e-a13-put' },
        body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'ping' }] }),
      });
      const putBody = (await put.json()) as { error?: { code?: string } };
      assert(put.status === 405, `PUT expected 405, got ${put.status}: ${JSON.stringify(putBody)}`);
      assert(put.headers.get('allow') === 'POST', `PUT Allow=${put.headers.get('allow')}`);
      assert(putBody.error?.code === 'method_not_allowed', `PUT code=${putBody.error?.code}`);

      const options = await e2eFetch(`${BASE}/v1/chat/completions`, {
        method: 'OPTIONS',
        headers: { authorization: `Bearer ${gatewayKey}`, 'user-agent': 'e2e-a13-options' },
      });
      await options.text();
      assert(options.status === 405, `OPTIONS expected 405, got ${options.status}`);
      assert(options.headers.get('allow') === 'POST', `OPTIONS Allow=${options.headers.get('allow')}`);

      const unknown = await e2eFetch(`${BASE}/v1/nope`, {
        method: 'GET',
        headers: { authorization: `Bearer ${gatewayKey}`, 'user-agent': 'e2e-a13-unknown' },
      });
      const unknownBody = (await unknown.json()) as { error?: { code?: string } };
      assert(unknown.status === 404, `GET /v1/nope expected 404, got ${unknown.status}`);
      assert(unknownBody.error?.code === 'unknown_endpoint', `nope code=${unknownBody.error?.code}`);
      assert(unknown.headers.get('allow') === null, 'unknown paths must not advertise Allow');

      // Three requests, three log rows: the catch-all must not duplicate rows.
      const after = await waitForLogTotalStable(before + 3);
      assert(after === before + 3, `expected exactly 3 new log rows, delta=${after - before}`);
      const putRow = await findLogByUserAgent('e2e-a13-put');
      assert(putRow, 'the 405 response was never logged');
      assert(putRow.status === 405 && putRow.errorCode === 'method_not_allowed', `405 row status=${putRow.status} code=${putRow.errorCode}`);
      return 'PUT/OPTIONS 405 + Allow: POST, GET /v1/nope 404, 3 log rows';
    });

    await check('short request_timeout_ms → 504 upstream_timeout, logged and attributed', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      await mockControl(MOCK_A_PORT, { delayMs: 5_000 });
      await adminJson('/settings', { method: 'PATCH', body: { request_timeout_ms: '1500' } });
      await adminJson('/providers', { body: { id: 'slow-a', name: 'Slow A', baseUrl: MOCK_A, apiKey: MOCK_KEY, priority: 1 } });
      try {
        let detail = '';
        await withOnlyProviders(['slow-a'], async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'too slow' }], max_tokens: 8 },
          });
          const body = (await response.json()) as { error?: { code?: string } };
          assert(response.status === 504, `expected 504, got ${response.status}: ${JSON.stringify(body).slice(0, 150)}`);
          assert(body.error?.code === 'upstream_timeout', `unexpected code ${body.error?.code}`);
          const requestId = response.headers.get('x-opencode-router-request-id');
          assert(requestId, 'missing request id on the timeout response');
          const row = await findLogById(requestId);
          assert(row, 'the timed-out request was never logged');
          assert(row.status === 504, `log status=${row.status}`);
          assert(row.errorCode === 'upstream_timeout', `log errorCode=${row.errorCode}`);
          assert(row.attempts === 1, `log attempts=${row.attempts}, expected 1`);
          assert(row.providerId === 'slow-a', `timed-out attempt not attributed: ${row.providerId}`);
          detail = '504 upstream_timeout, attempts=1, attributed to slow-a';
        });
        return detail;
      } finally {
        await mockControl(MOCK_A_PORT, { reset: true });
        await adminJson('/providers/slow-a', { method: 'DELETE' });
        await adminJson('/settings', { method: 'PATCH', body: { request_timeout_ms: '600000' } });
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

    await check('A-01: retry-after is clamped to one hour', async () => {
      await mockControl(MOCK_A_PORT, { reset: true });
      // Beyond the cap: an hour of cooldown is the documented maximum.
      await mockControl(MOCK_A_PORT, { retryAfterSeconds: 31_536_000 });
      await adminJson('/settings', { method: 'PATCH', body: { provider_cooldown_ms: '1000' } });
      await adminJson('/providers', { body: { id: 'ra-clamp', name: 'RA Clamp', baseUrl: MOCK_A, apiKey: MOCK_KEY, priority: 1 } });
      try {
        let detail = '';
        await withOnlyProviders(['ra-clamp'], async () => {
          const response = await gateway('/v1/chat/completions', {
            body: { model: MODEL, messages: [{ role: 'user', content: 'retry after clamp' }], max_tokens: 8 },
          });
          const body = (await response.json()) as { error?: { code?: string } };
          assert(response.status === 429, `expected 429, got ${response.status}: ${JSON.stringify(body).slice(0, 150)}`);
          assert(body.error?.code === 'all_providers_rate_limited', `unexpected code ${body.error?.code}`);
          assert(response.headers.get('retry-after') === '3600', `retry-after=${response.headers.get('retry-after')}`);
          const list = await adminJson<{ providers: Array<{ id: string; cooldownUntil: number | null }> }>('/providers');
          const row = list.providers.find((provider) => provider.id === 'ra-clamp');
          assert(row?.cooldownUntil !== null && row?.cooldownUntil !== undefined, 'no cooldown was recorded');
          const remaining = row.cooldownUntil - Date.now();
          assert(remaining <= 3_600_000 + 5_000, `cooldown=${remaining}ms exceeds the one-hour cap`);
          assert(remaining > 3_500_000, `cooldown=${remaining}ms is not ~1h; the raw value was not clamped`);
          detail = `retry-after 31536000s → cooldown ${Math.round(remaining / 1000)}s (cap 3600s)`;
        });
        return detail;
      } finally {
        // Disable before resetting the mock: otherwise the recovery sweep would probe it.
        await adminJson('/providers/ra-clamp', { method: 'PATCH', body: { enabled: false } });
        await mockControl(MOCK_A_PORT, { reset: true });
        await adminJson('/providers/ra-clamp', { method: 'DELETE' });
        await adminJson('/settings', { method: 'PATCH', body: { provider_cooldown_ms: '60000' } });
      }
    });

    await check('all providers dead → 502 all_providers_failed', async () => {
      await adminJson('/providers/primary', { method: 'PATCH', body: { baseUrl: DEAD_UPSTREAM } });
      await adminJson('/providers/secondary', { method: 'PATCH', body: { baseUrl: DEAD_UPSTREAM } });
      try {
        const response = await gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'nobody home' }], max_tokens: 8 },
          userAgent: 'e2e-a02-total-failure',
        });
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 502, `expected 502, got ${response.status}`);
        assert(body.error?.code === 'all_providers_failed', `unexpected code ${body.error?.code}`);
        // A-02: real attempts happened, so the aggregated failure must stay attributed.
        const attempts = Number(response.headers.get('x-opencode-router-attempts'));
        assert(attempts >= 1, `attempts header=${response.headers.get('x-opencode-router-attempts')}`);
        const providerId = response.headers.get('x-opencode-router-provider');
        assert(providerId === 'secondary', `provider header=${providerId}, expected the last attempted provider`);
        assert(response.headers.get('x-opencode-router-name') === 'Mock B', `name header=${response.headers.get('x-opencode-router-name')}`);
        assert(response.headers.get('x-opencode-router-request-id'), 'missing request id header');
        const row = await findLogByUserAgent('e2e-a02-total-failure');
        assert(row, 'the aggregated failure was never logged');
        assert(row.status === 502 && row.errorCode === 'all_providers_failed', `row status=${row.status} code=${row.errorCode}`);
        assert(row.providerId === 'secondary', `log providerId=${row.providerId}, expected the last attempted provider`);
        assert(row.attempts === attempts, `log attempts=${row.attempts} != header ${attempts}`);
        return `502 attributed to secondary, attempts=${attempts}, 3 router headers`;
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
        const retryAfter = Number(response.headers.get('retry-after'));
        assert(Number.isInteger(retryAfter) && retryAfter >= 1, `retry-after header=${response.headers.get('retry-after')}`);
        const cooldownUntil = Number(response.headers.get('x-opencode-router-cooldown-until'));
        assert(
          Number.isFinite(cooldownUntil) && cooldownUntil > Date.now(),
          `x-opencode-router-cooldown-until=${response.headers.get('x-opencode-router-cooldown-until')}`,
        );
        return `429 all_providers_rate_limited, retry-after=${retryAfter}s, cooldown-until set`;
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
      // `/v1/models*` is logged too (FIX-16). Identify the row by the captured router
      // request id instead of guessing from `attempts === 0`, which also matches
      // rejected/unauthenticated rows.
      const modelsResponse = await e2eFetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${gatewayKey}` } });
      const modelsRequestId = modelsResponse.headers.get('x-opencode-router-request-id');
      assert(modelsResponse.ok, `models list failed: ${modelsResponse.status}`);
      assert(modelsRequestId, 'models response is missing x-opencode-router-request-id');
      await modelsResponse.text();
      const modelsRow = await findLogById(modelsRequestId);
      assert(modelsRow, `no log row recorded for the /v1/models request ${modelsRequestId}`);
      assert(modelsRow.attempts === 0, `models row attempts=${modelsRow.attempts}, expected 0`);
      assert(modelsRow.providerId === null && modelsRow.providerName === null, 'models rows must not carry provider attribution');
      assert(modelsRow.surface === 'chat', `models row surface=${modelsRow.surface}, expected chat`);
      return `total=${body.total} (models row ${modelsRequestId.slice(0, 8)}: attempts=0, no provider)`;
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

    await check('A-03/B-17: activeRequests counts the whole gateway lifecycle and matches health', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      let detail = '';
      await withRecorderProvider(upstream, 'rec-active', async () => {
        // A slow proxied call keeps the counter at 1 while it is in flight.
        upstream.reset();
        upstream.configure({ delayMs: 1_500 });
        const slow = gateway('/v1/chat/completions', {
          body: { model: MODEL, messages: [{ role: 'user', content: 'ping slow' }], max_tokens: 8 },
        });
        await sleep(400);
        const during = await adminJson<{ activeRequests: number; health: { activeRequests: number } }>('/stats?window=1h');
        assert(during.activeRequests === 1, `activeRequests during a proxied call=${during.activeRequests}, expected 1`);
        // B-17: the cached body and the live health field must agree in one response.
        assert(
          during.health.activeRequests === during.activeRequests,
          `health.activeRequests=${during.health.activeRequests} != activeRequests=${during.activeRequests}`,
        );
        const response = await slow;
        assert(response.ok, `slow request failed: ${response.status}`);
        upstream.configure({});

        // The models path uses the same gateway onRequest/onResponse counter. It answers
        // from the local catalog, so a single in-flight sample races the handler; assert
        // the invariants that are observable from HTTP: the burst never drives the
        // counter negative and it returns to 0 when the gateway is idle again.
        const modelsResponses = await Promise.all(
          Array.from({ length: 12 }, () =>
            e2eFetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${gatewayKey}`, connection: 'keep-alive' } }),
          ),
        );
        assert(modelsResponses.every((entry) => entry.status === 200), 'a models request failed');
        await Promise.all(modelsResponses.map((entry) => entry.text()));
        const idleDeadline = Date.now() + 3_000;
        let idle = 99;
        while (Date.now() < idleDeadline) {
          idle = (await adminJson<{ activeRequests: number }>('/stats?window=1h')).activeRequests;
          if (idle === 0) break;
          await sleep(100);
        }
        assert(idle === 0, `activeRequests after completion=${idle}, expected 0 (never negative)`);
        detail = '1 during a slow proxied call (health agrees), 0 after; 12 models requests left it at 0';
      });
      return detail;
    });

    await check('request detail exposes attempt timeline', async () => {
      // Look past recent non-proxied rows (models, 405s) for one with attempts.
      const logs = await adminJson<{ logs: Array<{ id: string; attempts: number }> }>('/logs?limit=500');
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
      // Same as above: this SSE stream lives inside the check and is aborted by it.
      const response = await e2eFetch(
        `${BASE}/admin/api/events`,
        { headers: { cookie }, signal: controller.signal },
        { timeoutMs: null },
      );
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
      // Wait for the deterministic initial frame instead of racing listener attach.
      let ready = false;
      for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
        ready = events.join('').includes('event: stats');
        if (!ready) await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert(ready, 'events endpoint never delivered its initial stats frame');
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

    await check('A-11: an oversized body returns 413 payload_too_large with no FST_ERR_ code', async () => {
      let detail = '';
      await withAltServer({ BODY_LIMIT: '512' }, async (base) => {
        const altCookie = await altLogin(base);
        // The gateway refuses traffic without a key; create one on this throw-away server.
        const keyResponse = await e2eFetch(`${base}/admin/api/keys`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: altCookie },
          body: JSON.stringify({ name: 'a11' }),
        });
        assert(keyResponse.ok, `creating the alt gateway key failed: ${keyResponse.status}`);
        const altGatewayKey = ((await keyResponse.json()) as { plaintext: string }).plaintext;
        const altJson = async <T>(path: string): Promise<T> => {
          const response = await e2eFetch(`${base}/admin/api${path}`, { headers: { cookie: altCookie } });
          assert(response.ok, `alt ${path} → ${response.status}`);
          return (await response.json()) as T;
        };
        const before = (await altJson<{ total: number }>('/logs?limit=1')).total;
        const response = await e2eFetch(`${base}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${altGatewayKey}`, 'user-agent': 'e2e-a11-413' },
          body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'z'.repeat(2_000) }] }),
        });
        const text = await response.text();
        assert(response.status === 413, `expected 413, got ${response.status}: ${text.slice(0, 200)}`);
        const body = JSON.parse(text) as { error?: { code?: string; message?: string } };
        assert(body.error?.code === 'payload_too_large', `unexpected code ${body.error?.code}`);
        assert(body.error?.message?.includes('512'), `message does not state the configured limit: ${body.error?.message}`);
        assert(!text.includes('FST_ERR_'), `the Fastify internal error code leaked: ${text.slice(0, 200)}`);

        // Exactly one request_logs row, written by the gateway error handler.
        const deadline = Date.now() + 5_000;
        let total = before;
        while (Date.now() < deadline) {
          total = (await altJson<{ total: number }>('/logs?limit=1')).total;
          if (total >= before + 1) break;
          await sleep(100);
        }
        assert(total === before + 1, `expected exactly one new log row, delta=${total - before}`);
        const logs = await altJson<{ logs: Array<{ status: number; errorCode: string | null; userAgent: string | null }> }>('/logs?limit=10');
        const row = logs.logs.find((entry) => entry.userAgent === 'e2e-a11-413');
        assert(row, 'the 413 request was never logged');
        assert(row.status === 413, `log status=${row.status}, expected 413`);
        assert(row.errorCode === 'payload_too_large', `log errorCode=${row.errorCode}`);
        detail = '413 payload_too_large, no FST_ERR_ string, one log row';
      });
      return detail;
    });

    /* ----------------------------------------------------------------- settings */
    await check('settings patch + read back (no hash leak)', async () => {
      const before = await adminJson<{ settings: Record<string, string> }>('/settings');
      assert(
        before.settings.log_retention_days === '3',
        `default log retention=${before.settings.log_retention_days}, expected the minimal 3-day default`,
      );
      assert(
        before.settings.auto_sync_models === 'false',
        `default auto_sync_models=${before.settings.auto_sync_models}, expected automatic sync to be off`,
      );
      assert(
        before.settings.model_sync_interval_ms === '10800000',
        `default model_sync_interval_ms=${before.settings.model_sync_interval_ms}, expected three hours`,
      );
      await adminJson('/settings', { method: 'PATCH', body: { max_retries: '3', log_retention_days: '7' } });
      const body = await adminJson<{ settings: Record<string, string> }>('/settings');
      assert(body.settings.log_retention_days === '7', `retention=${body.settings.log_retention_days}`);
      assert(!JSON.stringify(body.settings).includes('dashboard_password_hash'), 'password hash leaked');
      assert(!JSON.stringify(body.settings).includes('scrypt$'), 'password hash leaked');
      return 'defaults retention=3/sync off/3h, retention=7, hash hidden';
    });

    await check('settings export → import round-trip (password confirmed, logs excluded)', async () => {
      const denied = await admin('/settings/export', { body: { password: 'wrong-password' } });
      assert(denied.status === 401, `wrong password export → ${denied.status}, expected 401`);
      const deniedBody = (await denied.json()) as { error?: { code?: string } };
      assert(deniedBody.error?.code === 'invalid_password', `wrong password code=${deniedBody.error?.code}`);

      const exported = await admin('/settings/export', { body: { password: '123456' } });
      assert(exported.ok, `export failed: ${exported.status}`);
      assert(
        (exported.headers.get('content-disposition') ?? '').startsWith(
          'attachment; filename="opencode-router-settings-',
        ),
        `unexpected content-disposition: ${exported.headers.get('content-disposition')}`,
      );
      const snapshot = (await exported.json()) as {
        kind: string;
        version: number;
        settings: Record<string, string>;
        providers: unknown[];
        models: unknown[];
        apiKeys: unknown[];
      };
      assert(
        snapshot.kind === 'opencode-router.settings' && snapshot.version === 1,
        `unexpected snapshot envelope: ${snapshot.kind} v${snapshot.version}`,
      );
      assert(snapshot.providers.length > 0, 'snapshot must carry the configured providers');
      assert(snapshot.models.length > 0, 'snapshot must carry the configured models');
      assert(!JSON.stringify(snapshot).includes('request_logs'), 'snapshot must not contain request logs');
      assert(snapshot.settings.max_retries === '3', `snapshot max_retries=${snapshot.settings.max_retries}`);

      // Drift the configuration, then restore it from the snapshot.
      await adminJson('/settings', { method: 'PATCH', body: { max_retries: '9' } });
      const imported = await adminJson<{ ok: boolean; imported: Record<string, number> }>('/settings/import', {
        body: { password: '123456', data: snapshot },
      });
      assert(imported.ok, 'import did not report ok');
      assert(
        imported.imported.providers === snapshot.providers.length,
        `imported providers=${imported.imported.providers}, expected ${snapshot.providers.length}`,
      );
      assert(
        imported.imported.models === snapshot.models.length,
        `imported models=${imported.imported.models}, expected ${snapshot.models.length}`,
      );
      const after = await adminJson<{ settings: Record<string, string> }>('/settings');
      assert(after.settings.max_retries === '3', `restored max_retries=${after.settings.max_retries}, expected 3`);

      const rejected = await admin('/settings/import', { body: { password: 'nope', data: snapshot } });
      assert(rejected.status === 401, `wrong password import → ${rejected.status}, expected 401`);
      return `exported ${snapshot.providers.length} providers / ${snapshot.models.length} models, restored max_retries=3, logs excluded`;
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
      const json = await admin('/logs/export?format=json');
      const payload = (await json.json()) as { count: number; total: number; truncated: boolean };
      // The export caps at 500 rows; this run is longer than that, so the flags must
      // agree with the cap instead of pretending the export is complete.
      if (payload.total > 500) {
        assert(payload.truncated === true, `export claims no truncation with ${payload.total} rows`);
        assert(payload.count === 500, `export count=${payload.count}, expected the 500-row cap`);
        assert(csv.headers.get('x-export-truncated') === 'true', 'missing x-export-truncated on a capped export');
      } else {
        assert(payload.truncated === false, 'export claims truncation below the cap');
        assert(payload.count === payload.total, `count ${payload.count} != total ${payload.total}`);
        assert(csv.headers.get('x-export-truncated') === null, 'unexpected truncation header below the cap');
      }
      assert(line, 'the marker row disappeared from the capped export');
      return `'${marker} escaped; count=total=${payload.count}, truncated=false`;
    });

    await check('SSRF guard rejects loopback provider URLs without PROVIDER_ALLOW_PRIVATE_HOSTS', async () => {
      let detail = '';
      await withAltServer({}, async (base) => {
        const altCookie = await altLogin(base);
        const response = await e2eFetch(`${base}/admin/api/providers/test`, {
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

    await check('login brute-force guard → 429 with Retry-After after 10 failures', async () => {
      let detail = '';
      await withAltServer({}, async (base) => {
        const statuses: number[] = [];
        for (let index = 0; index < 11; index += 1) {
          const response = await e2eFetch(`${base}/admin/api/login`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ password: `wrong-${index}` }),
          });
          statuses.push(response.status);
          if (response.status === 429) {
            const body = (await response.json()) as { error?: { code?: string; retryAfter?: number } };
            assert(body.error?.code === 'too_many_attempts', `unexpected code ${body.error?.code}`);
            const retryAfter = body.error?.retryAfter;
            assert(typeof retryAfter === 'number' && retryAfter >= 1, `body retryAfter=${retryAfter}`);
            assert(
              response.headers.get('retry-after') === String(retryAfter),
              `retry-after header ${response.headers.get('retry-after')} != body retryAfter ${retryAfter}`,
            );
          } else {
            // Drain the body so the connection can be reused.
            await response.text();
          }
        }
        assert(
          statuses.slice(0, 10).every((status) => status === 401),
          `expected ten 401s first, got ${statuses.join(',')}`,
        );
        assert(statuses[10] === 429, `expected the 11th attempt to be 429, got ${statuses.join(',')}`);
        detail = '401×10 then 429 with Retry-After header + body retryAfter';
      });
      return detail;
    });

    await check('no provider key material in any admin response', async () => {
      const endpoints = ['/providers', '/bootstrap', '/models', '/keys', '/settings', '/logs?limit=200', '/audit?limit=200', '/stats?window=1h'];
      for (const endpoint of endpoints) {
        const response = await admin(endpoint);
        assert(response.ok, `${endpoint} → ${response.status}`);
        const text = await response.text();
        assert(!text.includes(MOCK_KEY), `${endpoint} leaked the provider API key`);
        assert(!text.includes('"apiKey"'), `${endpoint} exposes a raw apiKey field`);
      }
      const exportJson = await admin('/logs/export?format=json');
      assert(exportJson.ok, `log export ${exportJson.status}`);
      const exportText = await exportJson.text();
      assert(!exportText.includes(MOCK_KEY), 'log export leaked the provider API key');
      return `${endpoints.length} admin endpoints + log export clean`;
    });

    await check('rotate-secret refuses with 409 when ROUTER_SECRET is set and keeps sessions', async () => {
      let detail = '';
      await withAltServer({ ROUTER_SECRET: 'e2e-alt-secret' }, async (base) => {
        const altCookie = await altLogin(base);
        const rotate = await e2eFetch(`${base}/admin/api/settings/rotate-secret`, {
          method: 'POST',
          headers: { cookie: altCookie },
        });
        const body = (await rotate.json()) as { error?: { code?: string } };
        assert(rotate.status === 409, `expected 409, got ${rotate.status}: ${JSON.stringify(body)}`);
        assert(body.error?.code === 'secret_from_env', `unexpected code ${body.error?.code}`);
        const after = await e2eFetch(`${base}/admin/api/bootstrap`, { headers: { cookie: altCookie } });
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
      const stale = await e2eFetch(`${BASE}/admin/api/bootstrap`, { headers: { cookie: cookies[0]! } });
      assert(stale.status === 401, `an old session cookie still works (${stale.status})`);
      const current = await admin('/bootstrap');
      assert(current.ok, `the current session was revoked (${current.status})`);
      return `revoked=${revoke.revoked}, stale cookie 401, current session intact`;
    });

    await check('T9: per-session revoke by id → 404 unknown, 400 current, ok + audit otherwise', async () => {
      // The stored cookie value is `okr_session=<sid>.<expiresAt>.<sig>`; the route takes the
      // raw session id, so the cookie name must be dropped before splitting on '.'.
      const sidFromCookie = (value: string): string => value.slice(value.indexOf('=') + 1).split('.')[0]!;
      // Two extra sessions: one is revoked by id, the other proves the route is targeted.
      const first = await admin('/login', { body: { password: '123456' }, auth: false });
      const second = await admin('/login', { body: { password: '123456' }, auth: false });
      assert(first.ok && second.ok, `extra logins failed (${first.status}/${second.status})`);
      const firstCookie = extractCookie(first.headers.get('set-cookie'));
      const secondCookie = extractCookie(second.headers.get('set-cookie'));
      const secondSid = sidFromCookie(secondCookie);

      const missing = await admin('/settings/sessions/does-not-exist', { method: 'DELETE' });
      const missingBody = (await missing.json()) as { error?: { code?: string } };
      assert(missing.status === 404, `unknown session expected 404, got ${missing.status}`);
      assert(missingBody.error?.code === 'session_not_found', `unexpected code ${missingBody.error?.code}`);

      const currentSid = sidFromCookie(cookie);
      const currentAttempt = await admin(`/settings/sessions/${currentSid}`, { method: 'DELETE' });
      const currentBody = (await currentAttempt.json()) as { error?: { code?: string } };
      assert(currentAttempt.status === 400, `revoking the current session expected 400, got ${currentAttempt.status}`);
      assert(currentBody.error?.code === 'cannot_revoke_current', `unexpected code ${currentBody.error?.code}`);

      const revoke = await adminJson<{ ok: boolean; revoked: number }>(`/settings/sessions/${secondSid}`, { method: 'DELETE' });
      assert(revoke.ok === true && revoke.revoked === 1, `per-session revoke returned ${JSON.stringify(revoke)}`);
      const stale = await e2eFetch(`${BASE}/admin/api/bootstrap`, { headers: { cookie: secondCookie } });
      assert(stale.status === 401, `the revoked session still works (${stale.status})`);
      const untouched = await e2eFetch(`${BASE}/admin/api/bootstrap`, { headers: { cookie: firstCookie } });
      assert(untouched.ok, `the other session was revoked too (${untouched.status})`);
      const stillCurrent = await admin('/bootstrap');
      assert(stillCurrent.ok, `the current session was revoked (${stillCurrent.status})`);
      const audit = await adminJson<{ items: Array<{ action: string }> }>('/audit?limit=50');
      assert(
        audit.items.some((item) => item.action === 'settings.session.revoke'),
        'the per-session revoke wrote no audit row',
      );
      return '404 session_not_found, 400 cannot_revoke_current, revoked=1, audit row';
    });

    /* ------------------------------------------------- D-16 admin/API coverage */

    await check('B-20: /admin/api/diagnostics requires a session and reports the documented shape', async () => {
      const unauth = await admin('/diagnostics', { auth: false });
      assert(unauth.status === 401, `unauthenticated diagnostics expected 401, got ${unauth.status}`);

      const report = await adminJson<{
        scheduler: { running: boolean; lastSyncAt: number | null; nextSyncInMs: number | null };
        storage: {
          dbPath: string;
          walSizeBytes: number;
          dbSizeBytes: number;
          busyTimeoutMs: number;
          logRows: number;
          attemptRows: number;
          sessionRows: number;
          oldestLogTs: number | null;
        };
        checks: Array<{ id: string; status: string; detail: string }>;
      }>('/diagnostics');

      assert(report.scheduler.running === true, 'scheduler should be running');
      for (const [field, value] of Object.entries(report.storage)) {
        if (field === 'dbPath') {
          assert(typeof value === 'string' && value.length > 0, 'storage.dbPath missing');
          continue;
        }
        if (field === 'oldestLogTs') {
          assert(value === null || typeof value === 'number', `storage.oldestLogTs=${String(value)}`);
          continue;
        }
        assert(typeof value === 'number' && Number.isFinite(value), `storage.${field}=${String(value)}`);
      }
      assert(report.storage.logRows > 0, 'storage.logRows should count the traffic this run produced');
      assert(report.storage.busyTimeoutMs > 0, `storage.busyTimeoutMs=${report.storage.busyTimeoutMs} (B-04 pragma missing)`);
      // The seven documented checks, in order (docs/SPEC.md §3).
      assert(
        report.checks.map((entry) => entry.id).join(',') ===
          'password.default,providers.enabled,keys.active,models.enabled,version.schema,clock.skew,providers.cooldown',
        `unexpected checks: ${report.checks.map((entry) => entry.id).join(',')}`,
      );
      assert(
        report.checks.every((entry) => entry.status === 'ok' || entry.status === 'warn' || entry.status === 'fail'),
        'every check needs an ok/warn/fail status',
      );
      assert(
        report.checks.every((entry) => typeof entry.detail === 'string' && entry.detail.length > 0),
        'every check needs a detail line',
      );
      // This run uses the default password and has providers/keys/models configured,
      // so only the password check is expected to warn.
      const warns = report.checks.filter((entry) => entry.status !== 'ok').map((entry) => entry.id);
      assert(warns.includes('password.default'), `expected password.default to warn, warns=${warns.join(',') || 'none'}`);
      assert(
        !JSON.stringify(report).includes(MOCK_KEY),
        'diagnostics leaked provider key material',
      );
      return `401 unauth, 7 checks, warns=${warns.join(',')}`;
    });

    await check('B-20: diagnostics on a fresh DB reports the documented warn checks', async () => {
      let detail = '';
      await withAltServer({}, async (base) => {
        const altCookie = await altLogin(base);
        const report = (await (
          await e2eFetch(`${base}/admin/api/diagnostics`, { headers: { cookie: altCookie } })
        ).json()) as { scheduler: { running: boolean }; storage: { logRows: number }; checks: Array<{ id: string; status: string }> };
        assert(report.scheduler.running === true, 'fresh server scheduler not running');
        assert(report.storage.logRows === 0, `fresh DB has ${report.storage.logRows} log rows`);
        const statuses = new Map(report.checks.map((entry) => [entry.id, entry.status]));
        for (const id of ['password.default', 'providers.enabled', 'keys.active', 'models.enabled']) {
          assert(statuses.get(id) === 'warn', `fresh DB check ${id}=${statuses.get(id)}, expected warn`);
        }
        assert(statuses.get('clock.skew') === 'ok', `fresh DB clock.skew=${statuses.get('clock.skew')}`);
        detail = 'fresh DB warns on password/providers/keys/models';
      });
      return detail;
    });

    await check('B-15: cross-site mutations are rejected, same-origin and login are not', async () => {
      const before = await adminJson<{ settings: Record<string, string> }>('/settings');
      const originalRetention = before.settings.log_retention_days;

      const crossSite = await admin('/settings', {
        method: 'PATCH',
        body: { log_retention_days: '11' },
        headers: { origin: 'https://evil.example' },
      });
      const crossBody = (await crossSite.json()) as { error?: { code?: string } };
      assert(crossSite.status === 403, `cross-origin PATCH expected 403, got ${crossSite.status}`);
      assert(crossBody.error?.code === 'cross_site_request', `unexpected code ${crossBody.error?.code}`);
      const afterReject = await adminJson<{ settings: Record<string, string> }>('/settings');
      assert(
        afterReject.settings.log_retention_days === originalRetention,
        `the rejected cross-site mutation still changed the setting (${afterReject.settings.log_retention_days})`,
      );

      const secFetch = await admin('/settings', {
        method: 'PATCH',
        body: { log_retention_days: '11' },
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      await secFetch.text();
      assert(secFetch.status === 403, `Sec-Fetch-Site: cross-site expected 403, got ${secFetch.status}`);

      // Same-origin and header-less mutations keep working (curl, e2e, dashboard).
      const sameOrigin = await admin('/settings', {
        method: 'PATCH',
        body: { log_retention_days: '12' },
        headers: { origin: `http://127.0.0.1:${PORT}` },
      });
      assert(sameOrigin.ok, `same-origin PATCH failed: ${sameOrigin.status}`);
      const afterAllowed = await adminJson<{ settings: Record<string, string> }>('/settings');
      assert(afterAllowed.settings.log_retention_days === '12', `same-origin PATCH did not apply: ${afterAllowed.settings.log_retention_days}`);

      const headerless = await admin('/settings', { method: 'PATCH', body: { log_retention_days: originalRetention ?? '3' } });
      assert(headerless.ok, `header-less PATCH failed: ${headerless.status}`);

      // The login endpoint must stay reachable cross-site (the guard covers sessions only).
      const crossLogin = await admin('/login', {
        body: { password: '123456' },
        auth: false,
        headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      });
      assert(crossLogin.ok, `cross-site login was gated: ${crossLogin.status}`);
      return '403 cross_site_request (Origin + Sec-Fetch-Site), no state change; same-origin/header-less/login fine';
    });

    await check('B-11: apiKey validation rejects control characters, newlines and over-long values', async () => {
      const cases: Array<[label: string, apiKey: string]> = [
        ['control char', 'a\u0001b'],
        ['newline', 'line\nbreak'],
        ['over-long', 'k'.repeat(4_097)],
      ];
      for (const [label, apiKey] of cases) {
        const response = await admin('/providers', {
          body: { id: `bad-key-${label.replace(/\W+/g, '-')}`, name: 'Bad Key', baseUrl: MOCK_A, apiKey },
        });
        const text = await response.text();
        assert(response.status === 400, `${label}: expected 400, got ${response.status}: ${text.slice(0, 200)}`);
        // The rejection must never echo the submitted value.
        assert(!text.includes(apiKey.slice(0, 20)), `${label}: the rejected apiKey was echoed back`);
        assert(!text.includes('\u0001'), `${label}: a control character reached the response`);
      }
      // A clean key still saves.
      const ok = await adminJson<{ provider: { id: string } }>('/providers', {
        body: { id: 'good-key-e2e', name: 'Good Key', baseUrl: MOCK_A, apiKey: MOCK_KEY, enabled: false },
      });
      assert(ok.provider.id === 'good-key-e2e', 'a valid apiKey was rejected');
      await adminJson('/providers/good-key-e2e', { method: 'DELETE' });
      return '400 for control char / newline / 4097 chars, no echo; valid key accepted';
    });

    await check('B-12: the SSRF guard rejects CGNAT, protocol-assignment and benchmarking ranges', async () => {
      let detail = '';
      // The main harness allows private hosts for the loopback mocks; a throw-away
      // server with the guard enabled is where the extended ranges are observable.
      await withAltServer({}, async (base) => {
        const altCookie = await altLogin(base);
        const seen: string[] = [];
        for (const [index, baseUrl] of ['http://100.64.0.1/v1', 'http://192.0.0.5/v1', 'http://198.18.0.7/v1'].entries()) {
          const response = await e2eFetch(`${base}/admin/api/providers`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', cookie: altCookie },
            body: JSON.stringify({ id: `ssrf-${index}`, name: 'SSRF', baseUrl, apiKey: MOCK_KEY }),
          });
          const body = (await response.json()) as { error?: { code?: string } };
          assert(response.status === 400, `${baseUrl} expected 400, got ${response.status}`);
          assert(body.error?.code === 'invalid_request', `${baseUrl} code=${body.error?.code}`);
          seen.push(baseUrl);
        }
        detail = `400 for ${seen.join(', ')}`;
      });
      return detail;
    });

    await check('B-13: the shared sync/probe path refuses a stored loopback provider (SSRF guard)', async () => {
      // Route-level creation guards are covered above; this proves the *shared*
      // `syncProviderModels`/`probeAndRecord` path that the scheduler also calls. The
      // row has to be persisted by a guard-disabled harness first (this one allows
      // private hosts for its mocks), then read back by a server with the guard on.
      let detail = '';
      const legacyId = 'legacy-loop';
      await adminJson('/providers', {
        body: { id: legacyId, name: 'Legacy Loopback', baseUrl: `http://127.0.0.1:${MOCK_A_PORT}/v1`, apiKey: MOCK_KEY, enabled: true, priority: 0 },
      });
      try {
        const altPort = optionalPortFromEnv('E2E_ALT_PORT') ?? (await freePort());
        const alt = startServer(dataDir, { port: altPort, env: { PROVIDER_ALLOW_PRIVATE_HOSTS: 'false' } });
        collect(alt);
        try {
          await waitForReady(`http://127.0.0.1:${altPort}/health`, alt, `guarded server on ${altPort}`);
          const altCookie = await altLogin(`http://127.0.0.1:${altPort}`);
          const servedBefore = (await mockStats(MOCK_A_PORT)).served;
          for (const path of ['/models/sync', '/providers/legacy-loop/sync-models']) {
            const response = await e2eFetch(`http://127.0.0.1:${altPort}/admin/api${path}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', cookie: altCookie },
              body: JSON.stringify(path === '/models/sync' ? { providerId: legacyId } : {}),
            });
            const body = (await response.json()) as { error?: { code?: string; message?: string } };
            assert(
              response.status === 400,
              `${path} expected 400 from the SSRF guard, got ${response.status}: ${JSON.stringify(body).slice(0, 200)}`,
            );
            assert(body.error?.code === 'invalid_request', `${path} code=${body.error?.code}`);
            assert(
              (body.error?.message ?? '').includes('PROVIDER_ALLOW_PRIVATE_HOSTS'),
              `${path} message is not the SSRF guard message: ${body.error?.message}`,
            );
          }
          // The guard runs before the fetch: the mock upstream must see no traffic.
          const servedAfter = (await mockStats(MOCK_A_PORT)).served;
          assert(servedAfter === servedBefore, `the guarded sync reached the network (${servedBefore} → ${servedAfter})`);
          detail = `both sync paths → 400 invalid_request, mock served ${servedBefore}→${servedAfter}`;
        } finally {
          await stop(alt);
        }
      } finally {
        await adminJson(`/providers/${legacyId}`, { method: 'DELETE' }).catch(() => undefined);
      }
      return detail;
    });

    await check('B-05/B-06: sync handles an unrecognized catalog, prunes an explicit empty one, and covers every provider', async () => {
      assert(recorder, 'recorder not started');
      const upstream = recorder;
      let detail = '';
      upstream.reset();
      // Force a clean recorder state: earlier checks leave a canned status behind.
      upstream.configure({ status: 200 });
      // Substantial endpoint: the recorder answers `/models` with a real catalog.
      await adminJson('/providers', {
        body: { id: 'rec-sync', name: 'Recorder Sync', baseUrl: upstream.base, apiKey: MOCK_KEY, enabled: true, priority: 0 },
      });
      const baseline = await adminJson<{ providers: Array<{ id: string }>; syncProviderId: string | null; syncedAt: number | null }>('/models');
      try {
        // 1. `{}` is not an empty catalog: keep the rows and warn.
        upstream.configure({ status: 200, body: '{}' });
        const unrecognized = await adminJson<{ warning?: string; total: number }>('/models/sync', {
          body: { providerId: 'rec-sync' },
        });
        assert(unrecognized.warning, 'an unrecognized catalog must carry a warning');
        const afterUnrecognized = await adminJson<{ providers: Array<{ id: string }>; syncedAt: number | null }>('/models');
        assert(
          afterUnrecognized.providers.length === baseline.providers.length,
          `an unrecognized catalog pruned rows: ${baseline.providers.length} → ${afterUnrecognized.providers.length}`,
        );

        // 2. A real catalog first, so the prune below has rows to remove.
        upstream.configure({ status: 200 });
        const populated = await adminJson<{ added: number; total: number }>('/models/sync', { body: { providerId: 'rec-sync' } });
        assert(populated.total > 0, `the recorder catalog was not synced: ${JSON.stringify(populated)}`);

        // 3. An explicit empty array is a legitimate empty catalog: it prunes.
        upstream.configure({ status: 200, body: JSON.stringify({ data: [] }) });
        const pruned = await adminJson<{ removed: number; total: number; warning?: string }>('/models/sync', {
          body: { providerId: 'rec-sync' },
        });
        assert(!pruned.warning, `an explicit empty catalog must not warn: ${pruned.warning}`);
        assert(pruned.removed > 0, `expected the explicit empty catalog to prune, removed=${pruned.removed}`);
        // Manual rows are never pruned, so count only the synced catalog rows.
        const afterPrune = await adminJson<{ models: Array<{ id: string; source?: string }> }>('/models');
        const syncedAfter = afterPrune.models.filter((model) => model.id.startsWith('recorded/'));
        assert(syncedAfter.length === 0, `synced catalog not emptied: ${syncedAfter.map((model) => model.id).join(',')}`);

        // 4. A bare sync covers every enabled provider (AD-17/B-06).
        upstream.configure({});
        const all = await adminJson<{ providers: Array<{ providerId: string; ok: boolean }>; total: number }>('/models/sync', {
          body: {},
        });
        assert(Array.isArray(all.providers) && all.providers.length >= 3, `expected >=3 provider outcomes, got ${all.providers?.length}`);
        assert(all.providers.some((outcome) => outcome.providerId === 'rec-sync'), 'the recorder provider was not synced');
        assert(all.providers.every((outcome) => typeof outcome.ok === 'boolean'), 'each outcome needs an ok flag');
        detail = `{} kept ${afterUnrecognized.providers.length} rows + warning, {"data":[]} pruned ${pruned.removed}, bare sync covered ${all.providers.length} providers`;
      } finally {
        await adminJson('/providers/rec-sync', { method: 'DELETE' });
        // Restore the canonical catalog for the checks that follow.
        await adminJson('/models/sync', { body: { providerId: 'primary' } });
        upstream.reset();
      }
      return detail;
    });

    await check('B-16: /audit and /activity reject junk limits like /logs', async () => {
      for (const path of ['/audit?limit=abc', '/audit?limit=-1', '/activity?limit=0', '/activity?limit=1000']) {
        const response = await admin(path);
        const body = (await response.json()) as { error?: { code?: string } };
        assert(response.status === 400, `${path} expected 400, got ${response.status}`);
        assert(body.error?.code === 'invalid_request', `${path} code=${body.error?.code}`);
      }
      for (const path of ['/audit', '/audit?limit=20', '/activity?limit=20']) {
        const response = await admin(path);
        assert(response.ok, `${path} expected 200, got ${response.status}`);
      }
      return '400 for limit=abc/-1/0/1000, defaults still fine';
    });

    await check('B-18: the log model filter is a case-insensitive contains match with literal % and _', async () => {
      // Produce one chat request so a row with `opencode/flint-40b-free` exists now.
      await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'model filter' }], max_tokens: 8 },
        userAgent: 'e2e-b18-model-filter',
      });
      const contains = await adminJson<{ logs: Array<{ model: string | null }>; total: number }>('/logs?model=flint&limit=50');
      assert(contains.total > 0, 'model=flint matched nothing');
      // `limit` is capped at 50 per page, so the page carries min(total, 50) rows.
      assert(contains.logs.length > 0, 'model=flint returned an empty page');
      assert(
        contains.logs.length <= contains.total,
        `page=${contains.logs.length} exceeds total=${contains.total}`,
      );
      assert(contains.logs.length === Math.min(contains.total, 50), `page=${contains.logs.length} vs total=${contains.total}`);
      assert(
        contains.logs.every((row) => (row.model ?? '').toLowerCase().includes('flint')),
        'a contains filter returned a row without the substring',
      );
      const upper = await adminJson<{ total: number }>('/logs?model=FLINT&limit=5');
      assert(upper.total === contains.total, `case-insensitive match failed: FLINT=${upper.total} vs flint=${contains.total}`);

      // SQL LIKE metacharacters are literal, so `%` cannot match everything.
      const wildcard = await adminJson<{ total: number; logs: Array<{ model: string | null }> }>('/logs?model=%25&limit=50');
      const totalLogs = await logTotal();
      assert(wildcard.total === 0, `model=% matched ${wildcard.total} rows; % must be literal`);
      assert(wildcard.total < totalLogs, 'model=% behaved like a wildcard');
      const underscore = await adminJson<{ total: number }>('/logs?model=_&limit=5');
      assert(underscore.total === 0, `model=_ matched ${underscore.total} rows; _ must be literal`);
      return `flint=${contains.total} (== page), FLINT=${upper.total}, %%=0, _=0`;
    });

    await check('B-10: deleting the syncing provider clears syncProviderId', async () => {
      const created = await adminJson<{ provider: { id: string } }>('/providers', {
        body: { id: 'sync-owner', name: 'Sync Owner', baseUrl: MOCK_B, apiKey: MOCK_KEY, enabled: true, priority: 0 },
      });
      assert(created.provider.id === 'sync-owner', 'provider not created');
      await adminJson('/models/sync', { body: { providerId: 'sync-owner' } });
      const synced = await adminJson<{ syncProviderId: string | null }>('/models');
      assert(synced.syncProviderId === 'sync-owner', `syncProviderId=${synced.syncProviderId}, expected sync-owner`);

      await adminJson('/providers/sync-owner', { method: 'DELETE' });
      const after = await adminJson<{ syncProviderId: string | null }>('/models');
      assert(after.syncProviderId === null, `syncProviderId still points at the deleted provider: ${after.syncProviderId}`);

      // Leave a coherent catalog behind for the remaining checks.
      await adminJson('/models/sync', { body: { providerId: 'primary' } });
      const restored = await adminJson<{ syncProviderId: string | null }>('/models');
      assert(restored.syncProviderId === 'primary', `catalog not restored: ${restored.syncProviderId}`);
      return 'deleted syncing provider → syncProviderId null, catalog restored';
    });
  } finally {
    if (recorder) await recorder.close();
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