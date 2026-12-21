/**
 * Provider model discovery/synchronisation shared by the admin routes and the
 * background scheduler.
 */
import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ProviderRow } from '../types.js';
import { SETTING_MODELS_SYNCED_AT, SETTING_MODELS_SYNC_PROVIDER_ID } from '../db/repos.js';
import { upstreamErrorFrom } from '../util/errors.js';
import { extractModels, type NormalizedModel } from '../util/models.js';
import {
  ERROR_BODY_MAX_BYTES,
  redactUrl,
  readJsonBody,
  readTruncatedText,
  upstreamFetch,
} from '../util/upstream.js';
import { HttpError, assertPublicProviderUrlResolved, audit } from './util.js';
import { currentConfigGeneration } from './config-generation.js';

const SYNC_TIMEOUT_MS = 20_000;

/**
 * A4: the admin probe buffers `GET /models`, so it needs the same kind of cap the
 * gateway applies to buffered upstream bodies. A zero `upstream_response_max_bytes`
 * means "unlimited" for proxying, but an admin probe always keeps a finite bound.
 */
export const DEFAULT_PROBE_MAX_BYTES = 8 * 1024 * 1024;

/** Effective probe body cap: the configured upstream cap when set, else 8 MiB. */
function probeBodyMaxBytes(configured: number | null | undefined): number {
  return typeof configured === 'number' && Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_PROBE_MAX_BYTES;
}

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
  /**
   * AD-16: true when the 2xx body contained a recognizable model array, even an
   * empty one. `false` means `{}`/HTML/`{data:null}` and must not prune the catalog.
   */
  catalogLocated: boolean;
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
  /**
   * AD-16: present when the upstream answered 2xx without a recognizable model
   * list. The catalog is left untouched and `models_synced_at` is not advanced.
   */
  warning?: string;
}

/** Client-safe warning for an upstream 2xx body that is not a model list. */
const UNRECOGNIZED_CATALOG_WARNING =
  'Upstream returned no recognizable model list; the synced catalog was left unchanged';

/**
 * AD-16: separates "explicit empty catalog" (prune as usual) from "unrecognized
 * payload" (`{}`, HTML, `{data:null}`), which must never wipe synced rows.
 */
function locateModels(payload: unknown): { models: NormalizedModel[]; located: boolean } {
  const fromList = (list: unknown[]): { models: NormalizedModel[]; located: boolean } => {
    const models = extractModels(list);
    // An explicitly empty array is a legitimate empty catalog. A non-empty array whose
    // entries all failed normalization is a malformed catalog and must not prune rows.
    return { models, located: list.length === 0 || models.length > 0 };
  };
  if (Array.isArray(payload)) return fromList(payload);
  if (payload !== null && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.data) || Array.isArray(record.models)) {
      return fromList((record.data ?? record.models) as unknown[]);
    }
  }
  return { models: extractModels(payload), located: false };
}

/** Client-facing probe failure message — deliberately generic (no body echo). */
function probeFailureMessage(status: number): string {
  return status > 0 ? `Upstream request failed (HTTP ${status})` : 'Upstream request failed';
}

/** Client-facing sync failure message — same policy as `probeFailureMessage`. */
function syncFailureMessage(providerName: string): string {
  return `Upstream request failed while syncing models for provider "${providerName}"`;
}

/**
 * Runs the shared `sync-models` route body for one provider: maps an upstream failure to
 * the client-safe 502, records a healthy round-trip (unless the catalog was
 * unrecognized) and writes the audit row. `POST /admin/api/providers/:id/sync-models` and
 * `POST /admin/api/models/sync` differ only in the audit action and the log message.
 */
export async function runProviderSyncRoute(
  ctx: AppContext,
  provider: ProviderRow,
  request: FastifyRequest,
  options: { auditAction: string; logMessage: string },
): Promise<SyncResult> {
  let result: SyncResult;
  try {
    result = await syncProviderModels(ctx, provider);
  } catch (error) {
    // The SSRF guard fails with a 400; only upstream failures become a 502.
    if (error instanceof HttpError) throw error;
    ctx.logger?.warn?.(
      { providerId: provider.id, detail: error instanceof Error ? error.message : String(error) },
      options.logMessage,
    );
    throw new HttpError(502, 'sync_failed', syncFailureMessage(provider.name));
  }
  // AD-16: an unrecognized upstream catalog is a warning, not a success — never
  // record it as a healthy provider round-trip.
  if (result.warning === undefined) {
    recordProbeSuccess(ctx, provider.id, result.latencyMs, 200);
  }
  audit(
    ctx,
    options.auditAction,
    provider.id,
    result.warning !== undefined
      ? `warning=${result.warning}`
      : `added=${result.added} updated=${result.updated} removed=${result.removed} total=${result.total}`,
    request,
  );
  return result;
}

