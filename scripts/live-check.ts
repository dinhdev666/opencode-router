import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HARNESS_PINNED_ENV,
  HARNESS_WEB_DIST_DIR,
  harnessChildEnv,
  harnessRepoPath,
  harnessTsxImport,
  stopChild,
  waitForHttpOk,
} from './lib/harness.js';
import { portFromEnv } from './lib/e2e-http.js';

/**
 * Live smoke test against a real provider endpoint (default: the reference provider).
 *
 * Unlike scripts/e2e.ts (deterministic mocks) this hits the network. When the upstream
 * answers `429` (rate limit/quota) the affected probe is reported as SKIP instead of
 * FAIL, so the command stays useful after a free-tier quota is exhausted. The decision
 * comes from the upstream status alone — never from the wording of an error message.
 *
 * Usage: pnpm test:live
 * Env: LIVE_PORT (20194), LIVE_UPSTREAM, LIVE_KEY, LIVE_MODEL, LIVE_VISION_MODEL,
 *      LIVE_REQUEST_TIMEOUT_MS (60000, per-request deadline)
 */

const PORT = portFromEnv('LIVE_PORT', 20194);
const BASE = `http://127.0.0.1:${PORT}`;
const UPSTREAM = process.env.LIVE_UPSTREAM ?? process.env.E2E_UPSTREAM ?? 'http://127.0.0.1:20123/v1';
const UPSTREAM_KEY = process.env.LIVE_KEY ?? process.env.E2E_UPSTREAM_KEY ?? 'sk-dummy-123';
const MODEL = process.env.LIVE_MODEL ?? 'opencode/flint-40b-free';
const VISION_MODEL = process.env.LIVE_VISION_MODEL ?? 'opencode/hy4-flash-free';

/** Deadline applied to every live HTTP call when `LIVE_REQUEST_TIMEOUT_MS` is unset. */
export const DEFAULT_LIVE_REQUEST_TIMEOUT_MS = 60_000;

/**
 * Active per-request deadline. A hanging provider used to wedge `pnpm test:live` with no
 * diagnostic; a non-numeric or non-positive override falls back to the default instead of
 * throwing inside `AbortSignal.timeout()` (T19).
 */
export const LIVE_REQUEST_TIMEOUT_MS = ((): number => {
  const override = Number(process.env.LIVE_REQUEST_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_LIVE_REQUEST_TIMEOUT_MS;
})();

/** `fetch` with the live-check deadline; the failure names the method, URL and budget. */
async function liveFetch(url: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(LIVE_REQUEST_TIMEOUT_MS) });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(`${init.method ?? 'GET'} ${url} — ${cause} (deadline ${LIVE_REQUEST_TIMEOUT_MS}ms)`);
  }
}

type Outcome = 'PASS' | 'FAIL' | 'SKIP';
const outcomes: Array<{ name: string; outcome: Outcome; detail: string }> = [];
let cookie = '';
let gatewayKey = '';

/**
 * Raised when the upstream itself reports a rate limit/quota (`429`). SKIP is derived
 * from that status, never from the wording of an error message.
 */
class UpstreamQuotaError extends Error {}

