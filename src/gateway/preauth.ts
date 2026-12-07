import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decActiveRequests, incActiveRequests, type AppContext } from '../core/context.js';
import type { ApiKeyRow } from '../types.js';
import { uuid } from '../util/crypto.js';
import { ApiError } from '../util/errors.js';
import { authenticate } from './auth.js';
import { sendApiError, surfaceForUrl } from './errors.js';
import { currentAuthFailureThrottle } from './ip-throttle.js';
import { emitRequestStart, recordRequestLog } from './logging.js';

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
export function createPreAuthHook(ctx: AppContext) {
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
  const apiError =
    error instanceof ApiError
      ? error
      : new ApiError('authentication_error', error instanceof Error ? error.message : String(error), {
          code: 'invalid_api_key',
        });
  const surface = surfaceForUrl(request.url);
  const userAgent = request.headers['user-agent'];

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

  // Every log row gets its paired start event, rejections included, so SSE
  // consumers never see an orphan `request:end`.
  emitRequestStart(ctx, {
    id: state.requestId,
    ts: state.startedAt,
    surface,
    model: null,
    stream: false,
    keyName: null,
  });

  recordRequestLog(ctx, {
    requestId: state.requestId,
    startedAt: state.startedAt,
    key: null,
    model: null,
    surface,
    stream: false,
    status: apiError.status,
    ok: false,
    errorCode: apiError.code ?? apiError.type,
    errorMessage: apiError.message,
    ttfbMs: null,
    attempts: 0,
    clientIp: request.ip ?? null,
    userAgent: typeof userAgent === 'string' ? userAgent : null,
  });
  state.logged = true;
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
