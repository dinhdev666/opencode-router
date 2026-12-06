import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import { installGatewayErrorHandler } from './errors.js';
import { registerModelsRoutes } from './models-route.js';
import { registerProxyRoutes } from './proxy.js';

/**
 * Registers every `/v1/*` route served by the gateway:
 *
 * - `POST /v1/chat/completions` (OpenAI Chat Completions)
 * - `POST /v1/responses`        (OpenAI Responses)
 * - `POST /v1/messages`         (Anthropic Messages)
 * - `POST /v1/messages/count_tokens`
 * - `GET  /v1/models`, `GET /v1/models/:id`
 *
 * All of them require a gateway API key. Streaming routes hijack the reply and
 * forward upstream bytes as they arrive; non-streaming routes forward the JSON
 * body with any top-level `x_opencode` key stripped.
 */
export async function registerGatewayRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  installGatewayErrorHandler(app);
  registerProxyRoutes(app, ctx);
  registerModelsRoutes(app, ctx);
}