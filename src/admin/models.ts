/**
 * `/admin/api/models` — manual CRUD, bulk operations and model sync.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ModelRow } from '../types.js';
import {
  HttpError,
  asBool,
  asString,
  audit,
  capabilitiesFrom,
  fail,
  jsonBody,
  optionalInt,
  reasoningFrom,
  settingTimestamp,
  stringList,
  requireString,
} from './util.js';
import { SETTING_MODELS_SYNC_PROVIDER_ID, SETTING_MODELS_SYNCED_AT, syncProviderModels } from './sync.js';

function loadModel(ctx: AppContext, id: string): ModelRow {
  const model = ctx.repo.getModel(id);
  if (!model) throw new HttpError(404, 'model_not_found', `Model "${id}" not found`);
  return model;
}

export function registerModelRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/models', async () => ({
    models: ctx.repo.listModels(),
    syncedAt: settingTimestamp(ctx, SETTING_MODELS_SYNCED_AT),
    syncProviderId: ctx.repo.getSetting(SETTING_MODELS_SYNC_PROVIDER_ID),
    providers: ctx.repo.listProviders().map((provider) => ({ id: provider.id, name: provider.name })),
  }));

  scope.post('/models', async (request) => {
    const body = jsonBody(request);
    const id = requireString(body.id, 'id');
    if (ctx.repo.getModel(id)) {
      throw new HttpError(409, 'model_exists', `Model "${id}" already exists`);
    }
    const name = asString(body.name) ?? id;
    const contextLength = optionalInt(body.contextLength, 'contextLength');
    const maxOutputTokens = optionalInt(body.maxOutputTokens, 'maxOutputTokens');
    const capabilities = capabilitiesFrom(body.capabilities);
    const reasoning = reasoningFrom(body.reasoning);
    const enabled = body.enabled === undefined ? true : asBool(body.enabled);
    if (enabled === null) fail(400, 'invalid_request', 'enabled must be true or false');
    const created = ctx.repo.upsertModel({
      id,
      name,
      contextLength,
      maxOutputTokens,
      capabilities,
      reasoning,
      enabled,
      source: 'manual',
    });
    audit(ctx, 'model.create', id, `source=manual name=${name}`);
    return { model: created.row };
  });

  // Model ids contain slashes (`opencode/flint-40b-free`), so the tail is a wildcard.
  scope.patch('/models/*', async (request) => {
    const id = (request.params as { '*': string })['*'];
    loadModel(ctx, id);
    const body = jsonBody(request);
    const patch: Parameters<typeof ctx.repo.updateModel>[1] = {};
    const changed: string[] = [];

    if (body.name !== undefined) {
      patch.name = requireString(body.name, 'name');
      changed.push('name');
    }
    if (body.enabled !== undefined) {
      const enabled = asBool(body.enabled);
      if (enabled === null) fail(400, 'invalid_request', 'enabled must be true or false');
      patch.enabled = enabled;
      changed.push('enabled');
    }
    if (body.contextLength !== undefined) {
      patch.contextLength = optionalInt(body.contextLength, 'contextLength');
      changed.push('contextLength');
    }
    if (body.maxOutputTokens !== undefined) {
      patch.maxOutputTokens = optionalInt(body.maxOutputTokens, 'maxOutputTokens');
      changed.push('maxOutputTokens');
    }
    if (body.capabilities !== undefined) {
      patch.capabilities = capabilitiesFrom(body.capabilities);
      changed.push('capabilities');
    }
    if (body.reasoning !== undefined) {
      patch.reasoning = reasoningFrom(body.reasoning);
      changed.push('reasoning');
    }
    if (changed.length === 0) fail(400, 'invalid_request', 'No supported fields to update');
    const updated = ctx.repo.updateModel(id, patch);
    if (!updated) throw new HttpError(404, 'model_not_found', `Model "${id}" not found`);
    audit(ctx, 'model.update', id, `fields=${changed.join(',')}`);
    return { model: updated };
  });

  scope.delete('/models/*', async (request) => {
    const id = (request.params as { '*': string })['*'];
    loadModel(ctx, id);
    ctx.repo.deleteModel(id);
    audit(ctx, 'model.delete', id, null);
    return { ok: true };
  });

  scope.post('/models/bulk', async (request) => {
    const body = jsonBody(request);
    const action = asString(body.action);
    if (action !== 'enable' && action !== 'disable' && action !== 'delete') {
      fail(400, 'invalid_request', 'action must be enable, disable or delete');
    }
    const ids = stringList(body.ids);
    if (!ids || ids.length === 0) fail(400, 'invalid_request', 'ids must be a non-empty array of model ids');
    let updated = 0;
    for (const id of ids) {
      if (action === 'delete') {
        if (ctx.repo.deleteModel(id)) updated += 1;
      } else if (ctx.repo.updateModel(id, { enabled: action === 'enable' })) {
        updated += 1;
      }
    }
    audit(ctx, `model.bulk.${action}`, null, `requested=${ids.length} updated=${updated}`);
    return { updated };
  });

  scope.post('/models/sync', async (request) => {
    const body = jsonBody(request);
    const requestedId = asString(body.providerId);
    const provider = requestedId
      ? ctx.repo.getProvider(requestedId)
      : ctx.repo.listProviders().find((candidate) => candidate.enabled);
    if (!provider) {
      if (requestedId) throw new HttpError(404, 'provider_not_found', `Provider "${requestedId}" not found`);
      fail(400, 'no_provider', 'No provider configured. Add one in the Providers tab first.');
    }
    let result;
    try {
      result = await syncProviderModels(ctx, provider);
    } catch (error) {
      throw new HttpError(502, 'sync_failed', error instanceof Error ? error.message : String(error));
    }
    ctx.repo.recordProviderSuccess(provider.id, result.latencyMs);
    ctx.events.emitProvider({
      providerId: provider.id,
      state: 'ok',
      status: 200,
      message: null,
      ts: Date.now(),
    });
    audit(
      ctx,
      'model.sync',
      provider.id,
      `added=${result.added} updated=${result.updated} removed=${result.removed} total=${result.total}`,
    );
    return result;
  });
}
