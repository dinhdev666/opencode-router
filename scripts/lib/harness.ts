import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Shared lifecycle helpers for the local harnesses. These run child servers and upstreams
 * on fixed ports, so "wait until ready" and "stop without leaking a process" must behave
 * identically in the e2e, live and screenshot runs.
 */

/**
 * Hermetic child environment for harness-spawned servers.
 *
 * `src/index.ts` loads `<cwd>/.env` unconditionally and a real environment variable wins
 * over that file, so an inherited `.env` could change the login password, make
 * `request.ip` attacker-controlled through `TRUST_PROXY`, or make `rotate-secret` answer
 * `409 secret_from_env`. Pinning the documented values keeps every harness reproducible.
 *
 * Individual spawns may still override entries they need (for example `withAltServer`
 * flips `TRUST_PROXY`).
 */
export const HARNESS_PINNED_ENV: Readonly<Record<string, string>> = {
  DASHBOARD_PASSWORD: '123456',
  TRUST_PROXY: 'false',
  ROUTER_SECRET: '',
};

/**
 * B-24: every env key `src/config.ts` (and `src/server.ts`) reads, i.e. the documented
 * server variables from `.env.example`. A harness child gets these stripped from its
 * inherited environment and then only the values the harness deliberately sets, so a
 * developer's exported `PUBLIC_URL`, `SESSION_TTL_MS`, `BODY_LIMIT`, `WEB_DIST_DIR`,
 * CORS/metrics token or an old shell export cannot alter a run. `NODE_ENV` is included
 * because `src/server.ts` reads it even though `src/config.ts` does not.
 *
 * This list is deliberately literal (not discovered by scanning `src/**` at runtime): an
 * accidental omission in the scanner would silently reintroduce the leak, while an
 * obsolete entry here only over-sanitizes. `check-env-example` keeps `.env.example` and
 * `src/config.ts` in sync, so adding a server env var without updating this list is caught
 * by the repository checks plus the tests that pin the list.
 */
export const DOCUMENTED_SERVER_ENV_KEYS: readonly string[] = [
  'BODY_LIMIT',
  'DASHBOARD_PASSWORD',
  'DATA_DIR',
  'GATEWAY_CORS_ORIGINS',
  'HOST',
  'LOG_LEVEL',
  'METRICS_TOKEN',
  'NODE_ENV',
  'PORT',
  'PROVIDER_ALLOW_PRIVATE_HOSTS',
  'PUBLIC_URL',
  'ROUTER_SECRET',
  'SESSION_TTL_MS',
  'TRUST_PROXY',
  'WEB_DIST_DIR',
];

/** Repository root, independent of the child's `cwd`. */
export const HARNESS_REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * Absolute dashboard build path for harness-spawned servers. Their `cwd` is a throw-away
 * directory (so `src/index.ts` cannot load the repository `.env`), which means the
 * `process.cwd()/web/dist` default would point at nothing.
 */
export const HARNESS_WEB_DIST_DIR = join(HARNESS_REPO_ROOT, 'web', 'dist');

/** Absolute path to a repository file, usable from an isolated `cwd`. */
export function harnessRepoPath(rel: string): string {
  return join(HARNESS_REPO_ROOT, rel);
}

/**
 * The `--import` specifier that enables `tsx` for a child whose `cwd` is not the repo.
 * `--import tsx` resolves the package from the child's `cwd`; an absolute module URL is
 * independent of it.
 */
export function harnessTsxImport(): string {
  // `import.meta.resolve` is missing under vitest's SSR transform, so resolve the loader
  // through Node's CJS resolver (the package's export map points at the same loader).
  const require = createRequire(import.meta.url);
  return pathToFileURL(require.resolve('tsx')).href;
}

/** B-24: a copy of `base` with every documented server env key removed. */
export function sanitizeHarnessEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of DOCUMENTED_SERVER_ENV_KEYS) delete env[key];
  return env;
}

/**
 * B-24: the complete environment for a harness-spawned server.
 *
 * The sanitized base removes every inherited/dotenv-adjacent server key, the pinned values
 * restore the deterministic password/trust-proxy/secret the harnesses rely on, and
 * `overrides` are what the harness deliberately sets (port, data dir, log level, the
 * CORS/metrics values a specific check needs). A value in `overrides` always wins.
 *
 * The caller must also spawn the child from an isolated `cwd` (the throw-away data dir):
 * `src/index.ts` loads `<cwd>/.env` unconditionally, and an inherited env cannot override
 * keys the file sets unless the harness explicitly pins them. Running from a non-repo
 * directory is what actually prevents the repository `.env` from altering the test.
 */
export function harnessChildEnv(
  overrides: Record<string, string> = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...sanitizeHarnessEnv(base), ...HARNESS_PINNED_ENV, ...overrides };
}

export interface WaitForHttpOptions {
  timeoutMs?: number;
  pollMs?: number;
  /** Fetch used for the readiness probe; the live harness passes `liveFetch`. */
  probe?: (url: string) => Promise<{ ok: boolean }>;
}

/** Polls a URL until it answers `ok`, or throws the same `<url> not ready` error everywhere. */
export async function waitForHttpOk(url: string, options: WaitForHttpOptions = {}): Promise<void> {
  const { timeoutMs = 30_000, pollMs = 150, probe = fetch } = options;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await probe(url)).ok) return;
    } catch {
      /* retry */
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new Error(`${url} not ready`);
}

/** Sends SIGTERM, waits for a bounded grace period, then escalates to SIGKILL. */
export async function stopChild(child: ChildProcess | null, graceMs = 4000, pollMs = 80): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const deadline = Date.now() + graceMs;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    const killDeadline = Date.now() + 1000;
    while (child.exitCode === null && child.signalCode === null && Date.now() < killDeadline) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}
