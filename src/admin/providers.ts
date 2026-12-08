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
  asString,
  assertApiKey,
  assertPublicProviderUrl,
  audit,
  fail,
  httpBaseUrl,
  jsonBody,
  maskApiKey,
  priorityFrom,
  providerIdFrom,
  providerNameFrom,
} from './util.js';
import {
  SETTING_MODELS_SYNC_PROVIDER_ID,
  probeAndRecord,
  probeMaxBytes,
  probeProvider,
  recordProbeSuccess,
  syncFailureMessage,
  syncProviderModels,
} from './sync.js';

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

/** Origin of a provider base URL, or null when it does not parse. */
function originOf(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return null;
  }
}

function loadProvider(ctx: AppContext, id: string): ProviderRow {
  const provider = ctx.repo.getProvider(id);
  if (!provider) throw new HttpError(404, 'provider_not_found', `Provider "${id}" not found`);
  return provider;
}

/** Cooldown applied to a provider that just failed a probe/sync. */
function cooldownMs(ctx: AppContext): number {
  const configured = ctx.repo.getInt('provider_cooldown_ms', 60_000);
  return Math.max(0, Number.isFinite(configured) ? configured : 60_000);
}

/** Detailed probe failures belong in the server log, never in the HTTP response. */
function logProbeFailure(ctx: AppContext, providerId: string, detail: string, status: number): void {
  ctx.logger?.warn?.({ providerId, status, detail }, 'provider probe failed');
}

