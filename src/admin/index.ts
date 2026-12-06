/**
 * Admin API entry point. Mounts everything under `/admin/api` inside an
 * encapsulated Fastify scope so the session guard applies to every route in
 * this module except the explicit public allowlist (login/logout/session).
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import { createAuthGuard, registerAuthRoutes } from './auth.js';
import { registerProviderRoutes } from './providers.js';
import { registerModelRoutes } from './models.js';
import { registerKeyRoutes } from './keys.js';
import { registerLogRoutes } from './logs.js';
import { registerSettingsRoutes } from './settings.js';
import { registerStatsRoutes } from './stats.js';
import { HttpError } from './util.js';

export async function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  await app.register(
    async (scope: FastifyInstance): Promise<void> => {
      scope.setErrorHandler((error, request, reply) => {
        const status =
          error instanceof HttpError
            ? error.statusCode
            : typeof (error as { statusCode?: number }).statusCode === 'number'
              ? (error as { statusCode: number }).statusCode
              : 500;
        const code =
          error instanceof HttpError
            ? error.code
            : ((error as { code?: string }).code ?? (status >= 500 ? 'internal_error' : 'invalid_request'));
        if (status >= 500) {
          // Driver/stack detail stays server-side; clients get a generic message.
          ctx.logger?.error?.({ err: error, url: request.url }, 'admin request failed');
          void reply.status(status).send({ error: { message: 'Internal server error', code: 'internal_error' } });
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        void reply.status(status).send({ error: { message, code } });
      });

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
      registerStatsRoutes(scope, ctx);
    },
    { prefix: '/admin/api' },
  );
}
