import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { constants, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { access, stat } from 'node:fs/promises';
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
import { parsePort } from './lib/e2e-http.js';

/**
 * Visual verification harness: boots OpenCode Router with seeded demo data (mocked
 * upstreams), drives headless Chrome over CDP, captures every dashboard tab in dark
 * and light mode and reports console errors.
 *
 * Usage: pnpm exec tsx scripts/screenshots.ts [--out ./tmp/screenshots] [--port 20193]
 *        [--mockPort 20192] [--cdpPort 9333] [--strict]
 *
 * --strict turns an unrunnable check (no Chrome) into a failure instead of a silent
 * `SKIP` exit 0; local runs without a browser print SKIP and exit 0. Env: CHROME_PATH
 * overrides the binary. No CI job runs this harness (see README.md "Verification").
 */

const args = process.argv.slice(2);
function argRaw(name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}
function arg(name: string, fallback: string): string {
  return argRaw(name) ?? fallback;
}
const STRICT = args.includes('--strict');

const OUT_DIR = resolve(arg('out', './tmp/screenshots'));
// T17/I-05: validated CLI knobs, so `--port abc` fails with the flag name instead of
// booting a server on `PORT=NaN` and timing out in readiness.
const PORT = parsePort('--port', argRaw('port'), 20193);
const MOCK_PORT = parsePort('--mockPort', argRaw('mockPort'), 20192);
const CDP_PORT = parsePort('--cdpPort', argRaw('cdpPort'), 9333);
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BASE = `http://127.0.0.1:${PORT}`;
export const SHOTS: Array<{ path: string; name: string; theme: 'dark' | 'light' }> = [
  { path: '/dashboard/overview', name: 'overview', theme: 'dark' },
  { path: '/dashboard/keys', name: 'keys', theme: 'dark' },
  { path: '/dashboard/providers', name: 'providers', theme: 'dark' },
  { path: '/dashboard/models', name: 'models', theme: 'dark' },
  { path: '/dashboard/logs', name: 'logs', theme: 'dark' },
  { path: '/dashboard/settings', name: 'settings', theme: 'dark' },
  { path: '/dashboard/overview', name: 'overview-light', theme: 'light' },
  { path: '/dashboard/logs', name: 'logs-light', theme: 'light' },
];

/**
 * Content every shot must render. Exported so `tests/repo/tooling.test.ts` can prove that each
 * captured shot asserts something: `overview-light` used to be captured with no entry
 * here, so a broken light-mode render was reported as fine (T22).
 */
export const EXPECTED: Record<string, string[]> = {
  overview: ['Overview', 'Requests', 'Local Demo Provider'],
  keys: ['production-app', 'staging-app'],
  providers: ['Local Demo Provider', 'Backup Provider'],
  models: ['opencode/flint-40b-free', 'opencode/hy4-flash-free'],
  logs: ['chat', 'responses', 'messages'],
  settings: ['Settings', 'Rotation'],
  'overview-light': ['Overview', 'Requests'],
  'logs-light': ['chat', 'responses', 'messages'],
};

/* --------------------------------------------------------------------- helpers */

/**
 * True when `--version` output looks like a Chromium browser. The check is deliberately
 * loose about the product name (Chrome/Chromium/HeadlessChrome/Edge all work) but
 * strict about the version shape, so the Node binary or a random executable is rejected.
 */
export function isChromeVersionOutput(text: string): boolean {
  // `Google Chrome 141.0.7390.54`, `Chromium 141.0.7390.54`, `edg/141.0.0.0`.
  return /(chrome|chromium|edg)[a-z-]*[\/ ]v?[0-9]+/i.test(text);
}

/**
 * Runs `<binary> --version` and returns its output, or null when it cannot run or does
 * not identify as a browser. A non-zero exit or a timeout counts as "not Chrome".
 */
export function chromeVersion(binary: string, timeoutMs = 10_000): string | null {
  try {
    const result = spawnSync(binary, ['--version'], { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL' });
    if (result.error || result.status !== 0) return null;
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    return isChromeVersionOutput(output) ? output : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a Chrome binary is usable. A path must be a *regular executable file* that
 * answers `--version` as a browser: a directory, a non-executable file or a different
 * program (for example the Node binary) must not make the UI check report success.
 * Without `--strict` a missing browser is a silent `SKIP` exit 0; with it the run fails,
 * so a check that captured nothing cannot pass. `CHROME_PATH` is trusted as-is.
 */
export async function ensureChrome(chromePath: string, strict: boolean): Promise<'ok' | 'skip'> {
  if (process.env.CHROME_PATH) return 'ok';
  let problem = '';
  try {
    const info = await stat(chromePath);
    if (!info.isFile()) problem = 'is not a regular file';
    else {
      await access(chromePath, constants.X_OK);
      if (chromeVersion(chromePath) === null) problem = 'is not a Chromium browser (--version did not identify one)';
    }
  } catch (error) {
    problem = `is not usable (${error instanceof Error ? error.message : String(error)})`;
  }
  if (problem.length === 0) return 'ok';

  const message = `Chrome unusable at ${chromePath}: ${problem}`;
  if (strict) throw new Error(`${message}; --strict refuses to skip the UI check`);
  console.log(`SKIP  ${message}`);
  return 'skip';
}

/**
 * Hermetic child environment.
 *
 * `src/index.ts` loads `<cwd>/.env` unconditionally and a real environment variable wins
 * over that file, so an inherited `.env` could change the login password this harness
 * types (a hard-coded `123456`), make `request.ip` attacker-controlled through
 * `TRUST_PROXY`, or change the signing secret behind the seeded dashboard session. The
 * server child runs from the throw-away data dir (no repository `.env` is found) with the
 * documented server keys sanitized before these pinned values apply (B-24).
 */
export const SHOTS_PINNED_ENV: Readonly<Record<string, string>> = HARNESS_PINNED_ENV;

function startProcess(
  command: string,
  commandArgs: string[],
  env: Record<string, string>,
  options: { cwd?: string } = {},
): ChildProcess {
  const child = spawn(command, commandArgs, {
    cwd: options.cwd ?? process.cwd(),
    env: harnessChildEnv(env),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', () => undefined);
  child.stderr?.on('data', () => undefined);
  return child;
}

/* ------------------------------------------------------------------ admin seed */

let cookie = '';
async function admin(path: string, options: { method?: string; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  return fetch(`${BASE}/admin/api${path}`, {
    method: options.method ?? (options.body !== undefined ? 'POST' : 'GET'),
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function adminJson<T>(path: string, options: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await admin(path, options);
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} → ${response.status}: ${text.slice(0, 200)}`);
  return text ? (JSON.parse(text) as T) : ({} as T);
}

/* ------------------------------------------------------------------ CDP client */

class Cdp {
  private socket!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  readonly consoleErrors: string[] = [];

  static async attach(port: number): Promise<Cdp> {
    const deadline = Date.now() + 20_000;
    let wsUrl: string | null = null;
    while (Date.now() < deadline) {
      try {
        const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
          type: string;
          webSocketDebuggerUrl?: string;
        }>;
        const page = list.find((entry) => entry.type === 'page' && entry.webSocketDebuggerUrl);
        if (page?.webSocketDebuggerUrl) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        /* retry */
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!wsUrl) throw new Error('could not find a Chrome page target');
    const client = new Cdp();
    await client.connect(wsUrl);
    return client;
  }

  private async connect(url: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url);
      this.socket = socket;
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error('CDP socket error')));
      socket.addEventListener('message', (event: MessageEvent) => {
        const payload = JSON.parse(String(event.data)) as {
          id?: number;
          result?: unknown;
          error?: { message: string };
          method?: string;
          params?: Record<string, unknown>;
        };
        if (payload.id !== undefined) {
          const waiter = this.pending.get(payload.id);
          if (waiter) {
            this.pending.delete(payload.id);
            if (payload.error) waiter.reject(new Error(payload.error.message));
            else waiter.resolve(payload.result);
          }
          return;
        }
        if (payload.method === 'Runtime.exceptionThrown') {
          const details = payload.params?.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
          this.consoleErrors.push(details?.exception?.description ?? details?.text ?? 'unknown exception');
        }
        if (payload.method === 'Runtime.consoleAPICalled') {
          const params = payload.params as { type?: string; args?: Array<{ value?: unknown; description?: string }> };
          if (params.type === 'error') {
            this.consoleErrors.push(params.args?.map((a) => String(a.value ?? a.description ?? '')).join(' ') ?? 'console.error');
          }
        }
      });
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

/* ------------------------------------------------------------------------ main */

async function main(): Promise<void> {
  if ((await ensureChrome(CHROME, STRICT)) === 'skip') return;
  mkdirSync(OUT_DIR, { recursive: true });
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-shots-'));
  const profile = mkdtempSync(join(tmpdir(), 'okr-chrome-'));
  const children: ChildProcess[] = [];
  let chrome: ChildProcess | null = null;
  let cdp: Cdp | null = null;
  try {
    const mock = startProcess(
      process.execPath,
      ['--import', harnessTsxImport(), harnessRepoPath('scripts/mock-upstream.ts')],
      {
        MOCK_PORT: String(MOCK_PORT),
        MOCK_NAME: 'demo',
        MOCK_KEY: 'sk-dummy-123',
      },
      { cwd: dataDir },
    );
    const server = startProcess(
      process.execPath,
      ['--import', harnessTsxImport(), harnessRepoPath('src/index.ts')],
      {
        PORT: String(PORT),
        HOST: '127.0.0.1',
        DATA_DIR: dataDir,
        WEB_DIST_DIR: HARNESS_WEB_DIST_DIR,
        LOG_LEVEL: 'warn',
        NODE_ENV: 'production',
        // The harness seeds loopback providers; without this the SSRF guard rejects them.
        PROVIDER_ALLOW_PRIVATE_HOSTS: 'true',
      },
      // Isolated cwd: the server must not load the repository `.env` (B-24).
      { cwd: dataDir },
    );
    children.push(mock, server);
    await waitForHttpOk(`http://127.0.0.1:${MOCK_PORT}/__stats`);
    await waitForHttpOk(`${BASE}/health`);

    /* seed demo data */
    const login = await admin('/login', { body: { password: '123456' } });
    cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    await adminJson('/providers', {
      body: { id: 'primary', name: 'Local Demo Provider', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, apiKey: 'sk-dummy-123', priority: 10 },
    });
    await adminJson('/providers', {
      body: { id: 'secondary', name: 'Backup Provider', baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`, apiKey: 'sk-dummy-123', priority: 20 },
    });
    await adminJson('/models/sync', { body: { providerId: 'primary' } });
    const keys = await adminJson<{ plaintext: string }>('/keys', { body: { name: 'production-app' } });
    await adminJson('/keys', { body: { name: 'staging-app' } });
    const gatewayKey = keys.plaintext;

    const call = async (path: string, body: Record<string, unknown>): Promise<void> => {
      await fetch(`${BASE}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${gatewayKey}` },
        body: JSON.stringify(body),
      });
    };
    for (let index = 0; index < 12; index += 1) {
      await call('/v1/chat/completions', {
        model: 'opencode/flint-40b-free',
        messages: [{ role: 'user', content: `ping ${index}` }],
        reasoning_effort: index % 3 === 0 ? 'high' : undefined,
      });
      if (index % 3 === 0) {
        await call('/v1/responses', { model: 'opencode/flint-40b-free', input: `responses ${index}` });
      }
      if (index % 4 === 0) {
        await call('/v1/messages', {
          model: 'opencode/flint-40b-free',
          max_tokens: 32,
          messages: [{ role: 'user', content: `messages ${index}` }],
        });
      }
      if (index === 5) {
        await call('/v1/chat/completions', { model: 'missing/model', messages: [{ role: 'user', content: 'boom' }] });
      }
    }

    /* headless chrome */
    chrome = startProcess(
      CHROME,
      [
        '--headless=new',
        '--disable-gpu',
        '--hide-scrollbars',
        '--no-first-run',
        '--no-default-browser-check',
        `--user-data-dir=${profile}`,
        `--remote-debugging-port=${CDP_PORT}`,
        'about:blank',
      ],
      {},
    );
    chrome.on('error', () => undefined);
    cdp = await Cdp.attach(CDP_PORT);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1680,
      height: 1050,
      deviceScaleFactor: 2,
      mobile: false,
    });

    const navigate = async (path: string): Promise<void> => {
      await cdp!.send('Page.navigate', { url: `${BASE}${path}` });
      await new Promise((r) => setTimeout(r, 1400));
    };

    const setTheme = async (theme: 'dark' | 'light'): Promise<void> => {
      await cdp!.send('Runtime.evaluate', {
        expression: `localStorage.setItem('okr-theme','${theme}'); document.documentElement.classList.toggle('dark', '${theme}' === 'dark');`,
      });
    };

    // Capture the login page before authenticating (the SPA redirects once a session exists).
    await setTheme('dark');
    await navigate('/login');
    {
      const metrics = await cdp.send<{ cssContentSize: { width: number; height: number } }>('Page.getLayoutMetrics');
      const result = await cdp.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        clip: {
          x: 0,
          y: 0,
          width: Math.min(metrics.cssContentSize.width, 1680),
          height: Math.min(metrics.cssContentSize.height, 3200),
          scale: 1,
        },
      });
      writeFileSync(join(OUT_DIR, 'login.png'), Buffer.from(result.data, 'base64'));
      console.log(`SHOT  login → ${join(OUT_DIR, 'login.png')}`);
    }
    await cdp.send('Runtime.evaluate', {
      expression: `fetch('/admin/api/login',{method:'POST',headers:{'content-type':'application/json'},credentials:'include',body:JSON.stringify({password:'123456'})})`,
      awaitPromise: true,
    });
    await navigate('/dashboard/overview');

    const uiFindings: Array<{ page: string; theme: string; missing: string[] }> = [];

    for (const shot of SHOTS) {
      await setTheme(shot.theme);
      await navigate(shot.path);
      const text = await cdp.send<{ result: { value: string } }>('Runtime.evaluate', {
        expression: 'document.body.innerText',
        returnByValue: true,
      });
      const expected = EXPECTED[shot.name] ?? [];
      const haystack = text.result.value.toLowerCase();
      const missing = expected.filter((needle) => !haystack.includes(needle.toLowerCase()));
      if (missing.length > 0) uiFindings.push({ page: shot.path, theme: shot.theme, missing });
      const themeClass = await cdp.send<{ result: { value: boolean } }>('Runtime.evaluate', {
        expression: "document.documentElement.classList.contains('dark')",
        returnByValue: true,
      });
      if (shot.theme === 'light' && themeClass.result.value) {
        uiFindings.push({ page: shot.path, theme: 'light', missing: ['light theme not applied'] });
      }
      const metrics = await cdp.send<{ cssContentSize: { width: number; height: number } }>('Page.getLayoutMetrics');
      const result = await cdp.send<{ data: string }>('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
        clip: {
          x: 0,
          y: 0,
          width: Math.min(metrics.cssContentSize.width, 1680),
          height: Math.min(metrics.cssContentSize.height, 3200),
          scale: 1,
        },
      });
      const file = join(OUT_DIR, `${shot.name}.png`);
      writeFileSync(file, Buffer.from(result.data, 'base64'));
      console.log(`SHOT  ${shot.name} → ${file}`);
    }

    writeFileSync(join(OUT_DIR, 'ui-report.json'), JSON.stringify({ findings: uiFindings }, null, 2));
    if (uiFindings.length > 0) {
      console.log(`\nUI content findings (${uiFindings.length}):`);
      for (const finding of uiFindings) {
        console.log(`  - ${finding.page} [${finding.theme}] missing: ${finding.missing.join(', ')}`);
      }
      process.exitCode = 1;
    } else {
      console.log('\nAll pages rendered their expected content.');
    }
    if (cdp.consoleErrors.length > 0) {
      console.log(`\nConsole errors (${cdp.consoleErrors.length}):`);
      for (const error of cdp.consoleErrors.slice(0, 10)) console.log(`  - ${error.slice(0, 300)}`);
      process.exitCode = 1;
    } else {
      console.log('\nNo console errors or uncaught exceptions.');
    }
  } finally {
    cdp?.close();
    await stopChild(chrome);
    for (const child of children.reverse()) await stopChild(child);
    rmSync(profile, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** True only when this file is the process entry point (keeps the module importable). */
const isDirectRun =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((error) => {
    console.error('screenshot run failed:', error);
    process.exitCode = 1;
  });
}
