/**
 * Provider model discovery/synchronisation shared by the admin routes and the
 * background scheduler.
 */
import type { AppContext } from '../core/context.js';
import type { ProviderRow } from '../types.js';
import { upstreamErrorFrom } from '../util/errors.js';
import { extractModels, type NormalizedModel } from '../util/models.js';
import { readJsonBody, upstreamFetch } from '../util/upstream.js';
import { assertPublicProviderUrl } from './util.js';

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
  /** Client-safe failure message ('' on success); never contains the response body. */
  error: string;
  /** Server-side detail (upstream body excerpt); never returned to clients. */
  detail: string | null;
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

/** Client-facing probe failure message — deliberately generic (no body echo). */
export function probeFailureMessage(status: number): string {
  return status > 0 ? `Upstream request failed (HTTP ${status})` : 'Upstream request failed';
}

/** Client-facing sync failure message — same policy as `probeFailureMessage`. */
export function syncFailureMessage(providerName: string): string {
  return `Upstream request failed while syncing models for provider "${providerName}"`;
}

/** Detailed upstream error text; kept for logs only, never sent to clients. */
function errorMessageFrom(status: number, body: string, baseUrl: string): string {
  return upstreamErrorFrom(status, body, baseUrl).message;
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
        response.dispose();
      } catch {
        body = '';
      }
      return {
        ok: false,
        status: response.status,
        latencyMs,
        models: [],
        error: probeFailureMessage(response.status),
        detail: errorMessageFrom(response.status, body, credentials.baseUrl),
      };
    }
    const payload = await readJsonBody(response.response);
    response.dispose();
    return { ok: true, status: response.status, latencyMs, models: extractModels(payload), error: '', detail: null };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      models: [],
      error: probeFailureMessage(0),
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Mirrors `Repo.recordProviderFailure` for the emitted SSE state: retryable /
 * rate-limit statuses cool the provider down, everything else is a hard error.
 */
export function failureState(status: number): 'cooldown' | 'error' {
  return status === 429 || status === 503 || status === 529 || (status >= 500 && status < 600)
    ? 'cooldown'
    : 'error';
}

/**
 * Persists a successful provider probe (`recordProviderSuccess`) and announces it.
 * Shared by the provider test/sync routes so every success is visible over SSE.
 */
export function recordProbeSuccess(
  ctx: AppContext,
  providerId: string,
  latencyMs: number,
  status: number,
): void {
  ctx.repo.recordProviderSuccess(providerId, latencyMs);
  ctx.events.emitProvider({ providerId, state: 'ok', status, message: null, ts: Date.now() });
}

/** Persists a failed probe (counters + cooldown) and announces the new state. */
function recordProbeFailure(ctx: AppContext, providerId: string, probe: ProviderProbe, cooldownMs: number): void {
  ctx.repo.recordProviderFailure(providerId, probe.status || null, probe.error, cooldownMs);
  ctx.events.emitProvider({
    providerId,
    state: failureState(probe.status),
    status: probe.status || null,
    message: probe.error,
    ts: Date.now(),
  });
}

/**
 * Probes a stored provider and persists the outcome (status counters, cooldown
 * and the `provider:update` SSE event) so the dashboard reflects reality.
 *
 * `log` receives the detailed failure (upstream body excerpt) server-side only;
 * the returned `probe.error` is the client-safe message.
 */
export async function probeAndRecord(
  ctx: AppContext,
  provider: ProviderRow,
  options: {
    cooldownMs: number;
    log: (detail: string, probe: ProviderProbe) => void;
    /** Override the probe deadline (recovery probes are cheap). */
    timeoutMs?: number;
  },
): Promise<ProviderProbe> {
  const probe = await probeProvider(
    { baseUrl: provider.baseUrl, apiKey: provider.apiKey },
    options.timeoutMs,
  );
  if (probe.ok) return probe;
  options.log(probe.detail ?? (probe.error || 'unknown error'), probe);
  recordProbeFailure(ctx, provider.id, probe, options.cooldownMs);
  return probe;
}

/**
 * Upserts every upstream model with `source='sync'` and removes sync rows that
 * this provider no longer reports. Manual rows are never modified or deleted.
 *
 * A row already attributed to another provider is treated as "not mine": it is
 * neither re-attributed nor deleted, so two providers reporting the same model id
 * cannot steal it from each other (see SPEC §3 sync semantics).
 */
export async function syncProviderModels(ctx: AppContext, provider: ProviderRow): Promise<SyncResult> {
  // AD-03: sync reaches the network exactly like a probe, so the SSRF guard applies
  // here too (a legacy row may predate the guard, the scheduler calls this directly).
  assertPublicProviderUrl(provider.baseUrl, ctx.config.providerAllowPrivateHosts);

  const probe = await probeProvider({ baseUrl: provider.baseUrl, apiKey: provider.apiKey });
  if (!probe.ok) {
    ctx.logger?.warn?.(
      { providerId: provider.id, status: probe.status, detail: probe.detail },
      'provider model sync probe failed',
    );
    // Both sync entry points need the failure persisted, so record it here once.
    const configured = ctx.repo.getInt('provider_cooldown_ms', 60_000);
    recordProbeFailure(ctx, provider.id, probe, Math.max(0, Number.isFinite(configured) ? configured : 60_000));
    throw new Error(syncFailureMessage(provider.name));
  }

  const syncedAt = Date.now();
  // OPT-10: the caller already holds the row snapshot, so each upsert skips its own
  // `getModel`; the whole write set is one transaction (no partially synced catalog).
  const counts = ctx.repo.transaction(() => {
    const existing = ctx.repo.listModels();
    const byId = new Map(existing.map((model) => [model.id, model]));
    const upstreamIds = new Set<string>();
    let added = 0;
    let updated = 0;
    let removed = 0;

    for (const model of probe.models) {
      upstreamIds.add(model.id);
      const current = byId.get(model.id) ?? null;
      if (current && current.source === 'manual') continue;
      if (current && current.providerId !== null && current.providerId !== provider.id) continue;
      const result = ctx.repo.upsertModel(
        {
          id: model.id,
          name: model.name,
          providerId: provider.id,
          contextLength: model.contextLength,
          maxOutputTokens: model.maxOutputTokens,
          capabilities: model.capabilities,
          reasoning: model.reasoning,
          source: 'sync',
        },
        current,
      );
      byId.set(model.id, result.row);
      if (result.created) added += 1;
      else updated += 1;
    }

    for (const row of existing) {
      if (row.source !== 'sync') continue;
      if (row.providerId !== provider.id) continue;
      if (upstreamIds.has(row.id)) continue;
      if (ctx.repo.deleteModel(row.id)) removed += 1;
    }

    ctx.repo.setSetting(SETTING_MODELS_SYNCED_AT, String(syncedAt));
    ctx.repo.setSetting(SETTING_MODELS_SYNC_PROVIDER_ID, provider.id);
    return { added, updated, removed };
  });

  return {
    ...counts,
    total: probe.models.length,
    providerId: provider.id,
    syncedAt,
    latencyMs: probe.latencyMs,
  };
}
