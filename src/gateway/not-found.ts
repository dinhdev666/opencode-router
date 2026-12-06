import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import { ApiError } from '../util/errors.js';
import { sendApiError, surfaceForUrl } from './errors.js';
import { recordRequestLog } from './logging.js';
import { gatewayState } from './preauth.js';

/**
 * GW-04: unknown `/v1/*` paths used to fall through to the root not-found handler,
 * which runs outside the gateway scope — so the API-key hook never ran (anonymous
 * access) and no `request_logs` row was written (SPEC §Auth, golden rule 3).
 *
 * This catch-all lives inside the authenticated gateway scope and is registered
 * last, so real routes always win. It still writes exactly one log row and answers
 * with the surface-shaped error envelope.
 */
export function registerUnknownGatewayRoutes(app: FastifyInstance, ctx: AppContext): void {
  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const state = gatewayState(request);
    const surface = surfaceForUrl(request.url);
    const error = new ApiError('not_found_error', `Unknown endpoint: ${request.method} ${request.url}`, {
      code: 'unknown_endpoint',
    });
    const userAgent = request.headers['user-agent'];
    state.logged = true;
    recordRequestLog(ctx, {
      requestId: state.requestId,
      startedAt: state.startedAt,
      key: state.key,
      model: null,
      surface,
      stream: false,
      status: error.status,
      ok: false,
      errorCode: error.code ?? error.type,
      errorMessage: error.message,
      ttfbMs: null,
      attempts: 0,
      clientIp: request.ip ?? null,
      userAgent: typeof userAgent === 'string' ? userAgent : null,
    });
    sendApiError(reply, surface, error, state.requestId);
  };

  app.all('/v1/*', handler);
  // `/v1` itself is not covered by the wildcard; it is just as unknown.
  app.all('/v1', handler);
}