import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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

function startServer(dataDir: string): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, LOG_LEVEL: 'warn', NODE_ENV: 'test' },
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
}

async function gateway(path: string, options: GatewayOptions): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.key !== null) headers.authorization = `Bearer ${options.key ?? gatewayKey}`;
  return fetch(`${BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(options.body) });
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

    await check('GET /v1/models returns OpenAI list with metadata', async () => {
      const response = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${gatewayKey}` } });
      const body = (await response.json()) as { object: string; data: Array<Record<string, unknown>> };
      assert(response.ok, `status ${response.status}`);
      assert(body.object === 'list', 'object must be list');
      assert(body.data.length === 3, `expected 3 models, got ${body.data.length}`);
      assert(typeof body.data[0]!.reasoning === 'object', 'expected reasoning metadata');
      return `${body.data.length} models`;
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
        logs: Array<{ totalTokens: number; ok: boolean; surface: string; attempts: number; providerName: string | null }>;
      }>('/logs?limit=200');
      assert(body.total > 20, `expected >20 logs, got ${body.total}`);
      assert(body.logs.some((log) => log.totalTokens > 0), 'expected token usage on logs');
      assert(body.logs.some((log) => log.attempts >= 2), 'expected multi-attempt log rows');
      const surfaces = new Set(body.logs.map((log) => log.surface));
      assert(surfaces.has('chat') && surfaces.has('responses') && surfaces.has('messages'), 'missing surfaces');
      assert(
        body.logs.filter((log) => log.ok).every((log) => log.providerName !== null),
        'expected provider attribution on successful rows',
      );
      return `total=${body.total}`;
    });

    await check('stats overview aggregates traffic', async () => {
      const body = await adminJson<{ totals: { requests: number; tokensTotal: number; successRate: number }; series: unknown[] }>(
        '/stats?window=24h',
      );
      assert(body.totals.requests > 20, `expected requests > 20, got ${body.totals.requests}`);
      assert(body.totals.tokensTotal > 0, 'expected token totals');
      assert(body.totals.successRate > 0.5, `success rate too low: ${body.totals.successRate}`);
      return `requests=${body.totals.requests} tokens=${body.totals.tokensTotal} success=${body.totals.successRate.toFixed(2)}`;
    });

    await check('request detail exposes attempt timeline', async () => {
      const logs = await adminJson<{ logs: Array<{ id: string }> }>('/logs?limit=1');
      const id = logs.logs[0]?.id;
      assert(id, 'no log rows');
      const detail = await adminJson<{ attempts: Array<{ providerId: string; ok: boolean }> }>(`/logs/${id}`);
      assert(detail.attempts.length > 0, 'no attempts recorded');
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