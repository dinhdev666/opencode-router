import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decActiveRequests, incActiveRequests, type AppContext } from '../core/context.js';
import type { ApiKeyRow } from '../types.js';
import { uuid } from '../util/crypto.js';
import { ApiError } from '../util/errors.js';
import { authenticate } from './auth.js';
import { createCorsPreflightHook, installCorsResponseHook } from './cors.js';
import { sendApiError, surfaceForUrl } from './errors.js';
import { currentAuthFailureThrottle } from './ip-throttle.js';
import { currentKeyRateLimiter } from './key-limits.js';
import { emitRequestStart, logRejectedRequest } from './logging.js';

/** Per-request state produced by the pre-body authentication hook. */
export interface GatewayRequestState {
  requestId: string;
  startedAt: number;
  /** Authenticated key; only set once the hook has accepted the request. */
  key: ApiKeyRow | null;
  /** True once the single request_logs row for this request has been written. */
  logged: boolean;
  /**
   * Raw client bytes captured by the gateway JSON parser (FIX-09/GW-08). Kept as a
   * Buffer: decoding to a string would rewrite invalid UTF-8 into U+FFFD and break
   * the documented byte-for-byte forwarding.
   */
  rawBody: Buffer | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Gateway id + start timestamp, set before the body is read. */
    gateway?: GatewayRequestState;
  }
}

/** Creates the request state and runs mandatory gateway authentication. */
function createPreAuthHook(ctx: AppContext) {
  return async function gatewayPreAuth(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const state: GatewayRequestState = {
      requestId: uuid(),
      startedAt: Date.now(),
      key: null,
      logged: false,
      rawBody: null,
    };
    request.gateway = state;

    let key: ApiKeyRow;
    try {
      key = authenticate(ctx, request.headers);
    } catch (error) {
      rejectUnauthenticated(ctx, request, reply, state, error);
      return;
    }
    state.key = key;
    // C3: the per-key request budget is enforced here, before the body is parsed, so a
    // throttled key neither reads a body nor burns a provider attempt. It is an ordinary
    // authenticated rejection: one `request_logs` row plus its paired start/end events.
    const budget = currentKeyRateLimiter().consume(key.id, key.rateLimitRpm);
    if (!budget.allowed) {
      rejectRateLimited(ctx, request, reply, state, key, budget.retryAfterSeconds);
      return;
    }
    const quota = checkKeyQuota(ctx, key);
    if (quota !== null) {
      rejectQuota(ctx, request, reply, state, key, quota.period, quota.retryAfterSeconds);
      return;
    }
    emitRequestStart(ctx, {
      id: state.requestId,
      ts: state.startedAt,
      surface: surfaceForUrl(request.url),
      model: null,
      stream: false,
      keyName: key.name,
    });
  };
}