export function registerProviderRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/providers', async () => ({
    providers: ctx.repo.listProviders().map(providerView),
  }));

  scope.post('/providers', async (request) => {
    const body = jsonBody(request);
    // A9: the same validators the snapshot import runs, so every route-accepted row
    // is guaranteed to re-import (and no import path is more permissive).
    const name = providerNameFrom(body.name);
    const baseUrl = httpBaseUrl(body.baseUrl);
    assertPublicProviderUrl(baseUrl, ctx.config.providerAllowPrivateHosts);
    const apiKey = asString(body.apiKey);
    if (!apiKey) fail(400, 'invalid_request', 'apiKey is required');
    // AD-13: reject control/non-ASCII/over-long keys before they reach `fetch`, whose
    // thrown message would otherwise echo the raw key.
    assertApiKey(apiKey);
    const enabled = body.enabled === undefined ? true : asBool(body.enabled);
    if (enabled === null) fail(400, 'invalid_request', 'enabled must be true or false');
    const priority = body.priority === undefined ? 100 : priorityFrom(body.priority);
    // Optional: an absent/blank id keeps the repository-generated uuid.
    const rawId = asString(body.id);
    const id = rawId === null ? undefined : providerIdFrom(rawId);
    if (id && ctx.repo.getProvider(id)) {
      throw new HttpError(409, 'provider_exists', `Provider "${id}" already exists`);
    }
    const provider = ctx.repo.createProvider({ id, name, baseUrl, apiKey, enabled, priority });
    audit(ctx, 'provider.create', provider.id, `${provider.name} ${provider.baseUrl}`, request);
    return { provider: providerView(provider) };
  });

  scope.patch('/providers/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const current = loadProvider(ctx, id);
    const body = jsonBody(request);
    const patch: Parameters<typeof ctx.repo.updateProvider>[1] = {};
    const changed: string[] = [];

    if (body.name !== undefined) {
      patch.name = providerNameFrom(body.name);
      changed.push('name');
    }
    if (body.baseUrl !== undefined) {
      patch.baseUrl = httpBaseUrl(body.baseUrl);
      assertPublicProviderUrl(patch.baseUrl, ctx.config.providerAllowPrivateHosts);
      changed.push('baseUrl');
    }
    if (body.apiKey !== undefined) {
      const apiKey = asString(body.apiKey);
      if (!apiKey) fail(400, 'invalid_request', 'apiKey must be a non-empty string');
      assertApiKey(apiKey);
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
    // AD-07: a replaced URL/key or a re-enabled provider must not stay skipped by
    // rotation because of a cooldown recorded against the old configuration.
    if (changed.some((field) => field === 'baseUrl' || field === 'apiKey' || field === 'enabled')) {
      patch.status = 'unknown';
      patch.cooldownUntil = null;
    }
    const updated = ctx.repo.updateProvider(id, patch);
    if (!updated) throw new HttpError(404, 'provider_not_found', `Provider "${id}" not found`);
    audit(ctx, 'provider.update', id, `fields=${changed.join(',')} previous=${current.name}`, request);
    return { provider: providerView(updated) };
  });

  scope.delete('/providers/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const current = loadProvider(ctx, id);
    // AD-02: the provider's synced models go with it (no FK constraints exist).
    // AD-20: `models_sync_provider_id` must not keep pointing at the deleted provider;
    // clearing it happens in the same transaction as the delete.
    const { modelsRemoved } = ctx.repo.transaction(() => {
      const removed = ctx.repo.deleteProviderWithModels(id);
      if (ctx.repo.getSetting(SETTING_MODELS_SYNC_PROVIDER_ID) === id) {
        // The settings table has no delete helper; the empty value reads as `null` in
        // every admin view (`GET /admin/api/models`, `/settings`, `/bootstrap`).
        ctx.repo.setSetting(SETTING_MODELS_SYNC_PROVIDER_ID, '');
      }
      return removed;
    });
    audit(ctx, 'provider.delete', id, `${current.name} modelsRemoved=${modelsRemoved}`, request);
    return { ok: true, modelsRemoved };
  });

  // Test before save — no persisted state required. `id` lets the dashboard probe
  // a draft `baseUrl` against the stored key when no `apiKey` was retyped (WEB-12).
  scope.post('/providers/test', async (request) => {
    const body = jsonBody(request);
    const baseUrl = httpBaseUrl(body.baseUrl);
    assertPublicProviderUrl(baseUrl, ctx.config.providerAllowPrivateHosts);
    let apiKey = asString(body.apiKey);
    if (apiKey) assertApiKey(apiKey);
    if (!apiKey) {
      const id = asString(body.id);
      if (!id) fail(400, 'invalid_request', 'apiKey is required');
      const stored = ctx.repo.getProvider(id);
      if (!stored) throw new HttpError(404, 'provider_not_found', `Provider "${id}" not found`);
      // AD-04: reusing the stored key is only safe for the origin it was saved for;
      // otherwise this endpoint would exfiltrate a provider credential to any host.
      const draftOrigin = originOf(baseUrl);
      if (draftOrigin === null || draftOrigin !== originOf(stored.baseUrl)) {
        fail(
          400,
          'api_key_required',
          'apiKey is required when the baseUrl origin differs from the stored provider',
        );
      }
      apiKey = asString(stored.apiKey);
      if (!apiKey) fail(400, 'invalid_request', 'apiKey is required');
    }
    // P06: a draft probe honors `upstream_response_max_bytes` (8 MiB default) like the
    // stored-provider test/sync path, instead of always buffering the full probe default.
    const probe = await probeProvider({ baseUrl, apiKey }, undefined, probeMaxBytes(ctx));
    if (probe.detail !== null) ctx.logger?.warn?.({ baseUrl, detail: probe.detail }, 'provider draft test failed');
    return {
      ok: probe.ok,
      status: probe.status,
      latencyMs: probe.latencyMs,
      models: probe.models.length,
      error: probe.error || null,
    };
  });

  scope.post('/providers/:id/test', async (request) => {
    const id = (request.params as { id: string }).id;
    const provider = loadProvider(ctx, id);
    // Rows created before the SSRF guard existed are re-checked here.
    assertPublicProviderUrl(provider.baseUrl, ctx.config.providerAllowPrivateHosts);
    const probe = await probeAndRecord(ctx, provider, {
      cooldownMs: cooldownMs(ctx),
      log: (detail, failed) => logProbeFailure(ctx, provider.id, detail, failed.status),
    });
    if (probe.ok) recordProbeSuccess(ctx, provider.id, probe.latencyMs, probe.status);
    audit(
      ctx,
      'provider.test',
      provider.id,
      probe.ok
        ? `ok models=${probe.models.length} latencyMs=${probe.latencyMs}`
        : `failed status=${probe.status} error=${probe.error ?? ''}`,
      request,
    );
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
      // The SSRF guard fails with a 400; only upstream failures become a 502.
      if (error instanceof HttpError) throw error;
      ctx.logger?.warn?.(
        { providerId: provider.id, detail: error instanceof Error ? error.message : String(error) },
        'provider model sync failed',
      );
      throw new HttpError(502, 'sync_failed', syncFailureMessage(provider.name));
    }
    // AD-16: an unrecognized upstream catalog is a warning, not a success — never
    // record it as a healthy provider round-trip.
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
      'provider.sync',
      provider.id,
      result.warning !== undefined
        ? `warning=${result.warning}`
        : `added=${result.added} updated=${result.updated} removed=${result.removed} total=${result.total}`,
      request,
    );
    return result;
  });
}
