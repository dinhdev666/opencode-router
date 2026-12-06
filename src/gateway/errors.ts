import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Surface } from '../types.js';
import { ApiError } from '../util/errors.js';

/** Maps a `/v1/*` URL onto the compatible surface used for error shapes. */
export function surfaceForUrl(url: string): Surface {
  if (url.startsWith('/v1/messages')) return 'messages';
  if (url.startsWith('/v1/responses')) return 'responses';
  return 'chat';
}

/** Coerces anything thrown into an ApiError without losing the upstream status. */
export function toApiError(error: unknown, fallbackStatus = 502): ApiError {
  if (error instanceof ApiError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new ApiError('api_error', message, { status: fallbackStatus });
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
 * Installs a Fastify error handler that renders `/v1/*` failures in the shape of
 * the matching surface (invalid JSON, body limit, 404s, ...). Non-`/v1` URLs are
 * delegated to the previously installed handler so other layers keep theirs.
 */
export function installGatewayErrorHandler(app: FastifyInstance): void {
  const previous = app.errorHandler;
  app.setErrorHandler((error: unknown, request: FastifyRequest, reply: FastifyReply) => {
    if (!request.url.startsWith('/v1/')) {
      return previous.call(app, error, request, reply);
    }
    const surface = surfaceForUrl(request.url);
    const status =
      error instanceof ApiError ? error.status : ((error as { statusCode?: number }).statusCode ?? 500);
    const apiError =
      error instanceof ApiError
        ? error
        : new ApiError(
            status >= 500 ? 'api_error' : 'invalid_request_error',
            error instanceof Error ? error.message : String(error),
            { status },
          );
    if (status >= 500) app.log.error({ err: error, url: request.url }, 'gateway request failed');
    void reply.status(apiError.status).send(apiError.toJSON(surface));
  });
}
