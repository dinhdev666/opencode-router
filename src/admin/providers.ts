/**
 * `/admin/api/providers` — CRUD, connection test (saved and before-save) and
 * per-provider model sync. Raw provider keys never leave this module.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ProviderRow } from '../types.js';
import {
  HttpError,
  asBool,
  asInt,
  asString,
  audit,
  fail,
  httpBaseUrl,
  jsonBody,
  maskApiKey,
  requireString,
} from './util.js';
import { probeProvider, syncProviderModels } from './sync.js';

export interface ProviderView {
  id: string;
  name: string;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  enabled: boolean;
  priority: number;
  status: string;
  cooldownUntil: number | null;
  lastError: string | null;
  lastCheckedAt: number | null;
  lastLatencyMs: number | null;
  successCount: number;
  failureCount: number;
  createdAt: number;
  updatedAt: number;
}

export function providerView(provider: ProviderRow): ProviderView {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKeyMasked: maskApiKey(provider.apiKey),
    hasApiKey: typeof provider.apiKey === 'string' && provider.apiKey.length > 0,
    enabled: provider.enabled,
    priority: provider.priority,
    status: provider.status,
    cooldownUntil: provider.cooldownUntil,
    lastError: provider.lastError,
    lastCheckedAt: provider.lastCheckedAt,
    lastLatencyMs: provider.lastLatencyMs,
    successCount: provider.successCount,
    failureCount: provider.failureCount,
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
  };
}

function priorityFrom(value: unknown): number {
  const parsed = asInt(value);
  if (parsed === null) fail(400, 'invalid_request', 'priority must be an integer');
  if (parsed < 0 || parsed > 10_000) fail(400, 'invalid_request', 'priority must be between 0 and 10000');
  return parsed;
}

function loadProvider(ctx: AppContext, id: string): ProviderRow {
  const provider = ctx.repo.getProvider(id);
  if (!provider) throw new HttpError(404, 'provider_not_found', `Provider "${id}" not found`);
  return provider;
}

export function registerProviderRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/providers', async () => ({
    providers: ctx.repo.listProviders().map(providerView),
  }));

  scope.post('/providers', async (request) => {
    const body = jsonBody(request);
    const name = requireString(body.name, 'name');
    const baseUrl = httpBaseUrl(body.baseUrl);
    const apiKey = asString(body.apiKey);
    if (!apiKey) fail(400, 'invalid_request', 'apiKey is required');
    const enabled = body.enabled === undefined ? true : asBool(body.enabled);
    if (enabled === null) fail(400, 'invalid_request', 'enabled must be true or false');
    const priority = body.priority === undefined ? 100 : priorityFrom(body.priority);
    const id = asString(body.id) ?? undefined;
    if (id && ctx.repo.getProvider(id)) {
      throw new HttpError(409, 'provider_exists', `Provider "${id}" already exists`);
    }
    const provider = ctx.repo.createProvider({ id, name, baseUrl, apiKey, enabled, priority });
    audit(ctx, 'provider.create', provider.id, `${provider.name} ${provider.baseUrl}`);
    return { provider: providerView(provider) };
  });

  scope.patch('/providers/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const current = loadProvider(ctx, id);
    const body = jsonBody(request);
    const patch: Parameters<typeof ctx.repo.updateProvider>[1] = {};
    const changed: string[] = [];

    if (body.name !== undefined) {
      patch.name = requireString(body.name, 'name');
      changed.push('name');
    }
    if (body.baseUrl !== undefined) {
      patch.baseUrl = httpBaseUrl(body.baseUrl);
      changed.push('baseUrl');
    }
    if (body.apiKey !== undefined) {
      const apiKey = asString(body.apiKey);
      if (!apiKey) fail(400, 'invalid_request', 'apiKey must be a non-empty string');
      patch.apiKey = apiKey;
      changed.push('apiKey');
    }
    if (body.enabled !== undefined) {
      const enabled = asBool(body.enabled);
      if (enabled === null) fail(400, 'invalid_request', 'enabled must be true or false');
      patch.enabled = enabled;
      changed.push('enabled');
    }
    if (body.priority !== undefined) {
      patch.priority = priorityFrom(body.priority);
      changed.push('priority');
    }
    if (changed.length === 0) fail(400, 'invalid_request', 'No supported fields to update');
    const updated = ctx.repo.updateProvider(id, patch);
    if (!updated) throw new HttpError(404, 'provider_not_found', `Provider "${id}" not found`);
    audit(ctx, 'provider.update', id, `fields=${changed.join(',')} previous=${current.name}`);
    return { provider: providerView(updated) };
  });

  scope.delete('/providers/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const current = loadProvider(ctx, id);
    ctx.repo.deleteProvider(id);
    audit(ctx, 'provider.delete', id, current.name);
    return { ok: true };
  });

  // Test before save — no persisted state required.
  scope.post('/providers/test', async (request) => {
    const body = jsonBody(request);
    const baseUrl = httpBaseUrl(body.baseUrl);
    const apiKey = asString(body.apiKey);
    if (!apiKey) fail(400, 'invalid_request', 'apiKey is required');
    const probe = await probeProvider({ baseUrl, apiKey });
    return {
      ok: probe.ok,
      status: probe.status,
      latencyMs: probe.latencyMs,
      models: probe.models.length,
      error: probe.error,
    };
  });

  scope.post('/providers/:id/test', async (request) => {
    const id = (request.params as { id: string }).id;
    const provider = loadProvider(ctx, id);
    const probe = await probeProvider({ baseUrl: provider.baseUrl, apiKey: provider.apiKey });
    if (probe.ok) {
      ctx.repo.recordProviderSuccess(provider.id, probe.latencyMs);
      audit(ctx, 'provider.test', provider.id, `ok models=${probe.models.length} latencyMs=${probe.latencyMs}`);
    } else {
      audit(ctx, 'provider.test', provider.id, `failed status=${probe.status} error=${probe.error ?? ''}`);
    }
    return {
      ok: probe.ok,
      status: probe.status,
      latencyMs: probe.latencyMs,
      models: probe.models.length,
      error: probe.error,
    };
  });

  scope.post('/providers/:id/sync-models', async (request) => {
    const id = (request.params as { id: string }).id;
    const provider = loadProvider(ctx, id);
    let result;
    try {
      result = await syncProviderModels(ctx, provider);
    } catch (error) {
      throw new HttpError(502, 'sync_failed', error instanceof Error ? error.message : String(error));
    }
    ctx.repo.recordProviderSuccess(provider.id, result.latencyMs);
    audit(
      ctx,
      'provider.sync',
      provider.id,
      `added=${result.added} updated=${result.updated} removed=${result.removed} total=${result.total}`,
    );
    return result;
  });
}
