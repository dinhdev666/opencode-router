import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import { installGatewayErrorHandler } from './errors.js';
import { registerModelsRoutes } from './models-route.js';
import { registerUnknownGatewayRoutes } from './not-found.js';
import { installGatewayHooks } from './preauth.js';
import { registerProxyRoutes } from './proxy.js';

/**
 * Registers every `/v1/*` route served by the gateway:
 *
 * - `POST /v1/chat/completions` (OpenAI Chat Completions)
 * - `POST /v1/responses`        (OpenAI Responses)
 * - `POST /v1/responses/input_tokens`
 * - `POST /v1/messages`         (Anthropic Messages)
 * - `POST /v1/messages/count_tokens`
 * - `GET  /v1/models`, `GET /v1/models/:id`
 *
 * Routes live in their own encapsulated scope so the gateway error handler,
 * pre-body API-key authentication hook and raw-body JSON parser own `/v1/*`
 * without touching the root scope. All of them require a gateway API key.
 * Streaming routes hijack the reply and forward upstream bytes as they arrive;
 * non-streaming routes forward the JSON body with any top-level `x_opencode`
 * key stripped.
 */
export async function registerGatewayRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  await app.register(async (scope: FastifyInstance): Promise<void> => {
    installGatewayErrorHandler(scope, ctx);
    installGatewayHooks(scope, ctx);
    registerProxyRoutes(scope, ctx);
    registerModelsRoutes(scope, ctx);
    // Registered last so it only handles paths no real route claimed (GW-04).
    registerUnknownGatewayRoutes(scope, ctx);
  });
}
