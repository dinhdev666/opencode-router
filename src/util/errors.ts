import type { Surface } from '../types.js';

export type ErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'overloaded_error'
  | 'api_error'
  | 'timeout_error'
  | 'connection_error'
  | 'upstream_error';

/** Runtime membership set for the `ErrorType` union (A-05: never trust a provider's `type`). */
const ERROR_TYPES: ReadonlySet<string> = new Set<ErrorType>([
  'invalid_request_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'rate_limit_error',
  'overloaded_error',
  'api_error',
  'timeout_error',
  'connection_error',
  'upstream_error',
]);

const STATUS_BY_TYPE: Record<ErrorType, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  permission_error: 403,
  not_found_error: 404,
  rate_limit_error: 429,
  overloaded_error: 529,
  api_error: 500,
  timeout_error: 504,
  connection_error: 502,
  upstream_error: 502,
};

export class ApiError extends Error {
  readonly status: number;
  readonly type: ErrorType;
  readonly code: string | null;
  readonly param: string | null;

  constructor(type: ErrorType, message: string, options: { code?: string; param?: string; status?: number } = {}) {
    super(message);
    this.type = type;
    this.code = options.code ?? null;
    this.param = options.param ?? null;
    this.status = options.status ?? STATUS_BY_TYPE[type];
  }

  toJSON(surface: Surface): Record<string, unknown> {
    if (surface === 'messages') {
      return {
        type: 'error',
        error: { type: this.type, message: this.message },
        ...(this.code ? { code: this.code } : {}),
        ...(this.param ? { param: this.param } : {}),
      };
    }
    return {
      error: {
        message: this.message,
        type: this.type === 'not_found_error' ? 'invalid_request_error' : this.type,
        param: this.param,
        code: this.code,
      },
    };
  }
}

function errorTypeForStatus(status: number): ErrorType {
  if (status === 400 || status === 422) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 408) return 'timeout_error';
  if (status === 429) return 'rate_limit_error';
  if (status === 529) return 'overloaded_error';
  if (status >= 500) return 'upstream_error';
  return 'api_error';
}

/** True when a provider-supplied `type` is one of the documented envelope types (A-05). */
export function isErrorType(value: unknown): value is ErrorType {
  return typeof value === 'string' && ERROR_TYPES.has(value);
}

/**
 * A-14: every `5xx` is retryable per SPEC §2.1 step 8 (`501`/`505`/`507`/... included);
 * `408`/`409`/`425`/`429` are retryable without being server errors.
 */
export function isRetryableStatus(status: number): boolean {
  if (status === 408 || status === 409 || status === 425 || status === 429) return true;
  return status >= 500 && status <= 599;
}

/** Longest upstream error message persisted to `request_logs`/`providers.last_error`. */
export const MAX_ERROR_MESSAGE_LENGTH = 500;
/** Longest provider-supplied error code accepted from an untrusted upstream. */
export const MAX_ERROR_CODE_LENGTH = 128;

const REDACTED = '[redacted]';
// Credential shapes an upstream may echo back: auth header echoes, `Bearer …` and
// `sk-…` style tokens. The configured provider key is removed literally too.
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const SK_TOKEN = /\bsk-[A-Za-z0-9._-]{4,}/g;
const NAMED_SECRET = /\b(authorization|x-api-key|api[_-]?key)("?\s*[:=]\s*"?)[^"'\s,;}]+/gi;

/**
 * A-05: replaces every known credential (the configured provider key plus
 * `Bearer …`/`sk-…`/`x-api-key`-shaped tokens) before an upstream message is
 * persisted, logged or returned to a client.
 */
export function scrubSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    out = out.split(secret).join(REDACTED);
  }
  out = out.replace(BEARER_TOKEN, `Bearer ${REDACTED}`);
  out = out.replace(SK_TOKEN, REDACTED);
  out = out.replace(NAMED_SECRET, (_match, name: string, separator: string) => `${name}${separator}${REDACTED}`);
  return out;
}

/**
 * A-05: control characters are removed, credentials scrubbed, and the result is
 * clamped to `MAX_ERROR_MESSAGE_LENGTH`. Scrubbing runs before the clamp so a key
 * cannot survive by straddling the cut.
 */
export function sanitizeErrorMessage(text: string, secrets: readonly string[] = []): string {
  const printable = text.replace(/[\u0000-\u001F\u007F]/g, '');
  const scrubbed = scrubSecrets(printable, secrets);
  return scrubbed.length > MAX_ERROR_MESSAGE_LENGTH ? scrubbed.slice(0, MAX_ERROR_MESSAGE_LENGTH) : scrubbed;
}

/**
 * B-01: upstream `error.code` is untrusted and leaves the server in responses,
 * request_logs and request_attempts. Strip control characters, scrub credentials and
 * bound the value just like error messages.
 */
export function sanitizeErrorCode(code: string | null | undefined, secrets: readonly string[] = []): string | null {
  if (typeof code !== 'string') return null;
  const printable = code.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (printable.length === 0) return null;
  const scrubbed = scrubSecrets(printable, secrets);
  return scrubbed.length > MAX_ERROR_CODE_LENGTH ? scrubbed.slice(0, MAX_ERROR_CODE_LENGTH) : scrubbed;
}

/**
 * A5: builds the `unknown_endpoint` message from the parsed pathname only (never the raw
 * `request.url`, whose query string is unbounded attacker input) and clamps it.
 */
export function unknownEndpointMessage(method: string, url: string): string {
  const queryIndex = url.indexOf('?');
  const path = queryIndex === -1 ? url : url.slice(0, queryIndex);
  return sanitizeErrorMessage(`Unknown endpoint: ${method} ${path}`);
}

/**
 * Maps an upstream error body onto an `ApiError`. `secrets` are scrubbed from the
 * resulting message so a provider echoing the request cannot leak its own key into
 * `request_logs`, `providers.last_error` or a client-visible body (A-05).
 */
export function upstreamErrorFrom(
  status: number,
  body: string,
  provider: string,
  secrets: readonly string[] = [],
): ApiError {
  let message = `Upstream provider "${provider}" returned HTTP ${status}`;
  let type: ErrorType = errorTypeForStatus(status);
  let code: string | null = null;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const nested = (parsed.error ?? parsed) as Record<string, unknown>;
    if (typeof nested.message === 'string') message = nested.message;
    if (typeof parsed.type === 'string' && parsed.type === 'error') {
      const inner = parsed.error as Record<string, unknown> | undefined;
      // An unknown type must never reach `ApiError.toJSON` as an undeclared value.
      if (inner && isErrorType(inner.type)) type = inner.type;
      else if (inner && typeof inner.type === 'string') type = 'api_error';
      if (inner && typeof inner.message === 'string') message = inner.message;
    }
    if (typeof nested.code === 'string' || typeof nested.code === 'number') {
      code = sanitizeErrorCode(String(nested.code), secrets);
    }
  } catch {
    if (body.trim().length > 0) message = body.trim();
  }
  return new ApiError(type, sanitizeErrorMessage(message, secrets), { status, code: code ?? undefined });
}
