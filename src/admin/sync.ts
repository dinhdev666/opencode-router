/**
 * Provider model discovery/synchronisation shared by the admin routes and the
 * background scheduler.
 */
import type { AppContext } from '../core/context.js';
import type { ProviderRow } from '../types.js';
import { upstreamErrorFrom } from '../util/errors.js';
import { extractModels, type NormalizedModel } from '../util/models.js';
import { readJsonBody, upstreamFetch } from '../util/upstream.js';

export const SYNC_TIMEOUT_MS = 20_000;

export const SETTING_MODELS_SYNCED_AT = 'models_synced_at';
export const SETTING_MODELS_SYNC_PROVIDER_ID = 'models_sync_provider_id';

export interface ProviderCredentials {
  baseUrl: string;
  apiKey: string;
}

export interface ProviderProbe {
  ok: boolean;
  /** Upstream HTTP status, or 0 for network/timeout failures. */
  status: number;
  latencyMs: number;
  models: NormalizedModel[];
  error: string | null;
}

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  total: number;
  providerId: string;
  syncedAt: number;
  /** Extra: upstream `/models` round-trip measured for this sync. */
  latencyMs: number;
}

function errorMessageFrom(status: number, body: string, baseUrl: string): string {
  const parsed = upstreamErrorFrom(status, body, baseUrl);
  return parsed.message;
}

/** GETs `{baseUrl}/models` and reports success, latency and parsed models. */
export async function probeProvider(
  credentials: ProviderCredentials,
  timeoutMs = SYNC_TIMEOUT_MS,
): Promise<ProviderProbe> {
  const started = Date.now();
  try {
    const response = await upstreamFetch({
      baseUrl: credentials.baseUrl,
      apiKey: credentials.apiKey,
      path: '/models',
      method: 'GET',
      timeoutMs,
    });
    const latencyMs = Date.now() - started;
    if (!response.ok) {
      let body = '';
      try {
        body = await response.response.text();
      } catch {
        body = '';
      }
      return {
        ok: false,
        status: response.status,
        latencyMs,
        models: [],
        error: errorMessageFrom(response.status, body, credentials.baseUrl),
      };
    }
    const payload = await readJsonBody(response.response);
    return { ok: true, status: response.status, latencyMs, models: extractModels(payload), error: null };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      models: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Upserts every upstream model with `source='sync'` and removes sync rows that
 * this provider no longer reports. Manual rows are never modified or deleted.
 */
export async function syncProviderModels(ctx: AppContext, provider: ProviderRow): Promise<SyncResult> {
  const probe = await probeProvider({ baseUrl: provider.baseUrl, apiKey: provider.apiKey });
  if (!probe.ok) {
    const suffix = probe.status > 0 ? ` (HTTP ${probe.status})` : '';
    throw new Error(`Failed to fetch models from provider "${provider.name}"${suffix}: ${probe.error ?? 'unknown error'}`);
  }

  const existing = ctx.repo.listModels();
  const byId = new Map(existing.map((model) => [model.id, model]));
  const upstreamIds = new Set<string>();
  let added = 0;
  let updated = 0;

  for (const model of probe.models) {
    upstreamIds.add(model.id);
    const current = byId.get(model.id);
    if (current && current.source === 'manual') continue;
    const result = ctx.repo.upsertModel({
      id: model.id,
      name: model.name,
      providerId: provider.id,
      contextLength: model.contextLength,
      maxOutputTokens: model.maxOutputTokens,
      capabilities: model.capabilities,
      reasoning: model.reasoning,
      source: 'sync',
    });
    if (result.created) added += 1;
    else updated += 1;
  }

  let removed = 0;
  for (const row of existing) {
    if (row.source !== 'sync') continue;
    if (row.providerId !== provider.id) continue;
    if (upstreamIds.has(row.id)) continue;
    if (ctx.repo.deleteModel(row.id)) removed += 1;
  }

  const syncedAt = Date.now();
  ctx.repo.setSetting(SETTING_MODELS_SYNCED_AT, String(syncedAt));
  ctx.repo.setSetting(SETTING_MODELS_SYNC_PROVIDER_ID, provider.id);

  return {
    added,
    updated,
    removed,
    total: probe.models.length,
    providerId: provider.id,
    syncedAt,
    latencyMs: probe.latencyMs,
  };
}
