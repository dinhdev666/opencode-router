/**
 * Per-request deadline for the e2e harness (`scripts/e2e.ts`).
 *
 * Every HTTP call the suite makes goes through `e2eFetch`, which applies
 * `AbortSignal.timeout(E2E_REQUEST_TIMEOUT_MS)` (default 30 000 ms) and fails the check
 * with the phase and URL. Without it a wedged server stalls the suite until CI's
 * 30-minute timeout with no diagnostic. Long-lived SSE streams opt out with
 * `{ timeoutMs: null }`, because their response body is read for the whole run.
 *
 * Exported (instead of inlined in `scripts/e2e.ts`) so the timeout path is unit-testable
 * without starting the e2e servers.
 */

/** Deadline applied to e2e HTTP calls when `E2E_REQUEST_TIMEOUT_MS` is unset. */
export const DEFAULT_E2E_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Active deadline in milliseconds. A non-numeric or non-positive override falls back to
 * the default instead of producing a `NaN`-sized `AbortSignal.timeout()` (which throws).
 */
export const E2E_REQUEST_TIMEOUT_MS = ((): number => {
  const override = Number(process.env.E2E_REQUEST_TIMEOUT_MS);
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_E2E_REQUEST_TIMEOUT_MS;
})();

/**
 * Parses a TCP port from a raw override. `Number('abc')` is `NaN`, which used to boot
 * the server/mock with `PORT=NaN` and fail with a confusing readiness timeout instead of
 * naming the bad override (T17). Shared by the env knobs (`portFromEnv`) and CLI args
 * (`--port`, `--mockPort`, `--cdpPort` in `scripts/screenshots.ts`) so every harness
 * rejects a bad port the same way, naming the knob.
 */
export function parsePort(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const text = raw.trim();
  // Digits only: `Number('1e3')`/`Number('0x10')` are integers too, and accepting them
  // would let a typo silently pick an unexpected port instead of naming the bad knob.
  const parsed = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new Error(`${name} must be a port number, got "${raw}"`);
  }
  return parsed;
}

/** Parses a validated TCP port from the environment; see `parsePort`. */
export function portFromEnv(name: string, fallback: number): number {
  return parsePort(name, process.env[name], fallback);
}

/**
 * `portFromEnv` for a knob that is optional: `null` when it is unset, so the caller can
 * pick an ephemeral free port instead.
 */
export function optionalPortFromEnv(name: string): number | null {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return null;
  return portFromEnv(name, 0);
}

let currentPhase = 'setup';

/** Names the check currently running, so a timeout says which phase stalled. */
export function setE2ePhase(phase: string): void {
  currentPhase = phase;
}

export interface E2eFetchOptions {
  /** Label used in the failure message; defaults to the currently running check. */
  phase?: string;
  /** Deadline in milliseconds; `null` disables it (long-lived SSE streams). */
  timeoutMs?: number | null;
}

/**
 * `fetch` with a per-request deadline. A caller-owned abort (SSE teardown) is rethrown
 * unchanged; an expired deadline becomes an error naming the phase, method and URL.
 */
export async function e2eFetch(url: string, init: RequestInit = {}, options: E2eFetchOptions = {}): Promise<Response> {
  const timeoutMs = options.timeoutMs === undefined ? E2E_REQUEST_TIMEOUT_MS : options.timeoutMs;
  const deadline = timeoutMs === null || timeoutMs <= 0 ? null : AbortSignal.timeout(timeoutMs);
  const callerSignal = init.signal ?? null;
  const signal = deadline === null ? callerSignal : callerSignal === null ? deadline : AbortSignal.any([callerSignal, deadline]);
  try {
    return await fetch(url, signal === null ? init : { ...init, signal });
  } catch (error) {
    if (callerSignal?.aborted) throw error;
    const phase = options.phase ?? currentPhase;
    const reason = deadline?.aborted ? `no response within ${timeoutMs}ms` : 'request failed';
    const cause = error instanceof Error ? error.message : String(error);
    throw new Error(`${phase}: ${init.method ?? 'GET'} ${url} — ${reason} (${cause})`);
  }
}
