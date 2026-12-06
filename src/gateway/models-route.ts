import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ModelRow, Surface } from '../types.js';
import { ApiError } from '../util/errors.js';
import { sendApiError } from './errors.js';
import { recordRequestLog } from './logging.js';
import { gatewayState } from './preauth.js';

const ROUTER_REQUEST_ID_HEADER = 'x-opencode-router-request-id';

/** `/v1/models*` never proxies, so rows use the OpenAI error shape's surface. */
const MODELS_SURFACE: Surface = 'chat';

export function toModelObject(model: ModelRow): Record<string, unknown> {
  return {
    id: model.id,
    object: 'model',
    created: Math.floor(model.createdAt / 1000),
    owned_by: 'opencode-router',
    name: model.name,
    context_length: model.contextLength,
    max_output_tokens: model.maxOutputTokens,
    capabilities: {
      tools: model.capabilities.tools,
      input: model.capabilities.input,
      output: model.capabilities.output,
      temperature: model.capabilities.temperature,
    },
    reasoning: {
      supported: model.reasoning.supported,
      efforts: model.reasoning.efforts,
      default_effort: model.reasoning.defaultEffort,
    },
    status: model.enabled ? 'active' : 'disabled',
    enabled: model.enabled,
  };
}

/**
 * Writes the single `request_logs` row (golden rule 3) plus the paired
 * `request:end` event for a metadata read, then replies. Authentication already
 * happened in the gateway pre-auth hook, including its own rejection row.
 * Provider/attempts headers describe a proxied call, so they are never set here
 * (FIX-15); every `/v1/models*` response carries only the request id.
 */
export function finishModelsRequest(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  input: { status: number; ok: boolean; model: string | null; error?: ApiError },
): void {
  const state = gatewayState(request);
  recordRequestLog(ctx, {
    requestId: state.requestId,
    startedAt: state.startedAt,
    key: state.key,
    model: input.model,
    surface: MODELS_SURFACE,
    stream: false,
    status: input.status,
    ok: input.ok,
    errorCode: input.error ? (input.error.code ?? input.error.type) : null,
    errorMessage: input.error ? input.error.message : null,
    ttfbMs: null,
    attempts: 0,
    clientIp: request.ip ?? null,
    userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
  });
  state.logged = true;

  if (!input.ok && input.error) {
    sendApiError(reply, MODELS_SURFACE, input.error, state.requestId);
    return;
  }
  reply.header(ROUTER_REQUEST_ID_HEADER, state.requestId);
  // A-12: `reply.status()` returns the reply, so the call must not be discarded and
  // the caller's status has to be applied before `send` runs.
  reply.status(input.status);
}

export function registerModelsRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/v1/models', async (request: FastifyRequest, reply: FastifyReply) => {
    const data = ctx.repo
      .listModels()
      .filter((model) => model.enabled)
      .map((model) => toModelObject(model));
    finishModelsRequest(ctx, request, reply, { status: 200, ok: true, model: null });
    await reply.send({ object: 'list', data });
  });

  // Model ids contain slashes (`opencode/flint-40b-free`), so a wildcard is required.
  app.get('/v1/models/*', async (request: FastifyRequest, reply: FastifyReply) => {
    const params = request.params as { '*': string };
    const requestedId = (params['*'] ?? '').trim();
    const model = requestedId.length > 0 ? ctx.repo.getModel(requestedId) : null;
    if (!model || !model.enabled) {
      const error = new ApiError(
        'not_found_error',
        `The model "${requestedId}" does not exist or is not enabled. Add or enable it in the dashboard (Models tab).`,
        { code: 'model_not_found', param: 'model' },
      );
      finishModelsRequest(ctx, request, reply, { status: error.status, ok: false, model: requestedId, error });
      return;
    }
    finishModelsRequest(ctx, request, reply, { status: 200, ok: true, model: model.id });
    await reply.send(toModelObject(model));
  });
}