function report(name: string, outcome: Outcome, detail: string): void {
  outcomes.push({ name, outcome, detail });
  console.log(`${outcome}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function check(name: string, fn: () => Promise<string | void>): Promise<void> {
  try {
    const detail = await fn();
    report(name, 'PASS', detail ?? '');
  } catch (error) {
    if (error instanceof UpstreamQuotaError) {
      report(name, 'SKIP', `upstream quota/rate limit: ${error.message.slice(0, 200)}`);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    report(name, 'FAIL', message.slice(0, 300));
  }
}

async function admin(path: string, options: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.auth !== false && cookie) headers.cookie = cookie;
  return liveFetch(`${BASE}/admin/api${path}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function adminJson<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await admin(path, options);
  const text = await response.text();
  if (!response.ok) {
    const detail = `${path} → ${response.status}: ${text.slice(0, 300)}`;
    // Status-driven SKIP: a quota-limited upstream surfaces as 429 through the admin API.
    if (response.status === 429) throw new UpstreamQuotaError(detail);
    throw new Error(detail);
  }
  return text ? (JSON.parse(text) as T) : ({} as T);
}

async function gateway(path: string, payload: { body: unknown } | unknown): Promise<Response> {
  // Call sites pass either the raw request body or a `{ body }` wrapper.
  const body =
    payload && typeof payload === 'object' && 'body' in payload
      ? (payload as { body: unknown }).body
      : payload;
  return liveFetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${gatewayKey}` },
    body: JSON.stringify(body),
  });
}

/**
 * Extracts the dashboard session cookie from a login response. A missing or malformed
 * `Set-Cookie` becomes an actionable error that names the status and the redacted
 * headers, rather than a `TypeError` on `null`.
 */
export function extractSessionCookie(response: Response, label = 'login'): string {
  const setCookie = response.headers.get('set-cookie');
  if (setCookie === null || setCookie.trim().length === 0) {
    const headers = [...response.headers.entries()]
      .map(([name, value]) => `${name}: ${/^(set-)?cookie$/i.test(name) ? '[redacted]' : value.slice(0, 120)}`)
      .join('; ');
    throw new Error(
      `${label} → ${response.status} ${response.statusText} without a Set-Cookie header; expected a dashboard session cookie (headers: ${headers || 'none'})`,
    );
  }
  const cookie = setCookie.split(';')[0]?.trim() ?? '';
  if (!cookie.includes('=')) {
    throw new Error(`${label} → ${response.status} returned a malformed Set-Cookie header: ${setCookie.slice(0, 120)}`);
  }
  return cookie;
}

/**
 * Hermetic child environment.
 *
 * `src/index.ts` loads `<cwd>/.env` unconditionally and a real environment variable wins
 * over that file, so an inherited `.env` (the file the README tells contributors to
 * create) could change the login password, make `request.ip` attacker-controlled through
 * `TRUST_PROXY`, or make `rotate-secret` answer `409 secret_from_env`. The server is
 * spawned from the throw-away data dir (no repository `.env` is found) with every
 * documented server env key sanitized before these pinned values and the harness's own
 * overrides are applied, so the live check is reproducible on any checkout (B-24).
 */
export const LIVE_PINNED_ENV: Readonly<Record<string, string>> = HARNESS_PINNED_ENV;

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-live-'));
  let server: ChildProcess | null = null;
  try {
    console.log(`\nOpenCode Router live check — ${UPSTREAM} via ${BASE}\n`);
    server = spawn(process.execPath, ['--import', harnessTsxImport(), harnessRepoPath('src/index.ts')], {
      // Isolated cwd: `loadDotEnv()` must not pick up the repository `.env` (B-24).
      cwd: dataDir,
      env: harnessChildEnv({
        PORT: String(PORT),
        HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        WEB_DIST_DIR: HARNESS_WEB_DIST_DIR,
        LOG_LEVEL: 'warn',
        // The default LIVE_UPSTREAM is loopback (http://127.0.0.1:20123/v1); the live
        // harness deliberately allows a local provider, independent of the repo `.env`.
        PROVIDER_ALLOW_PRIVATE_HOSTS: 'true',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout?.on('data', () => undefined);
    server.stderr?.on('data', () => undefined);
    await waitForHttpOk(`${BASE}/health`, { pollMs: 200, probe: liveFetch });

    const login = await admin('/login', { body: { password: '123456' }, auth: false });
    cookie = extractSessionCookie(login);

    const providerTest = await admin('/providers/test', { body: { baseUrl: UPSTREAM, apiKey: UPSTREAM_KEY } });
    const probe = (await providerTest.json()) as { ok: boolean; models: number; error: string | null; status: number };
    // SKIP only for a real rate limit (429); an unreachable/erroring provider is a FAIL.
    report(
      'provider reachable',
      probe.ok ? 'PASS' : probe.status === 429 ? 'SKIP' : 'FAIL',
      probe.ok ? `${probe.models} models` : `status=${probe.status} ${probe.error}`,
    );

    await adminJson('/providers', {
      body: { id: 'live', name: 'Live Provider', baseUrl: UPSTREAM, apiKey: UPSTREAM_KEY, priority: 1 },
    });

    if (probe.ok) {
      await check('sync models', async () => {
        const body = await adminJson<{ total: number }>('/models/sync', { body: { providerId: 'live' } });
        assert(body.total > 0, 'no models returned');
        return `${body.total} models`;
      });
    } else {
      await adminJson('/models', { body: { id: MODEL, name: MODEL } });
      // Same status-driven decision as the probe itself.
      report(
        'sync models',
        probe.status === 429 ? 'SKIP' : 'FAIL',
        `provider not reachable (status=${probe.status}); added a manual model row instead`,
      );
    }

    const key = await adminJson<{ plaintext: string }>('/keys', { body: { name: 'live' } });
    gatewayKey = key.plaintext;

    await check('chat completions (non-stream)', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: MODEL, messages: [{ role: 'user', content: 'Reply with the single word: router' }], max_tokens: 32 },
      });
      const text = await response.text();
      if (response.status === 429) throw new UpstreamQuotaError(`upstream status 429: ${text.slice(0, 200)}`);
      assert(response.ok, `status ${response.status}: ${text.slice(0, 200)}`);
      const body = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }>; usage?: { total_tokens?: number } };
      return `provider=${response.headers.get('x-opencode-router-provider')} tokens=${body.usage?.total_tokens} text="${(body.choices?.[0]?.message?.content ?? '').slice(0, 24)}"`;
    });

    await check('chat completions (stream)', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: { model: MODEL, stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'Count 1 to 3.' }] },
      });
      const text = await response.text();
      if (response.status === 429) throw new UpstreamQuotaError(`upstream status 429: ${text.slice(0, 200)}`);
      assert(response.ok, `status ${response.status}`);
      assert(text.includes('chat.completion.chunk'), 'no SSE chunks');
      return `${text.split('\n\n').length} frames`;
    });

    await check('responses API', async () => {
      const response = await gateway('/v1/responses', { body: { model: MODEL, input: 'Reply with the single word: responses' } });
      const text = await response.text();
      if (response.status === 429) throw new UpstreamQuotaError(`upstream status 429: ${text.slice(0, 200)}`);
      assert(response.ok, `status ${response.status}: ${text.slice(0, 200)}`);
      const body = JSON.parse(text) as { object?: string; output_text?: string };
      return `${body.object} "${(body.output_text ?? '').slice(0, 24)}"`;
    });

    await check('messages API', async () => {
      const response = await gateway('/v1/messages', {
        body: { model: MODEL, max_tokens: 32, messages: [{ role: 'user', content: 'Reply with the single word: messages' }] },
      });
      const text = await response.text();
      if (response.status === 429) throw new UpstreamQuotaError(`upstream status 429: ${text.slice(0, 200)}`);
      assert(response.ok, `status ${response.status}: ${text.slice(0, 200)}`);
      const body = JSON.parse(text) as { type?: string; content?: Array<{ text?: string }> };
      return `${body.type ?? 'unknown'} "${(body.content?.[0]?.text ?? '').slice(0, 24)}"`;
    });

    await check('tool calling (chat)', async () => {
      const response = await gateway('/v1/chat/completions', {
        body: {
          model: MODEL,
          max_tokens: 120,
          messages: [{ role: 'user', content: 'What is the weather in Hanoi? You must call the tool.' }],
          tools: [
            {
              type: 'function',
              function: {
                name: 'get_weather',
                description: 'Weather',
                parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
              },
            },
          ],
        },
      });
      const text = await response.text();
      if (response.status === 429) throw new UpstreamQuotaError(`upstream status 429: ${text.slice(0, 200)}`);
      assert(response.ok, `status ${response.status}: ${text.slice(0, 200)}`);
      const body = JSON.parse(text) as { choices?: Array<{ message?: { tool_calls?: Array<{ function: { name: string } }> } }> };
      const call = body.choices?.[0]?.message?.tool_calls?.[0];
      assert(call, `no tool call: ${text.slice(0, 200)}`);
      return `tool=${call.function.name}`;
    });

    await check('vision (data URI image)', async () => {
      const image =
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
      const response = await gateway('/v1/chat/completions', {
        body: {
          model: VISION_MODEL,
          max_tokens: 32,
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'One word describing this image.' },
                { type: 'image_url', image_url: { url: image } },
              ],
            },
          ],
        },
      });
      const text = await response.text();
      if (response.status === 429) throw new UpstreamQuotaError(`upstream status 429: ${text.slice(0, 200)}`);
      assert(response.ok, `status ${response.status}: ${text.slice(0, 200)}`);
      const body = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> };
      return `"${(body.choices?.[0]?.message?.content ?? '').slice(0, 24)}"`;
    });

    await check('GET /v1/models', async () => {
      const response = await liveFetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${gatewayKey}` } });
      assert(response.ok, `status ${response.status}`);
      const body = (await response.json()) as { data: unknown[] };
      return `${body.data.length} models`;
    });
  } finally {
    await stopChild(server);
    rmSync(dataDir, { recursive: true, force: true });
  }

  const failed = outcomes.filter((entry) => entry.outcome === 'FAIL');
  const skipped = outcomes.filter((entry) => entry.outcome === 'SKIP');
  const passed = outcomes.filter((entry) => entry.outcome === 'PASS');
  console.log(`\n${passed.length} passed, ${skipped.length} skipped, ${failed.length} failed`);
  if (failed.length > 0) {
    console.log('\nFailures:');
    for (const failure of failed) console.log(`  - ${failure.name}: ${failure.detail}`);
    process.exitCode = 1;
  } else if (skipped.length > 0) {
    console.log('Live provider quota unavailable — re-run `pnpm test:live` once it resets.');
  }
}

// Only run the harness when executed directly: `tests/repo/tooling.test.ts` imports
// `extractSessionCookie`, and an import-time `main()` used to spawn a server/probes from
// the unit suite.
const isDirectRun = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((error) => {
    console.error('live check crashed:', error);
    process.exitCode = 1;
  });
}