function utcPeriods(now = new Date()): { day: string; month: string; tomorrow: Date; nextMonth: Date } {
  const day = `day:${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}-${String(now.getUTCDate()).padStart(2, '0')}`;
  const month = `month:${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  const tomorrow = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  const nextMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return { day, month, tomorrow, nextMonth };
}

function checkKeyQuota(
  ctx: AppContext,
  key: ApiKeyRow,
): { period: 'daily request' | 'daily token' | 'monthly token'; retryAfterSeconds: number } | null {
  const now = new Date();
  const periods = utcPeriods(now);
  const dayUsage = ctx.repo.getApiKeyUsage(key.id, periods.day);
  const monthUsage = ctx.repo.getApiKeyUsage(key.id, periods.month);
  if (key.dailyRequestLimit > 0 && dayUsage.requests >= key.dailyRequestLimit) {
    return {
      period: 'daily request',
      retryAfterSeconds: Math.max(1, Math.ceil((periods.tomorrow.getTime() - now.getTime()) / 1000)),
    };
  }
  if (key.dailyTokenLimit > 0 && dayUsage.tokens >= key.dailyTokenLimit) {
    return {
      period: 'daily token',
      retryAfterSeconds: Math.max(1, Math.ceil((periods.tomorrow.getTime() - now.getTime()) / 1000)),
    };
  }
  if (key.monthlyTokenLimit > 0 && monthUsage.tokens >= key.monthlyTokenLimit) {
    return {
      period: 'monthly token',
      retryAfterSeconds: Math.max(1, Math.ceil((periods.nextMonth.getTime() - now.getTime()) / 1000)),
    };
  }
  return null;
}

function rejectQuota(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  state: GatewayRequestState,
  key: ApiKeyRow,
  period: string,
  retryAfterSeconds: number,
): void {
  const surface = surfaceForUrl(request.url);
  const apiError = new ApiError(
    'rate_limit_error',
    `The ${period} quota for this API key is exhausted. Retry in ${retryAfterSeconds}s.`,
    { status: 429, code: 'quota_exceeded' },
  );
  reply.header('retry-after', String(retryAfterSeconds));
  logRejectedRequest(ctx, request, state, surface, apiError, { emitStart: true });
  sendApiError(reply, surface, apiError, state.requestId);
}

/**
 * Renders an authentication failure for the called surface and writes the single
 * `request_logs` row that golden rule 3 requires. The body is never read.
 */
function rejectUnauthenticated(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  state: GatewayRequestState,
  error: unknown,
): void {
  const surface = surfaceForUrl(request.url);

  // B-16: only an authored ApiError is an authentication verdict. A driver/runtime
  // failure (SQLite busy, a throwing repository) is an internal error: log the detail
  // server-side, keep the single request_logs row/event pair, and answer a masked 500
  // instead of misreporting it as a 401 with the raw runtime message.
  if (!(error instanceof ApiError)) {
    ctx.logger?.error?.(
      { err: error, requestId: state.requestId, url: request.url },
      'gateway authentication failed unexpectedly',
    );
    const masked = new ApiError('api_error', 'Internal server error.', {
      status: 500,
      code: 'internal_error',
    });
    logRejectedRequest(ctx, request, state, surface, masked, { emitStart: true });
    sendApiError(reply, surface, masked, state.requestId);
    return;
  }
  const apiError = error;

  // G4: a per-IP token bucket bounds the write/event amplification of an unauthenticated
  // flood. Over budget the request answers 429 + Retry-After without a `request_logs`
  // row and without the paired request events, so the flood cannot grow the log or fan
  // out to every dashboard SSE client.
  const verdict = currentAuthFailureThrottle().consume(request.ip);
  if (!verdict.allowed) {
    reply.header('retry-after', String(verdict.retryAfterSeconds));
    sendApiError(
      reply,
      surface,
      new ApiError(
        'rate_limit_error',
        'Too many unauthenticated requests from this address. Try again shortly.',
        { status: 429, code: 'too_many_requests' },
      ),
      state.requestId,
    );
    return;
  }

  // The active-request counter is owned by the gateway onRequest/onResponse hooks
  // (A-03), so a rejection here is already accounted for.
  logRejectedRequest(ctx, request, state, surface, apiError, { emitStart: true });
  sendApiError(reply, surface, apiError, state.requestId);
}

/**
 * C3: refuses an authenticated request whose key exhausted its per-minute budget. Unlike
 * the auth-failure throttle this is a real client request, so it keeps the ordinary
 * one-row/one-event-pair accounting (and the `Retry-After` header a client should honour).
 */
function rejectRateLimited(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  state: GatewayRequestState,
  key: ApiKeyRow,
  retryAfterSeconds: number,
): void {
  const surface = surfaceForUrl(request.url);
  const apiError = new ApiError(
    'rate_limit_error',
    `Request limit reached for this API key (${key.rateLimitRpm} requests/minute). Retry in ${retryAfterSeconds}s.`,
    { status: 429, code: 'rate_limit_exceeded' },
  );
  reply.header('retry-after', String(retryAfterSeconds));
  logRejectedRequest(ctx, request, state, surface, apiError, { emitStart: true });
  sendApiError(reply, surface, apiError, state.requestId);
}

/** Reads the state attached by `createPreAuthHook`, guarded for runtime safety. */
export function gatewayState(request: FastifyRequest): GatewayRequestState {
  const state = request.gateway;
  if (!state) {
    throw new ApiError('api_error', 'Gateway request state is missing.', {
      status: 500,
      code: 'gateway_state_missing',
    });
  }
  return state;
}

/**
 * Registers the gateway pre-auth hook plus the raw-body JSON parser on the
 * encapsulated gateway scope. The parser keeps the verbatim bytes (GW-08:
 * `parseAs: 'buffer'`) so unmodified payloads are forwarded byte-for-byte, even
 * when the client body is not valid UTF-8.
 */
export function installGatewayHooks(scope: FastifyInstance, ctx: AppContext): void {
  // C1: an allowlisted-origin OPTIONS preflight is answered here, before every other
  // gateway hook: browsers send no API key on a preflight, and counting it as a client
  // request would inflate activeRequests/request_logs for requests nobody made. Sending
  // the reply marks the reply `sent`, which stops the remaining onRequest hooks, so the
  // counter, the API-key check and the log row never run for a preflight.
  scope.addHook('onRequest', createCorsPreflightHook(ctx));
  // A-03: the whole gateway lifecycle (models routes and pre-attempt rejections
  // included) is bracketed by exactly one inc/dec pair. The counting hook runs
  // before authentication so a rejected request is still counted while in flight.
  scope.addHook('onRequest', async (_request: FastifyRequest, reply: FastifyReply) => {
    incActiveRequests();
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      decActiveRequests();
    };
    // `close` fires once for a finished, aborted, hijacked or injected response, so
    // the counter is always released exactly once per request.
    reply.raw.once('close', release);
  });
  scope.addHook('onRequest', createPreAuthHook(ctx));

  // C1: every non-hijacked `/v1/*` answer (auth/validation errors included) echoes the
  // allowlisted origin together with `vary: origin`; the hijacked buffered/streamed
  // proxied replies add the same headers to the head they write themselves.
  installCorsResponseHook(scope, ctx);

  // Encapsulated to this scope: admin keeps its own lenient parser.
  scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (request, body, done) => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
    if (request.gateway) request.gateway.rawBody = bytes;
    if (bytes.length === 0) {
      // The handler reports the missing body with the surface-shaped error.
      done(null, undefined);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        done(
          new ApiError('invalid_request_error', 'Request body must be a JSON object.', {
            code: 'invalid_request',
          }),
        );
        return;
      }
      done(null, parsed);
    } catch {
      done(
        new ApiError('invalid_request_error', 'Request body is not valid JSON.', { code: 'invalid_request' }),
      );
    }
  });
}
