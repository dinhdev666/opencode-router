import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';
import type { AppContext } from '../core/context.js';
import type { ModelRow, Surface } from '../types.js';
import { ApiError } from '../util/errors.js';
import { MAX_MODEL_ID_CHARS } from '../util/models.js';
import { sendApiError } from './errors.js';
import { recordRequestLog } from './logging.js';
import { gatewayState } from './preauth.js';

const ROUTER_REQUEST_ID_HEADER = 'x-opencode-router-request-id';

/** `/v1/models*` never proxies, so rows use the OpenAI error shape's surface. */
const MODELS_SURFACE: Surface = 'chat';

/**
 * G22: an Anthropic SDK sends `anthropic-version` on every call, including
 * `models.list()`, and expects the Anthropic model object plus pagination envelope.
 * The OpenAI shape stays the default when the header is absent.
 */
export function isAnthropicModelsRequest(headers: IncomingHttpHeaders): boolean {
  const version = headers['anthropic-version'];
  if (typeof version === 'string') return version.trim().length > 0;
  if (Array.isArray(version)) return version.some((value) => typeof value === 'string' && value.trim().length > 0);
  return false;
}

export function toAnthropicModelObject(model: ModelRow): Record<string, unknown> {
  return {
    type: 'model',
    id: model.id,
    display_name: model.name,
    created_at: new Date(model.createdAt).toISOString(),
  };
}

/**
 * Anthropic pagination envelope. `has_more`/`last_id` are what the official SDK reads;
 * `has_next_page` is kept because the gateway contract documents it, and the four ids
 * are always consistent for a single, unpaginated page.
 */
function anthropicModelsEnvelope(models: ModelRow[]): Record<string, unknown> {
  const data = models.map((model) => toAnthropicModelObject(model));
  const firstId = data[0]?.id ?? null;
  const lastId = data[data.length - 1]?.id ?? null;
  return { data, first_id: firstId, last_id: lastId, has_more: false, has_next_page: false };
}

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
 * P11: the authenticated key's model allowlist (C3), read from the request state the
 * pre-auth hook populated. An empty list means "every enabled model".
 */
function allowedModelsFor(request: FastifyRequest): string[] {
  return gatewayState(request).key?.allowedModels ?? [];
}

/** P11: true when the key may see/call `modelId` (empty allowlist = all models). */
function isAllowedModel(modelId: string, allowedModels: string[]): boolean {
  return allowedModels.length === 0 || allowedModels.includes(modelId);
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
    // P11: a key allowlist narrows the advertised catalog, so a client that discovers
    // models here never picks one the same key would be rejected with 403 for.
    const allowedModels = allowedModelsFor(request);
    const enabled = ctx.repo
      .listModels()
      .filter((model) => model.enabled && isAllowedModel(model.id, allowedModels));
    finishModelsRequest(ctx, request, reply, { status: 200, ok: true, model: null });
    if (isAnthropicModelsRequest(request.headers)) {
      await reply.send(anthropicModelsEnvelope(enabled));
      return;
    }
    await reply.send({ object: 'list', data: enabled.map((model) => toModelObject(model)) });
  });

  // Model ids contain slashes (`opencode/flint-40b-free`), so a wildcard is required.
  app.get('/v1/models/*', async (request: FastifyRequest, reply: FastifyReply) => {
    const params = request.params as { '*': string };
    const requestedId = (params['*'] ?? '').trim();
    // B03: this id is persisted in `request_logs.model`, so an over-long path segment is
    // clamped to the shared cap before it reaches the log (the lookup below is unaffected).
    const loggedId = requestedId.slice(0, MAX_MODEL_ID_CHARS);
    const model = requestedId.length > 0 ? ctx.repo.getModel(requestedId) : null;
    // P11: a model outside the key's allowlist answers the same 404 as a missing or
    // disabled one, so the response never reveals that the model exists but is forbidden.
    const allowed = isAllowedModel(requestedId, allowedModelsFor(request));
    if (!model || !model.enabled || !allowed) {
      const error = new ApiError(
        'not_found_error',
        `The model "${loggedId}" does not exist or is not enabled. Add or enable it in the dashboard (Models tab).`,
        { code: 'model_not_found', param: 'model' },
      );
      finishModelsRequest(ctx, request, reply, { status: error.status, ok: false, model: loggedId, error });
      return;
    }
    finishModelsRequest(ctx, request, reply, { status: 200, ok: true, model: model.id });
    await reply.send(
      isAnthropicModelsRequest(request.headers) ? toAnthropicModelObject(model) : toModelObject(model),
    );
  });
}