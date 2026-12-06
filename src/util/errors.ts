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
    const event = { type: 'error', message: this.message } as Record<string, unknown>;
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
        ...(event ? {} : {}),
      },
    };
  }
}

export function errorTypeForStatus(status: number): ErrorType {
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

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504 || status === 529;
}

export function upstreamErrorFrom(status: number, body: string, provider: string): ApiError {
  let message = `Upstream provider "${provider}" returned HTTP ${status}`;
  let type: ErrorType = errorTypeForStatus(status);
  let code: string | null = null;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const nested = (parsed.error ?? parsed) as Record<string, unknown>;
    if (typeof nested.message === 'string') message = nested.message;
    if (typeof parsed.type === 'string' && parsed.type === 'error') {
      const inner = parsed.error as Record<string, unknown> | undefined;
      if (inner && typeof inner.type === 'string') type = inner.type as ErrorType;
      if (inner && typeof inner.message === 'string') message = inner.message;
    }
    if (typeof nested.code === 'string' || typeof nested.code === 'number') code = String(nested.code);
  } catch {
    if (body.trim().length > 0) message = body.trim().slice(0, 500);
  }
  return new ApiError(type, message, { status, code: code ?? undefined });
}

export function anthropicErrorType(type: ErrorType): string {
  switch (type) {
    case 'invalid_request_error':
      return 'invalid_request_error';
    case 'authentication_error':
      return 'authentication_error';
    case 'permission_error':
      return 'permission_error';
    case 'not_found_error':
      return 'not_found_error';
    case 'rate_limit_error':
      return 'rate_limit_error';
    case 'overloaded_error':
      return 'overloaded_error';
    case 'timeout_error':
      return 'api_error';
    case 'connection_error':
    case 'upstream_error':
      return 'api_error';
    default:
      return 'api_error';
  }
}

export const ERROR_STATUS: Record<ErrorType, number> = STATUS_BY_TYPE;