/** Detailed upstream error text; kept for logs only, never sent to clients. */
function errorMessageFrom(status: number, body: string, baseUrl: string, secrets: readonly string[] = []): string {
  // B-30: a provider URL with a query-string token must not reach server logs through
  // the default upstream error text.
  return upstreamErrorFrom(status, body, redactUrl(baseUrl), secrets).message;
}

/** GETs `{baseUrl}/models` and reports success, latency and parsed models. */
export async function probeProvider(
  credentials: ProviderCredentials,
  timeoutMs = SYNC_TIMEOUT_MS,
  maxBytes = DEFAULT_PROBE_MAX_BYTES,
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
    // AD-15: the body read can throw (aborted socket, bad encoding); `dispose()` must
    // still run so the abort/timeout machinery is released instead of leaking.
    try {
      const latencyMs = Date.now() - started;
      if (!response.ok) {
        // P06: the failure body is only a server-side log excerpt, so it goes through the
        // same capped read as the success path: `upstream_response_max_bytes` when the
        // operator set one, never above the 256 KiB error-body ceiling. An unbounded
        // `response.text()` let a misbehaving provider exhaust memory from the scheduler.
        let body = '';
        try {
          body = await readTruncatedText(
            response.response,
            Math.min(probeBodyMaxBytes(maxBytes), ERROR_BODY_MAX_BYTES),
          );
        } catch {
          body = '';
        }
        return {
          ok: false,
          status: response.status,
          latencyMs,
          models: [],
          catalogLocated: false,
          error: probeFailureMessage(response.status),
          detail: errorMessageFrom(response.status, body, credentials.baseUrl, [credentials.apiKey]),
        };
      }
      const payload = await readJsonBody(response.response, maxBytes);
      const located = locateModels(payload);
      return {
        ok: true,
        status: response.status,
        latencyMs,
        models: located.models,
        catalogLocated: located.located,
        error: '',
        detail: null,
      };
    } finally {
      response.dispose();
    }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      models: [],
      catalogLocated: false,
      error: probeFailureMessage(0),
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Mirrors `Repo.recordProviderFailure` for the emitted SSE state: retryable /
 * rate-limit statuses cool the provider down, everything else is a hard error.
 */
function failureState(status: number): 'cooldown' | 'error' {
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
  if (ctx.repo.recordProviderSuccess(providerId, latencyMs)) {
    ctx.events.emitProvider({ providerId, state: 'ok', status, message: null, ts: Date.now() });
  }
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
 * A11: the configured upstream body cap, or the probe default when it is "unlimited".
 * Exported so `POST /admin/api/providers/test` honors `upstream_response_max_bytes` for a
 * draft probe exactly like the stored-provider test/sync path (P06).
 */
export function probeMaxBytes(ctx: AppContext): number {
  return probeBodyMaxBytes(ctx.repo.getInt('upstream_response_max_bytes', 0));
}

/**
 * A11: a failed catalog probe already persisted its counters/cooldown, so the caller
 * must not record (or log) the same failure again. Carrying the measured numbers in
 * the error lets `syncAllEnabledProviders` report the real latency and log once.
 */
class SyncProbeFailure extends Error {
  readonly providerId: string;
  /** Upstream HTTP status, or 0 for a network/timeout failure. */
  readonly status: number;
  readonly latencyMs: number;
  /** Server-side upstream detail; never returned to clients. */
  readonly detail: string | null;
  /** True when `syncProviderModels` already persisted the failure. */
  readonly recorded: boolean;

  constructor(probe: ProviderProbe, providerId: string, providerName: string, recorded = true) {
    super(syncFailureMessage(providerName));
    this.name = 'SyncProbeFailure';
    this.providerId = providerId;
    this.status = probe.status;
    this.latencyMs = probe.latencyMs;
    this.detail = probe.detail;
    this.recorded = recorded;
  }
}

/**
 * B-13: the probe round-trip outlived the provider/catalog it was started for (delete
 * or snapshot import). No catalog row or sync setting was written; the route reports a
 * deterministic 409 instead of a misleading success.
 */
export class ConfigChangedError extends HttpError {
  constructor() {
    super(
      409,
      'config_changed',
      'Provider configuration changed while syncing models; nothing was written',
    );
    this.name = 'ConfigChangedError';
  }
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
    /** Override the probe body cap (defaults to `upstream_response_max_bytes`). */
    maxBytes?: number;
  },
): Promise<ProviderProbe> {
  // AD-03: the scheduler probes stored rows directly, so the SSRF guard lives on the
  // shared path instead of only on the routes.
  await assertPublicProviderUrlResolved(provider.baseUrl, ctx.config.providerAllowPrivateHosts);
  const probe = await probeProvider(
    { baseUrl: provider.baseUrl, apiKey: provider.apiKey },
    options.timeoutMs,
    options.maxBytes ?? probeMaxBytes(ctx),
  );
  if (probe.ok) return probe;
  const current = ctx.repo.getProvider(provider.id);
  if (
    !current ||
    current.baseUrl !== provider.baseUrl ||
    current.apiKey !== provider.apiKey ||
    current.enabled !== provider.enabled
  ) {
    // The operator changed/deleted this provider while the probe was in flight; its
    // outcome belongs to the old connection and must not cool or mark the new one.
    return probe;
  }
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
async function syncProviderModels(ctx: AppContext, provider: ProviderRow): Promise<SyncResult> {
  // AD-03: sync reaches the network exactly like a probe, so the SSRF guard applies
  // here too (a legacy row may predate the guard, the scheduler calls this directly).
  await assertPublicProviderUrlResolved(provider.baseUrl, ctx.config.providerAllowPrivateHosts);

  // B-13: capture the catalog generation before the awaited probe. Both the provider
  // row and this token are re-checked inside the write transaction below.
  const generationAtStart = currentConfigGeneration();
  const configChanged = (): boolean =>
    currentConfigGeneration() !== generationAtStart || ctx.repo.getProvider(provider.id) === null;

  const probe = await probeProvider(
    { baseUrl: provider.baseUrl, apiKey: provider.apiKey },
    SYNC_TIMEOUT_MS,
    probeMaxBytes(ctx),
  );
  if (!probe.ok) {
    if (configChanged()) throw new ConfigChangedError();
    ctx.logger?.warn?.(
      { providerId: provider.id, status: probe.status, detail: probe.detail },
      'provider model sync probe failed',
    );
    // Both sync entry points need the failure persisted, so record it here once.
    const configured = ctx.repo.getInt('provider_cooldown_ms', 60_000);
    recordProbeFailure(ctx, provider.id, probe, Math.max(0, Number.isFinite(configured) ? configured : 60_000));
    // A11: carry the measured status/latency so the multi-provider caller does not
    // log or persist the same failure a second time.
    throw new SyncProbeFailure(probe, provider.id, provider.name);
  }

  if (configChanged()) throw new ConfigChangedError();
  if (!probe.catalogLocated) {
    // AD-16: a 2xx without a model array (`{}`, HTML, `{data:null}`) is a failed sync,
    // not an empty catalog: keep every row and leave `models_synced_at` untouched.
    ctx.logger?.warn?.(
      { providerId: provider.id, status: probe.status, detail: probe.detail },
      'provider model sync returned an unrecognized catalog',
    );
    return {
      added: 0,
      updated: 0,
      removed: 0,
      total: 0,
      providerId: provider.id,
      syncedAt: Date.now(),
      latencyMs: probe.latencyMs,
      warning: UNRECOGNIZED_CATALOG_WARNING,
    };
  }

  const syncedAt = Date.now();
  // OPT-10: the caller already holds the row snapshot, so each upsert skips its own
  // `getModel`; the whole write set is one transaction (no partially synced catalog).
  const counts = ctx.repo.transaction(() => {
    // Re-check inside the synchronous transaction: a delete/import that completed
    // during the probe must win, and a deleted provider must never gain ghost models.
    if (configChanged()) throw new ConfigChangedError();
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

/* ------------------------------------------------------ multi-provider sync (AD-17) */

/** Per-provider outcome of `syncAllEnabledProviders`. */
interface ProviderSyncOutcome {
  providerId: string;
  providerName: string;
  ok: boolean;
  /** Set when the upstream answered 2xx without a recognizable model list. */
  warning: string | null;
  /** Client-safe failure message; the upstream detail stays in the server log. */
  error: string | null;
  added: number;
  updated: number;
  removed: number;
  total: number;
  latencyMs: number;
}

export interface SyncAllResult extends SyncResult {
  /** Additive per-provider report; one entry per enabled provider, in list order. */
  providers: ProviderSyncOutcome[];
}

/** Two concurrent upstream round-trips keep a big catalog calm without serializing it. */
const SYNC_ALL_CONCURRENCY = 2;

/**
 * AD-17: `runModelSync`/`maybeSync` used to sync only the first enabled provider, so
 * multi-provider deployments kept stale catalogs for every other one. Each provider
 * is synced with the same single-provider path (one transaction each) and a failure
 * for one provider never aborts the others.
 */
export async function syncAllEnabledProviders(
  ctx: AppContext,
  options: { concurrency?: number } = {},
): Promise<SyncAllResult> {
  const generationAtStart = currentConfigGeneration();
  const providers = ctx.repo.listProviders().filter((provider) => provider.enabled);
  const concurrency = Math.max(
    1,
    Math.min(options.concurrency ?? SYNC_ALL_CONCURRENCY, providers.length || 1),
  );
  const outcomes: ProviderSyncOutcome[] = [];
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < providers.length) {
      const index = cursor;
      cursor += 1;
      const provider = providers[index]!;
      try {
        const result = await syncProviderModels(ctx, provider);
        outcomes[index] = {
          providerId: provider.id,
          providerName: provider.name,
          ok: result.warning === undefined,
          warning: result.warning ?? null,
          error: null,
          added: result.added,
          updated: result.updated,
          removed: result.removed,
          total: result.total,
          latencyMs: result.latencyMs,
        };
        // Parity with the single-provider sync route: a healthy round-trip refreshes
        // the provider's health counters, and an unrecognized catalog does not.
        if (result.warning === undefined) {
          recordProbeSuccess(ctx, provider.id, result.latencyMs, 200);
        }
      } catch (error) {
        // The SSRF guard raises an authored HttpError (client-safe); every other
        // failure is reported with the generic sync message.
        const message = error instanceof HttpError ? error.message : syncFailureMessage(provider.name);
        // A11: a `SyncProbeFailure` was already logged with its upstream detail and its
        // counters were already persisted by `syncProviderModels`, so this catch only
        // reports the measured latency instead of logging the same failure twice.
        const probeFailure = error instanceof SyncProbeFailure ? error : null;
        if (probeFailure === null) {
          ctx.logger?.warn?.(
            { providerId: provider.id, detail: error instanceof Error ? error.message : String(error) },
            'provider model sync failed',
          );
        }
        outcomes[index] = {
          providerId: provider.id,
          providerName: provider.name,
          ok: false,
          warning: null,
          error: message,
          added: 0,
          updated: 0,
          removed: 0,
          total: 0,
          latencyMs: probeFailure?.latencyMs ?? 0,
        };
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const succeeded = outcomes.filter((outcome) => outcome.ok);
  const added = outcomes.reduce((sum, outcome) => sum + outcome.added, 0);
  const updated = outcomes.reduce((sum, outcome) => sum + outcome.updated, 0);
  const removed = outcomes.reduce((sum, outcome) => sum + outcome.removed, 0);
  const total = outcomes.reduce((sum, outcome) => sum + outcome.total, 0);
  const syncedAt = Date.now();

  // A single enabled provider keeps the existing `models_sync_provider_id` semantics
  // (written by `syncProviderModels` itself). With several providers no single id is
  // meaningful, so the stamp is refreshed and the provider attribution cleared.
  if (providers.length > 1 && succeeded.length > 0 && currentConfigGeneration() === generationAtStart) {
    ctx.repo.transaction(() => {
      // B-13: an import that landed while the workers ran owns the restored sync stamps.
      if (currentConfigGeneration() !== generationAtStart) return;
      ctx.repo.setSetting(SETTING_MODELS_SYNCED_AT, String(syncedAt));
      ctx.repo.setSetting(SETTING_MODELS_SYNC_PROVIDER_ID, succeeded.length === 1 ? succeeded[0]!.providerId : '');
    });
  }

  return {
    added,
    updated,
    removed,
    total,
    providerId: succeeded.length === 1 ? succeeded[0]!.providerId : '',
    syncedAt,
    latencyMs: outcomes.reduce((max, outcome) => Math.max(max, outcome.latencyMs), 0),
    providers: outcomes,
  };
}
