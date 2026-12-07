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
  modelIdFrom,
  modelNameFrom,
  optionalInt,
  reasoningFrom,
  settingTimestamp,
  stringList,
} from './util.js';
import {
  SETTING_MODELS_SYNC_PROVIDER_ID,
  SETTING_MODELS_SYNCED_AT,
  syncAllEnabledProviders,
  syncFailureMessage,
  syncProviderModels,
} from './sync.js';

/** AD-05: the global body limit is 128 MB, so the id list needs its own cap. */
export const MAX_BULK_MODEL_IDS = 1_000;

function loadModel(ctx: AppContext, id: string): ModelRow {
  const model = ctx.repo.getModel(id);
  if (!model) throw new HttpError(404, 'model_not_found', `Model "${id}" not found`);
  return model;
}

export function registerModelRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/models', async () => ({
    models: ctx.repo.listModels(),
    syncedAt: settingTimestamp(ctx, SETTING_MODELS_SYNCED_AT),
    // AD-20: an empty value means "no syncing provider" (a deleted provider is
    // cleared to ''), which the dashboard must render as null.
    syncProviderId: ctx.repo.getSetting(SETTING_MODELS_SYNC_PROVIDER_ID) || null,
    providers: ctx.repo.listProviders().map((provider) => ({ id: provider.id, name: provider.name })),
  }));

  scope.post('/models', async (request) => {
    const body = jsonBody(request);
    // A9: same validators as the snapshot import, so a created row always re-imports.
    const id = modelIdFrom(body.id);
    if (ctx.repo.getModel(id)) {
      throw new HttpError(409, 'model_exists', `Model "${id}" already exists`);
    }
    const rawName = asString(body.name);
    const name = rawName === null ? id : modelNameFrom(rawName);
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
    audit(ctx, 'model.create', id, `source=manual name=${name}`, request);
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
      patch.name = modelNameFrom(body.name);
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
    audit(ctx, 'model.update', id, `fields=${changed.join(',')}`, request);
    return { model: updated };
  });

  scope.delete('/models/*', async (request) => {
    const id = (request.params as { '*': string })['*'];
    loadModel(ctx, id);
    ctx.repo.deleteModel(id);
    audit(ctx, 'model.delete', id, null, request);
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
    if (ids.length > MAX_BULK_MODEL_IDS) {
      fail(400, 'invalid_request', `ids must contain at most ${MAX_BULK_MODEL_IDS} entries`);
    }
    // AD-05: one set-based statement in a transaction — no per-id event-loop work
    // and no partial application if the write fails.
    const updated =
      action === 'delete' ? ctx.repo.deleteModels(ids) : ctx.repo.setModelsEnabled(ids, action === 'enable');
    audit(ctx, `model.bulk.${action}`, null, `requested=${ids.length} updated=${updated}`, request);
    return { updated };
  });

  scope.post('/models/sync', async (request) => {
    const body = jsonBody(request);
    const requestedId = asString(body.providerId);
    if (requestedId === null) {
      // AD-17: a bare "sync" refreshes every enabled provider, not just the first.
      if (ctx.repo.listProviders().every((candidate) => !candidate.enabled)) {
        fail(400, 'no_provider', 'No provider configured. Add one in the Providers tab first.');
      }
      const all = await syncAllEnabledProviders(ctx);
      audit(
        ctx,
        'model.sync',
        null,
        `providers=${all.providers.length} failed=${all.providers.filter((outcome) => !outcome.ok).length} added=${all.added} updated=${all.updated} removed=${all.removed} total=${all.total}`,
        request,
      );
      return all;
    }
    const provider = ctx.repo.getProvider(requestedId);
    if (!provider) throw new HttpError(404, 'provider_not_found', `Provider "${requestedId}" not found`);
    let result;
    try {
      result = await syncProviderModels(ctx, provider);
    } catch (error) {
      if (error instanceof HttpError) throw error;
      // FEAT-09: parity with the provider sync route — log the detail, return the
      // client-safe message; never echo driver/upstream internals.
      ctx.logger?.warn?.(
        { providerId: provider.id, detail: error instanceof Error ? error.message : String(error) },
        'model sync failed',
      );
      throw new HttpError(502, 'sync_failed', syncFailureMessage(provider.name));
    }
    // AD-16: an unrecognized upstream catalog is a warning, not a healthy round-trip.
    if (result.warning === undefined) {
      ctx.repo.recordProviderSuccess(provider.id, result.latencyMs);
      ctx.events.emitProvider({
        providerId: provider.id,
        state: 'ok',
        status: 200,
        message: null,
        ts: Date.now(),
      });
    }
    audit(
      ctx,
      'model.sync',
      provider.id,
      result.warning !== undefined
        ? `warning=${result.warning}`
        : `added=${result.added} updated=${result.updated} removed=${result.removed} total=${result.total}`,
      request,
    );
    return result;
  });
}
