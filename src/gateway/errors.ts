import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { Surface } from '../types.js';
import { ApiError } from '../util/errors.js';
import { recordRequestLog } from './logging.js';

/**
 * B14: maps a `/v1/*` URL onto the compatible surface used for error shapes.
 *
 * The query string is dropped and the path is matched as a whole segment (`/v1/messages` or
 * `/v1/messages/...`), so a mistyped sibling such as `/v1/messagesFoo` is no longer rendered
 * in the Anthropic envelope. `/v1/models` itself is listed explicitly because it does not
 * start with `/v1/m`; the rest fall through to the default chat surface.
 */
export function surfaceForUrl(url: string): Surface {
  const query = url.indexOf('?');
  const hash = url.indexOf('#');
  const cut = [query, hash].filter((index) => index >= 0);
  const path = cut.length > 0 ? url.slice(0, Math.min(...cut)) : url;
  if (path === '/v1/models' || path.startsWith('/v1/models/')) return 'chat';
  if (path === '/v1/chat' || path.startsWith('/v1/chat/')) return 'chat';
  if (path === '/v1/responses' || path.startsWith('/v1/responses/')) return 'responses';
  if (path === '/v1/messages' || path.startsWith('/v1/messages/')) return 'messages';
  if (path === '/v1/embeddings' || path.startsWith('/v1/embeddings/')) return 'embeddings';
  return 'chat';
}

/**
 * Sends an error in the shape of the surface that was called. No-ops when the
 * response was already hijacked / written (streaming headers already flushed).
 */
export function sendApiError(reply: FastifyReply, surface: Surface, error: ApiError, requestId?: string): void {
  if (reply.raw.headersSent || reply.raw.writableEnded) return;
  if (requestId) reply.header('x-opencode-router-request-id', requestId);
  void reply.status(error.status).send(error.toJSON(surface));
}

/**
 * Installs the error handler of the encapsulated gateway scope, so `/v1/*`
 * failures are rendered in the shape of the matching surface (invalid JSON,
 * body limit, validation, unexpected 500s) without overriding the root handler
 * (FIX-02 removes the FSTWRN004 warning this way).
 */
export function installGatewayErrorHandler(scope: FastifyInstance, ctx: AppContext): void {
  scope.setErrorHandler((error: Error, request: FastifyRequest, reply: FastifyReply) => {
    const surface = surfaceForUrl(request.url);
    const errorStatus = (error as FastifyError).statusCode;
    const status = error instanceof ApiError ? error.status : typeof errorStatus === 'number' ? errorStatus : 500;
    const fastifyCode = (error as FastifyError).code;
    // A-11: the body-limit failure must not expose the Fastify internal code
    // (`FST_ERR_CTP_BODY_TOO_LARGE`) or claim a generic invalid request.
    const payloadTooLarge = status === 413 || fastifyCode === 'FST_ERR_CTP_BODY_TOO_LARGE';
    // P12(1): any other Fastify internal code (`FST_ERR_*`, e.g. the 415 media type
    // rejection) is framework text written for developers; mirror the admin handler and
    // answer the documented `invalid_request` shape instead of leaking the internal code
    // or the parser message.
    const internalFrameworkCode = fastifyCode !== undefined && fastifyCode.startsWith('FST_ERR_');
    let apiError: ApiError;
    if (error instanceof ApiError) {
      apiError = error;
    } else if (payloadTooLarge) {
      apiError = new ApiError(
        'invalid_request_error',
        `Request body is too large; the configured body limit (BODY_LIMIT) is ${ctx.config.bodyLimit} bytes.`,
        { status: 413, code: 'payload_too_large' },
      );
    } else if (status >= 500) {
      apiError = new ApiError('api_error', 'Internal server error.', { status, code: 'internal_error' });
    } else {
      apiError = new ApiError(
        'invalid_request_error',
        internalFrameworkCode ? 'Invalid request' : error.message,
        {
          status,
          code: internalFrameworkCode ? 'invalid_request' : (fastifyCode ?? 'invalid_request'),
        },
      );
    }
    if (status >= 500) scope.log.error({ err: error, url: request.url }, 'gateway request failed');
    if (reply.raw.headersSent || reply.raw.writableEnded) return;
    const state = request.gateway;
    // Framework failures (invalid JSON, body limit, validation) never reach a
    // route handler, so the single request_logs row is written here instead.
    if (state && !state.logged) {
      state.logged = true;
      recordRequestLog(ctx, {
        requestId: state.requestId,
        startedAt: state.startedAt,
        key: state.key,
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
        userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
      });
    }
    if (state) reply.header('x-opencode-router-request-id', state.requestId);
    void reply.status(apiError.status).send(apiError.toJSON(surface));
  });
}