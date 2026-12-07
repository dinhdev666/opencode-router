/**
 * Admin API entry point. Mounts everything under `/admin/api` inside an
 * encapsulated Fastify scope so the session guard applies to every route in
 * this module except the explicit public allowlist (login/logout/session).
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppContext } from '../core/context.js';
import { createAuthGuard, registerAuthRoutes } from './auth.js';
import { registerProviderRoutes } from './providers.js';
import { registerModelRoutes } from './models.js';
import { registerKeyRoutes } from './keys.js';
import { registerLogRoutes } from './logs.js';
import { registerSettingsRoutes } from './settings.js';
import { registerTransferRoutes } from './transfer.js';
import { registerStatsRoutes } from './stats.js';
import { HttpError } from './util.js';

/**
 * AD-11: `reply.send()` is thenable and rejects when the socket is already gone;
 * an unhandled rejection from an error handler can take the process down.
 */
function sendQuietly(reply: FastifyReply, status: number, payload: unknown): void {
  void Promise.resolve(reply.status(status).send(payload)).catch(() => {});
}

/**
 * A1: exported so the surface contract (generic validation errors, masked 5xx) can
 * be unit-tested without a route that happens to use a Fastify JSON schema.
 */
export function createAdminErrorHandler(
  ctx: AppContext,
): (error: unknown, request: { url: string }, reply: FastifyReply) => void {
  return (error, request, reply) => {
    const isHttpError = error instanceof HttpError;
    const status = isHttpError
      ? error.statusCode
      : typeof (error as { statusCode?: number }).statusCode === 'number'
        ? (error as { statusCode: number }).statusCode
        : 500;
    if (status >= 500) ctx.logger?.error?.({ err: error, url: request.url }, 'admin request failed');
    if (!isHttpError && status >= 500) {
      // Driver/stack detail stays server-side; clients get a generic message.
      sendQuietly(reply, status, { error: { message: 'Internal server error', code: 'internal_error' } });
      return;
    }
    // HttpError messages are authored for clients (surface-shaped, FEAT-09), so
    // they are returned even for 5xx; only unexpected errors are masked above.
    if (isHttpError) {
      sendQuietly(reply, status, { error: { message: error.message, code: error.code } });
      return;
    }
    // A15: every other error is framework/driver text written for developers — a
    // Fastify validation error carries the failing schema, a parser error the raw
    // header, a plugin error its internal message. All of them are answered with the
    // documented generic shape instead of echoing `error.message`; a code that is not a
    // Fastify internal is kept because it is part of the admin contract.
    const code = (error as { code?: string } | null)?.code;
    const clientCode = code !== undefined && !code.startsWith('FST_ERR_') ? code : 'invalid_request';
    sendQuietly(reply, status, { error: { message: 'Invalid request', code: clientCode } });
  };
}

export async function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  await app.register(
    async (scope: FastifyInstance): Promise<void> => {
      scope.setErrorHandler(createAdminErrorHandler(ctx));

      // Empty JSON bodies are legitimate for action routes (test, sync, revoke,
      // logout...). The default parser rejects them for `application/json`.
      // This parser is encapsulated to the admin scope.
      scope.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
        const text = typeof body === 'string' ? body : String(body ?? '');
        if (text.trim().length === 0) {
          done(null, undefined);
          return;
        }
        try {
          done(null, JSON.parse(text));
        } catch {
          done(new HttpError(400, 'invalid_json', 'Request body is not valid JSON'), undefined);
        }
      });

      scope.addHook('onRequest', createAuthGuard(ctx));

      // Public (no session required).
      registerAuthRoutes(scope, ctx);

      // Session-protected.
      registerProviderRoutes(scope, ctx);
      registerModelRoutes(scope, ctx);
      registerKeyRoutes(scope, ctx);
      registerLogRoutes(scope, ctx);
      registerSettingsRoutes(scope, ctx);
      registerTransferRoutes(scope, ctx);
      registerStatsRoutes(scope, ctx);
    },
    { prefix: '/admin/api' },
  );
}
