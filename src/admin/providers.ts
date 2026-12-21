/**
 * `/admin/api/providers` — CRUD, connection test (saved and before-save) and
 * per-provider model sync. Raw provider keys never leave this module.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import { SETTING_MODELS_SYNC_PROVIDER_ID } from '../db/repos.js';
import type { ProviderRow } from '../types.js';
import {
  ERROR_BODY_MAX_BYTES,
  readJsonBody,
  readTruncatedText,
  redactUrl,
  upstreamFetch,
} from '../util/upstream.js';
import { upstreamErrorFrom } from '../util/errors.js';
import { bumpConfigGeneration } from './config-generation.js';
import {
  ADMIN_ROUTE_LIMITS,
  HttpError,
  asBool,
  asString,
  assertApiKey,
  assertPublicProviderUrlResolved,
  audit,
  fail,
  httpBaseUrl,
  jsonBody,
  maskApiKey,
  priorityFrom,
  providerIdFrom,
  providerNameFrom,
  modelAliasesFrom,
  providerConcurrencyFrom,
  providerHeadersFrom,
  providerWeightFrom,
} from './util.js';
import {
  probeAndRecord,
  probeMaxBytes,
  probeProvider,
  recordProbeSuccess,
  runProviderSyncRoute,
} from './sync.js';

interface ProviderView {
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
  headerNames: string[];
  modelAliases: Record<string, string>;
  maxConcurrency: number;
  weight: number;
}

function providerView(provider: ProviderRow): ProviderView {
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
    headerNames: Object.keys(provider.headers),
    modelAliases: provider.modelAliases,
    maxConcurrency: provider.maxConcurrency,
    weight: provider.weight,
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

async function testGeneration(
  ctx: AppContext,
  provider: Pick<ProviderRow, 'id' | 'name' | 'baseUrl' | 'apiKey'>,
  model: string,
  persist: boolean,
): Promise<{ ok: boolean; status: number; latencyMs: number; error: string | null; kind: string }> {
  const started = Date.now();
  let response: Awaited<ReturnType<typeof upstreamFetch>> | null = null;
  try {
    response = await upstreamFetch({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      path: '/chat/completions',
      body: {
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      },
      timeoutMs: 20_000,
      userAgent: ctx.repo.getSetting('upstream_user_agent') ?? undefined,
    });
    const latencyMs = Date.now() - started;
    if (response.ok) {
      const payload = await readJsonBody(response.response, probeMaxBytes(ctx)).catch(() => null);
      if (payload === null || typeof payload !== 'object') {
        if (persist) ctx.repo.recordProviderFailure(provider.id, response.status, 'invalid model-test response', cooldownMs(ctx));
        return { ok: false, status: response.status, latencyMs, error: 'Invalid model-test response', kind: 'provider_error' };
      }
      if (persist) recordProbeSuccess(ctx, provider.id, latencyMs, response.status);
      return { ok: true, status: response.status, latencyMs, error: null, kind: 'ok' };
    }
    const text = await readTruncatedText(response.response, ERROR_BODY_MAX_BYTES).catch(() => '');
    const mapped = upstreamErrorFrom(response.status, text, provider.name, [provider.apiKey]);
    const modelLevel = response.status >= 400 && response.status < 500 && response.status !== 429;
    if (!modelLevel && persist) {
      ctx.repo.recordProviderFailure(provider.id, response.status, mapped.message, cooldownMs(ctx));
    }
    return {
      ok: false,
      status: response.status,
      latencyMs,
      error: mapped.message,
      kind: modelLevel ? 'model_error' : 'provider_error',
    };
  } catch (error) {
    const latencyMs = Date.now() - started;
    const message = error instanceof Error ? error.message : String(error);
    if (persist) ctx.repo.recordProviderFailure(provider.id, null, message, cooldownMs(ctx));
    return { ok: false, status: 0, latencyMs, error: message, kind: 'provider_error' };
  } finally {
    response?.dispose();
  }
}

export function registerProviderRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/providers', async () => ({
    providers: ctx.repo.listProviders().map(providerView),
  }));

  scope.post('/providers', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const body = jsonBody(request);
    // A9: the same validators the snapshot import runs, so every route-accepted row
    // is guaranteed to re-import (and no import path is more permissive).
    const name = providerNameFrom(body.name);
    const baseUrl = httpBaseUrl(body.baseUrl);
    await assertPublicProviderUrlResolved(baseUrl, ctx.config.providerAllowPrivateHosts);
    const apiKey = asString(body.apiKey);
    if (!apiKey) fail(400, 'invalid_request', 'apiKey is required');
    // AD-13: reject control/non-ASCII/over-long keys before they reach `fetch`, whose
    // thrown message would otherwise echo the raw key.
    assertApiKey(apiKey);
    const enabled = body.enabled === undefined ? true : asBool(body.enabled);
    if (enabled === null) fail(400, 'invalid_request', 'enabled must be true or false');
    const priority = body.priority === undefined ? 100 : priorityFrom(body.priority);
    const headers = providerHeadersFrom(body.headers) ?? {};
    const modelAliases = modelAliasesFrom(body.modelAliases) ?? {};
    const maxConcurrency = providerConcurrencyFrom(body.maxConcurrency) ?? 0;
    const weight = providerWeightFrom(body.weight) ?? 1;
    // Optional: an absent/blank id keeps the repository-generated uuid.
    const rawId = asString(body.id);
    const id = rawId === null ? undefined : providerIdFrom(rawId);
    if (id && ctx.repo.getProvider(id)) {
      throw new HttpError(409, 'provider_exists', `Provider "${id}" already exists`);
    }
    const provider = ctx.repo.createProvider({
      id,
      name,
      baseUrl,
      apiKey,
      enabled,
      priority,
      headers,
      modelAliases,
      maxConcurrency,
      weight,
    });
    // B-30: the stored baseUrl may carry a query-string token; audits/logs only get the
    // redacted origin+path form.
    audit(ctx, 'provider.create', provider.id, `${provider.name} ${redactUrl(provider.baseUrl)}`, request);
    return { provider: providerView(provider) };
  });

  scope.patch('/providers/:id', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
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
      await assertPublicProviderUrlResolved(patch.baseUrl, ctx.config.providerAllowPrivateHosts);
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
    if (body.headers !== undefined) {
      patch.headers = providerHeadersFrom(body.headers) ?? {};
      changed.push('headers');
    }
    if (body.modelAliases !== undefined) {
      patch.modelAliases = modelAliasesFrom(body.modelAliases) ?? {};
      changed.push('modelAliases');
    }
    if (body.maxConcurrency !== undefined) {
      patch.maxConcurrency = providerConcurrencyFrom(body.maxConcurrency) ?? 0;
      changed.push('maxConcurrency');
    }
    if (body.weight !== undefined) {
      patch.weight = providerWeightFrom(body.weight) ?? 1;
      changed.push('weight');
    }
    if (changed.length === 0) fail(400, 'invalid_request', 'No supported fields to update');
    // AD-07: a replaced URL/key or a re-enabled provider must not stay skipped by
    // rotation because of a cooldown recorded against the old configuration.
    if (changed.some((field) => ['baseUrl', 'apiKey', 'enabled', 'headers', 'modelAliases'].includes(field))) {
      patch.status = 'unknown';
      patch.cooldownUntil = null;
      // Invalidates an in-flight probe/sync started with the previous connection. The
      // sync path re-checks this generation inside its write transaction.
      bumpConfigGeneration();
    }
    const updated = ctx.repo.updateProvider(id, patch);
    if (!updated) throw new HttpError(404, 'provider_not_found', `Provider "${id}" not found`);
    const baseUrlAudit =
      changed.includes('baseUrl') && patch.baseUrl !== undefined ? ` baseUrl=${redactUrl(patch.baseUrl)}` : '';
    audit(
      ctx,
      'provider.update',
      id,
      `fields=${changed.join(',')} previous=${current.name}${baseUrlAudit}`,
      request,
    );
    return { provider: providerView(updated) };
  });

  scope.delete('/providers/:id', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const id = (request.params as { id: string }).id;
    const current = loadProvider(ctx, id);
    // B-13: invalidate any in-flight model sync before the row disappears, so a probe
    // that resolves later cannot recreate its models or the sync-provider setting.
    bumpConfigGeneration();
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
  scope.post('/providers/test', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const body = jsonBody(request);
    const baseUrl = httpBaseUrl(body.baseUrl);
    await assertPublicProviderUrlResolved(baseUrl, ctx.config.providerAllowPrivateHosts);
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
    if (probe.detail !== null) {
      ctx.logger?.warn?.(
        { baseUrl: redactUrl(baseUrl), detail: probe.detail },
        'provider draft test failed',
      );
    }
    return {
      ok: probe.ok,
      status: probe.status,
      latencyMs: probe.latencyMs,
      models: probe.models.length,
      error: probe.error || null,
    };
  });

  scope.post('/providers/:id/test', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const id = (request.params as { id: string }).id;
    const provider = loadProvider(ctx, id);
    // Rows created before the SSRF guard existed are re-checked here.
    await assertPublicProviderUrlResolved(provider.baseUrl, ctx.config.providerAllowPrivateHosts);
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

  scope.post('/providers/:id/test-model', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const id = (request.params as { id: string }).id;
    const model = asString(jsonBody(request).model);
    if (!model) fail(400, 'invalid_request', 'model is required');
    const provider = loadProvider(ctx, id);
    await assertPublicProviderUrlResolved(provider.baseUrl, ctx.config.providerAllowPrivateHosts);
    const result = await testGeneration(ctx, provider, model, true);
    audit(ctx, 'provider.test_model', provider.id, `model=${model} ok=${result.ok} status=${result.status}`, request);
    return result;
  });

  scope.post('/providers/test-model', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const body = jsonBody(request);
    const model = asString(body.model);
    if (!model) fail(400, 'invalid_request', 'model is required');
    const baseUrl = httpBaseUrl(body.baseUrl);
    await assertPublicProviderUrlResolved(baseUrl, ctx.config.providerAllowPrivateHosts);
    let apiKey = asString(body.apiKey);
    if (apiKey) assertApiKey(apiKey);
    if (!apiKey) {
      const id = asString(body.id);
      if (!id) fail(400, 'invalid_request', 'apiKey is required');
      const stored = ctx.repo.getProvider(id);
      if (!stored) throw new HttpError(404, 'provider_not_found', `Provider "${id}" not found`);
      if (originOf(baseUrl) !== originOf(stored.baseUrl)) {
        fail(400, 'api_key_required', 'apiKey is required when the baseUrl origin differs from the stored provider');
      }
      apiKey = asString(stored.apiKey);
      if (!apiKey) fail(400, 'invalid_request', 'apiKey is required');
    }
    return testGeneration(ctx, { id: '', name: 'draft', baseUrl, apiKey }, model, false);
  });

  scope.post('/providers/:id/sync-models', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const id = (request.params as { id: string }).id;
    const provider = loadProvider(ctx, id);
    return runProviderSyncRoute(ctx, provider, request, {
      auditAction: 'provider.sync',
      logMessage: 'provider model sync failed',
    });
  });
}
