/**
 * Boot smoke test for the *compiled* server (`pnpm smoke`).
 *
 * `pnpm test:e2e` exercises `src/index.ts` through `tsx`, so a runtime-only break in the
 * build output (a bad import extension, a missing asset path, an `import.meta` usage that
 * only fails under Node's plain ESM loader) passes the whole local gate while CI's build
 * job fails. This script boots `node dist/src/index.js` exactly like `pnpm start` does and
 * asserts the three things a deployment depends on:
 *
 *   1. `GET /health` → `200` with `"status":"ok"`;
 *   2. `GET /dashboard` → `302` to `/login` (the server-side gate, no session);
 *   3. a clean `SIGTERM` shutdown.
 *
 * It is a verify stage, so it must stay usable before a build: when
 * `dist/src/index.js` does not exist the run prints an explicit SKIP and exits 0 (a
 * missing build is not a failure). When the file *does* exist the smoke test is strict —
 * a broken build can never pass silently.
 *
 * Usage: pnpm smoke
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { harnessChildEnv } from './lib/harness.js';

const ROOT = resolve(process.cwd());
/** Where `pnpm build` writes the compiled entry point. */
const DEFAULT_ENTRY = join('dist', 'src', 'index.js');
/** Readiness budget: a cold SQLite open on a slow runner stays well below this. */
const DEFAULT_READY_TIMEOUT_MS = 30_000;
/** `SIGTERM` handling grace period before the child is considered wedged. */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

export interface SmokeResult {
  status: 'skipped' | 'passed' | 'failed';
  detail: string;
}

export interface SmokeOptions {
  /** Repository root that holds `dist/` and `web/dist/` (defaults to `process.cwd()`). */
  root?: string;
  readyTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  /** Sink for progress lines; defaults to `console.log`. */
  onLog?: (line: string) => void;
}

/** A free loopback port, so the smoke test never collides with a dev server. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once('error', rejectPort);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

/** Resolves `/login` (or the absolute form of it) to the path a location header names. */
function locationPath(location: string | null, port: number): string | null {
  if (location === null) return null;
  try {
    return new URL(location, `http://127.0.0.1:${port}`).pathname;
  } catch {
    return null;
  }
}

/**
 * Boots the built server and verifies health, the dashboard gate and a clean shutdown.
 * Returns `skipped` (never `failed`) when there is no build to test.
 */
export async function runSmokeDist(options: SmokeOptions = {}): Promise<SmokeResult> {
  const root = resolve(options.root ?? ROOT);
  const entry = join(root, DEFAULT_ENTRY);
  const log = options.onLog ?? ((line: string): void => console.log(line));
  if (!existsSync(entry)) {
    return {
      status: 'skipped',
      detail: `${DEFAULT_ENTRY} not found under ${root}; run \`pnpm build\` to smoke-test the compiled server`,
    };
  }

  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const dataDir = mkdtempSync(join(tmpdir(), 'okr-smoke-'));
  const port = await freeLoopbackPort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [entry], {
    // B-24: boot from the throw-away data dir so `<cwd>/.env` is never the repository's,
    // and strip inherited server env keys before applying the smoke test's own values.
    cwd: dataDir,
    env: harnessChildEnv({
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      WEB_DIST_DIR: join(root, 'web', 'dist'),
      LOG_LEVEL: 'warn',
      NODE_ENV: 'production',
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output: string[] = [];
  child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));

  const failure = (message: string): SmokeResult => {
    const tail = output.join('').trim();
    return { status: 'failed', detail: tail.length > 0 ? `${message}\n--- server output ---\n${tail}` : message };
  };

  try {
    log(`smoke: booting ${DEFAULT_ENTRY} on ${base} (DATA_DIR=${dataDir})`);

    let health: Response | null = null;
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) {
        return failure(`server exited (code=${child.exitCode}, signal=${child.signalCode}) before ${base}/health became ready`);
      }
      try {
        const probe = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2_000) });
        if (probe.ok) {
          health = probe;
          break;
        }
      } catch {
        /* not up yet */
      }
      await sleep(200);
    }
    if (health === null) return failure(`${base}/health did not become ready within ${readyTimeoutMs}ms`);

    const healthText = await health.text();
    let healthStatus: unknown;
    try {
      healthStatus = (JSON.parse(healthText) as { status?: unknown }).status;
    } catch {
      return failure(`/health did not return JSON: ${healthText.slice(0, 200)}`);
    }
    if (healthStatus !== 'ok') return failure(`/health status is ${JSON.stringify(healthStatus)}, expected "ok"`);
    if (!healthText.includes('"status":"ok"')) return failure(`/health body is not the documented shape: ${healthText.slice(0, 200)}`);
    log(`smoke: /health 200 {"status":"ok"}`);

    const dashboard = await fetch(`${base}/dashboard`, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    if (dashboard.status !== 302) return failure(`/dashboard → ${dashboard.status}, expected 302`);
    const target = locationPath(dashboard.headers.get('location'), port);
    if (target !== '/login') return failure(`/dashboard redirects to ${target ?? 'nothing (missing location header)'}, expected /login`);
    log('smoke: /dashboard 302 → /login');

    child.kill('SIGTERM');
    const shutdownDeadline = Date.now() + shutdownTimeoutMs;
    while (child.exitCode === null && child.signalCode === null && Date.now() < shutdownDeadline) await sleep(100);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      return failure(`server did not exit within ${shutdownTimeoutMs}ms of SIGTERM`);
    }
    // Windows cannot deliver POSIX SIGTERM to a Node handler: `child.kill('SIGTERM')`
    // terminates the process with signalCode SIGTERM. Treat that exact forced-stop as
    // the platform's normal shutdown; every other non-zero exit/crash still fails.
    const windowsForcedTermination =
      process.platform === 'win32' && child.exitCode === null && child.signalCode === 'SIGTERM';
    if (!windowsForcedTermination && (child.exitCode !== 0 || child.signalCode !== null)) {
      return failure(
        `server did not shut down cleanly after SIGTERM (code=${child.exitCode ?? 'none'}, signal=${child.signalCode ?? 'none'})`,
      );
    }
    log(windowsForcedTermination ? 'smoke: Windows terminated the process after SIGTERM' : 'smoke: clean SIGTERM shutdown');

    return { status: 'passed', detail: 'health 200, /dashboard 302 → /login, clean SIGTERM' };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const result = await runSmokeDist();
  if (result.status === 'skipped') {
    // Explicit SKIP: a verify run without a build must not be read as "the dist works".
    console.log(`smoke-dist: SKIP — ${result.detail}`);
    return;
  }
  if (result.status === 'failed') {
    console.error(`smoke-dist: FAILED — ${result.detail}`);
    process.exitCode = 1;
    return;
  }
  console.log(`smoke-dist: passed — ${result.detail}`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('smoke-dist crashed:', error);
    process.exitCode = 1;
  });
}
