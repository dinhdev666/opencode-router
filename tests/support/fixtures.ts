/**
 * Row factories shared by the admin/db unit tests. Every default mirrors the inline copy
 * it replaced byte for byte, so the produced rows — and therefore every assertion that
 * reads them back — stay identical.
 */
import type { AttemptRow, RequestLogRow } from '../../src/types.js';

/**
 * Compact log row used by the admin regression suites: no key attribution, 200/ok.
 * `patch` only exists so a caller can override single fields without re-declaring them.
 */
export function logRow(id: string, patch: Partial<RequestLogRow> = {}): RequestLogRow {
  return {
    id,
    ts: Date.now(),
    keyId: null,
    keyName: null,
    providerId: 'p1',
    providerName: 'primary',
    model: 'm1',
    surface: 'chat',
    stream: false,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: 5,
    ttfbMs: 2,
    inputTokens: 1,
    outputTokens: 1,
    totalTokens: 2,
    reasoningTokens: 0,
    cachedTokens: 0,
    attempts: 1,
    clientIp: '127.0.0.1',
    userAgent: 'vitest',
    ...patch,
  };
}

/** Attributed log row used by the repo suites and `admin-hardening` B-18. */
export function makeLog(overrides: Partial<RequestLogRow> & { id: string }): RequestLogRow {
  return {
    ts: Date.now(),
    keyId: 'k1',
    keyName: 'e2e',
    providerId: 'p1',
    providerName: 'Primary',
    model: 'a/model',
    surface: 'chat',
    stream: false,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: 10,
    ttfbMs: 5,
    inputTokens: 1,
    outputTokens: 2,
    totalTokens: 3,
    reasoningTokens: 0,
    cachedTokens: 0,
    attempts: 1,
    clientIp: '127.0.0.1',
    userAgent: 'test',
    ...overrides,
  };
}

/** Attempt row paired with `makeLog` in the repo suites. */
export function makeAttempt(overrides: Partial<AttemptRow> & { id: string; requestId: string }): AttemptRow {
  return {
    ts: Date.now(),
    providerId: 'p1',
    providerName: 'Primary',
    attempt: 1,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: 5,
    ...overrides,
  };
}
