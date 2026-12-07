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
