import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ModelRow, RequestLogRow, Surface } from '../types.js';
import { uuid } from '../util/crypto.js';
import { ApiError } from '../util/errors.js';
import { authenticate } from './auth.js';
import { sendApiError } from './errors.js';
import { emptyUsage } from './usage.js';

/** `/v1/models` entries are metadata reads: they do not hit a provider and are not logged. */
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

/** Rejected metadata requests are logged so operators can see key misuse. */
function logRejectedRequest(
  ctx: AppContext,
  request: FastifyRequest,
  requestId: string,
  startedAt: number,
  surface: Surface,
  error: ApiError,
): void {
  const userAgentHeader = request.headers['user-agent'];
  const log: RequestLogRow = {
    id: requestId,
    ts: startedAt,
    keyId: null,
    keyName: null,
    providerId: null,
    providerName: null,
    model: null,
    surface,
    stream: false,
    status: error.status,
    ok: false,
    errorCode: error.code ?? error.type,
    errorMessage: error.message,
    latencyMs: Date.now() - startedAt,
    ttfbMs: null,
    ...emptyUsage(),
    attempts: 0,
    clientIp: request.ip ?? null,
    userAgent: typeof userAgentHeader === 'string' ? userAgentHeader : null,
  };
  try {
    ctx.repo.insertLog(log);
  } catch (error2) {
    ctx.logger.warn({ err: error2, requestId }, 'failed to insert gateway request log');
  }
  ctx.events.emitRequestEnd({ log });
}

function authorize(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  requestId: string,
  startedAt: number,
): boolean {
  try {
    authenticate(ctx, request.headers);
    return true;
  } catch (error) {
    const apiError =
      error instanceof ApiError
        ? error
        : new ApiError('authentication_error', error instanceof Error ? error.message : String(error), {
            code: 'invalid_api_key',
          });
    logRejectedRequest(ctx, request, requestId, startedAt, 'chat', apiError);
    sendApiError(reply, 'chat', apiError, requestId);
    return false;
  }
}

export function registerModelsRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/v1/models', async (request: FastifyRequest, reply: FastifyReply) => {
    const startedAt = Date.now();
    const requestId = uuid();
    if (!authorize(ctx, request, reply, requestId, startedAt)) return;
    const data = ctx.repo
      .listModels()
      .filter((model) => model.enabled)
      .map((model) => toModelObject(model));
    reply.header('x-opencode-router-request-id', requestId);
    await reply.send({ object: 'list', data });
  });

  // Model ids contain slashes (`opencode/flint-40b-free`), so a wildcard is required.
  app.get('/v1/models/*', async (request: FastifyRequest, reply: FastifyReply) => {
    const startedAt = Date.now();
    const requestId = uuid();
    if (!authorize(ctx, request, reply, requestId, startedAt)) return;
    const params = request.params as { '*': string };
    const requestedId = (params['*'] ?? '').trim();
    const model = requestedId.length > 0 ? ctx.repo.getModel(requestedId) : null;
    if (!model || !model.enabled) {
      const error = new ApiError(
        'not_found_error',
        `The model "${requestedId}" does not exist or is not enabled. Add or enable it in the dashboard (Models tab).`,
        { code: 'model_not_found', param: 'model' },
      );
      sendApiError(reply, 'chat', error, requestId);
      return;
    }
    reply.header('x-opencode-router-request-id', requestId);
    await reply.send(toModelObject(model));
  });
}