import type { ChildProcess } from 'node:child_process';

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
  if (!child || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const deadline = Date.now() + graceMs;
  while (child.exitCode === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  if (child.exitCode === null) child.kill('SIGKILL');
}