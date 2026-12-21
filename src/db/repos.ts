import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { hashApiKey, generateApiKey, uuid } from '../util/crypto.js';
import { parseModelCapabilitiesStrict, parseModelReasoningStrict } from '../util/models.js';
import type {
  ApiKeyLimitsInput,
  ApiKeyLimitsPatch,
  ApiKeyRow,
  AttemptRow,
  AuditRow,
  ModelCapabilities,
  ModelReasoning,
  ModelRow,
  ProviderRow,
  ProviderStatus,
  RequestLogRow,
  SessionRow,
  Surface,
} from '../types.js';

type Row = Record<string, unknown>;

const bool = (v: unknown): boolean => v === 1 || v === true;
const num = (v: unknown): number => (typeof v === 'number' ? v : Number(v ?? 0));
const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * C3: `api_keys.allowed_models` is a JSON array written by the admin layer, but a row
 * restored by an older build, hand-edited on disk or holding a truncated value must never
 * throw while the gateway is authenticating: anything that is not a JSON array of strings
 * degrades to "no allowlist" (every model), never to a 500.
 */
function parseAllowedModels(raw: unknown): string[] {
  const parsed = parseJson<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

function parseStringMap(raw: unknown): Record<string, string> {
  const parsed = parseJson<unknown>(raw, {});
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value;
  }
  return out;
}

export const DEFAULT_SETTINGS: Record<string, string> = {
  dashboard_password_hash: '',
  rotation_strategy: 'round-robin',
  max_retries: '3',
  provider_cooldown_ms: '60000',
  request_timeout_ms: '600000',
  request_total_timeout_ms: '900000',
  // Catalog sync is opt-in: the scheduler only syncs when the operator turns it on, and
  // then every three hours by default.
  auto_sync_models: 'false',
  model_sync_interval_ms: '10800000',
  // Minimal logging by default: request logs older than three days are purged on boot
  // and every local midnight (see `src/core/retention.ts`).
  log_retention_days: '3',
  log_max_rows: '0',
  rollup_retention_days: '90',
  audit_retention_days: '90',
  model_allow_unknown: 'false',
  upstream_user_agent: 'opencode-router/1.0',
  stream_idle_timeout_ms: '120000',
  // A-06: `0` means unlimited; any other value caps the buffered upstream
  // response (the gateway reads it with `getInt`).
  upstream_response_max_bytes: '0',
  alert_webhook_url: '',
  alert_webhook_secret: '',
  alert_min_severity: 'warn',
};

/**
 * Bookkeeping keys the admin model-sync path writes outside `DEFAULT_SETTINGS`. They are
 * declared here so the boot-time settings cleanup in `src/core/seed.ts` and the admin
 * routes can share the exact names without importing the admin layer from core.
 */
export const SETTING_MODELS_SYNCED_AT = 'models_synced_at';
export const SETTING_MODELS_SYNC_PROVIDER_ID = 'models_sync_provider_id';

/**
 * P05: every settings key this build understands — the defaults plus the two internal sync
 * keys. A stored row outside this set is a leftover from a dropped feature (the first
 * release seeded `log_store_bodies`): it is deleted at boot and never exported, so a
 * database upgraded from that release can always re-import its own snapshot.
 */
export const KNOWN_SETTING_KEYS: ReadonlySet<string> = new Set([
  ...Object.keys(DEFAULT_SETTINGS),
  SETTING_MODELS_SYNCED_AT,
  SETTING_MODELS_SYNC_PROVIDER_ID,
]);

function ftsTerm(value: string): string {
  return value
    .trim()
    .split(/\s+/)
    .filter((term) => term.length > 0)
    .map((term) => `"${term.replace(/"/g, '""')}"*`)
    .join(' AND ');
}

/** Longest `search` term accepted by `listLogs` (the clause stays a LIKE scan). */
const MAX_LOG_SEARCH_CHARS = 200;

/** Escapes the LIKE metacharacters so a user-supplied `%`/`_`/`\` matches literally. */
const escapeLike = (value: string): string => value.replace(/[\\%_]/g, (match) => `\\${match}`);

/** True for async/generator callbacks whose body would escape the synchronous transaction. */
const isAsyncFunction = (value: unknown): boolean =>
  typeof value === 'function' &&
  ['AsyncFunction', 'AsyncGeneratorFunction', 'GeneratorFunction'].includes(value.constructor?.name);

/** True for any object/function with a `then` method (promise or callable thenable). */
const isThenable = (value: unknown): boolean =>
  value !== null &&
  (typeof value === 'object' || typeof value === 'function') &&
  typeof (value as { then?: unknown }).then === 'function';

/** True for a generator/iterator result returned by a non-async generator callback. */
const isIterator = (value: unknown): boolean =>
  value !== null &&
  typeof value === 'object' &&
  typeof (value as { next?: unknown }).next === 'function' &&
  typeof (value as { [Symbol.iterator]?: unknown })[Symbol.iterator] === 'function';

/**
 * A20: the re-entrancy guard only works while a transaction body stays synchronous
 * (`node:sqlite` is synchronous). An `async` body would yield with `txDepth > 0`, so a
 * concurrent request could join the half-finished transaction or SQLite would reject a
 * nested `BEGIN`; reject it explicitly instead of failing silently later.
 */
const ASYNC_TRANSACTION_ERROR =
  'Repo.transaction() requires a synchronous body: an async callback would leave the transaction open across ticks and let a concurrent operation join it';

/** Everything `restoreSnapshot` writes back: settings plus the three configuration tables. */
export interface SnapshotData {
  settings: Record<string, string>;
  providers: ProviderRow[];
  models: ModelRow[];
  apiKeys: ApiKeyRow[];
}

export interface SnapshotCounts {
  settings: number;
  providers: number;
  models: number;
  apiKeys: number;
}

export interface LogQuery {
  limit?: number;
  offset?: number;
  surface?: Surface | null;
  model?: string | null;
  providerId?: string | null;
  keyId?: string | null;
  ok?: boolean | null;
  stream?: boolean | null;
  search?: string | null;
  since?: number | null;
  until?: number | null;
}

/** F-03: bounded audit-log query shared by the admin listing and export routes. */
export interface AuditQuery {
  action?: string | null;
  actor?: string | null;
  since?: number | null;
  until?: number | null;
  limit?: number;
  offset?: number;
}

export interface StatsOverview {
  windowMs: number;
  totals: {
    requests: number;
    ok: number;
    errors: number;
    successRate: number;
    streaming: number;
    tokensIn: number;
    tokensOut: number;
    tokensTotal: number;
    reasoningTokens: number;
    cachedTokens: number;
    avgLatencyMs: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    avgTtfbMs: number;
  };
  activeRequests: number;
  /** Exact counts for the trailing 60s, independent of the series bucket size. */
  requestsLast60s: number;
  errorsLast60s: number;
  series: Array<{ t: number; requests: number; errors: number; tokens: number }>;
  byModel: Array<{ model: string; requests: number; tokens: number; errors: number; avgLatencyMs: number }>;
  byProvider: Array<{ providerId: string; providerName: string; requests: number; errors: number; avgLatencyMs: number }>;
  bySurface: Array<{ surface: string; requests: number; errors: number }>;
  byKey: Array<{ keyId: string; keyName: string; requests: number; tokens: number }>;
  byStatus: Array<{ status: number; requests: number }>;
  recentErrors: Array<{ ts: number; model: string | null; providerName: string | null; status: number; errorCode: string | null; errorMessage: string | null }>;
}

/** Fallbacks used when a model row is written without explicit capabilities. */
const DEFAULT_MODEL_CAPABILITIES: ModelCapabilities = { tools: true, input: ['text'], output: ['text'], temperature: true };
const DEFAULT_MODEL_REASONING: ModelReasoning = { supported: false, efforts: [], defaultEffort: null };

export class Repo {
  /** OPT-01: `node:sqlite` re-prepares on every `prepare()`; the gateway hot path prepares the same SQL per request. */
  private readonly statements = new Map<string, StatementSync>();
  private txDepth = 0;
  private readonly logFts: boolean;

  constructor(private readonly db: DatabaseSync) {
    try {
      this.logFts =
        this.db
          .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'request_logs_fts'")
          .get() !== undefined;
    } catch {
      this.logFts = false;
    }
  }

  /** Cached `prepare` — one `StatementSync` per distinct SQL string. */
  private stmt(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      // Filters build SQL dynamically (log queries), so bound the cache: clearing it
      // is cheap and keeps a pathological caller from growing it without limit.
      if (this.statements.size >= 256) this.statements.clear();
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  /**
   * Runs `fn` inside one transaction so multi-statement writes are all-or-nothing
   * (AD-02/AD-05/AD-06). Re-entrant calls join the outer transaction instead of
   * opening a nested `BEGIN` (SQLite rejects that).
   *
   * A20: the body MUST be synchronous — see `ASYNC_TRANSACTION_ERROR`.
   */
  transaction<T>(fn: () => T): T {
    if (isAsyncFunction(fn)) throw new Error(ASYNC_TRANSACTION_ERROR);
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth += 1;
    try {
      const result = fn();
      // A plain function can still return a promise; committing here would end the
      // transaction before that promise's work runs, outside any transaction.
      if (isThenable(result) || isIterator(result)) throw new Error(ASYNC_TRANSACTION_ERROR);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* the transaction was already rolled back by SQLite */
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  /** WAL snapshot read used by multi-statement aggregates and list+count queries. */
  readTransaction<T>(fn: () => T): T {
    if (isAsyncFunction(fn)) throw new Error(ASYNC_TRANSACTION_ERROR);
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN DEFERRED');
    this.txDepth += 1;
    try {
      const result = fn();
      if (isThenable(result) || isIterator(result)) throw new Error(ASYNC_TRANSACTION_ERROR);
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  /* ------------------------------------------------------------------ settings */

  getSetting(key: string): string | null {
    const row = this.stmt('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    if (!row) return DEFAULT_SETTINGS[key] ?? null;
    return String(row.value);
  }

  getBool(key: string): boolean {
    return this.getSetting(key) === 'true';
  }

  getInt(key: string, fallback = 0): number {
    const raw = this.getSetting(key);
    // A2: strict integer parse. `Number.parseInt('5abc')` silently yields 5, which
    // would let a corrupt or legacy settings row drive timeouts/cooldowns with a
    // value the operator never wrote; anything non-integral falls back instead.
    if (raw === null) return fallback;
    const text = raw.trim();
    if (!/^-?\d+$/.test(text)) return fallback;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : fallback;
  }

  setSetting(key: string, value: string): void {
    this.stmt(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, Date.now());
  }

  allSettings(): Record<string, string> {
    const out: Record<string, string> = { ...DEFAULT_SETTINGS };
    for (const row of this.stmt('SELECT key, value FROM settings').all() as Row[]) {
      out[String(row.key)] = String(row.value);
    }
    return out;
  }

  /**
   * P05: drops settings rows this build no longer knows (a database upgraded from the first
   * release still holds `log_store_bodies`). Returns the number of removed rows so the boot
   * path can audit the cleanup; a known key is never touched.
   */
  deleteUnknownSettings(known: ReadonlySet<string> = KNOWN_SETTING_KEYS): number {
    const remove = this.stmt('DELETE FROM settings WHERE key = ?');
    let removed = 0;
    for (const row of this.stmt('SELECT key FROM settings').all() as Row[]) {
      const key = String(row.key);
      if (known.has(key)) continue;
      removed += Number(remove.run(key).changes);
    }
    return removed;
  }

  /** Small key/value metadata table used for one-time boot migrations. */
  getSchemaMeta(key: string): string | null {
    const row = this.stmt('SELECT value FROM schema_meta WHERE key = ?').get(key) as Row | undefined;
    return row ? String(row.value) : null;
  }

  setSchemaMeta(key: string, value: string): void {
    this.stmt(
      `INSERT INTO schema_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(key, value);
  }

  /**
   * Settings backup restore (admin export/import). Replaces settings, providers, models
   * and API keys with the snapshot inside one transaction; request logs, audit rows and
   * sessions are never part of a snapshot and stay untouched. Values are inserted as
   * given (the caller validates them), so a restore is exact.
   */
  restoreSnapshot(data: SnapshotData): SnapshotCounts {
    return this.transaction(() => {
      // A11: this method deletes every settings row, so the "an empty dashboard password
      // hash keeps the current password" rule must live here too — not only in the import
      // parser. Any future caller (recovery script, second import path) would otherwise
      // silently re-open the dashboard with the shipped default password.
      const currentPasswordHash = this.getSetting('dashboard_password_hash') ?? '';

      this.stmt('DELETE FROM providers').run();
      this.stmt('DELETE FROM models').run();
      this.stmt('DELETE FROM api_keys').run();
      this.stmt('DELETE FROM api_key_usage').run();
      this.stmt('DELETE FROM settings').run();

      const insertProvider = this.stmt(
        `INSERT INTO providers (id, name, base_url, api_key, enabled, priority, status, cooldown_until,
           last_error, last_checked_at, last_latency_ms, success_count, failure_count, created_at, updated_at,
           headers, model_aliases, max_concurrency, weight)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const provider of data.providers) {
        insertProvider.run(
          provider.id,
          provider.name,
          provider.baseUrl,
          provider.apiKey,
          provider.enabled ? 1 : 0,
          provider.priority,
          provider.status,
          provider.cooldownUntil,
          provider.lastError,
          provider.lastCheckedAt,
          provider.lastLatencyMs,
          provider.successCount,
          provider.failureCount,
          provider.createdAt,
          provider.updatedAt,
          JSON.stringify(provider.headers ?? {}),
          JSON.stringify(provider.modelAliases ?? {}),
          provider.maxConcurrency ?? 0,
          provider.weight ?? 1,
        );
      }

      const insertModel = this.stmt(
        `INSERT INTO models (id, name, provider_id, context_length, max_output_tokens, capabilities, reasoning,
           enabled, source, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const model of data.models) {
        insertModel.run(
          model.id,
          model.name,
          model.providerId,
          model.contextLength,
          model.maxOutputTokens,
          JSON.stringify(model.capabilities),
          JSON.stringify(model.reasoning),
          model.enabled ? 1 : 0,
          model.source,
          model.createdAt,
          model.updatedAt,
        );
      }

      const insertKey = this.stmt(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count,
           last_used_at, created_at, revoked_at, rate_limit_rpm, allowed_models, expires_at,
           daily_request_limit, daily_token_limit, monthly_token_limit)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const key of data.apiKeys) {
        insertKey.run(
          key.id,
          key.name,
          key.keyHash,
          key.keyPrefix,
          key.keySuffix,
          key.enabled ? 1 : 0,
          key.requestCount,
          key.lastUsedAt,
          key.createdAt,
          key.revokedAt,
          // A snapshot written before C3 has neither field; the columns are NOT NULL, so a
          // missing value falls back to the documented default instead of aborting a
          // restore that is otherwise valid.
          key.rateLimitRpm ?? 0,
          JSON.stringify(key.allowedModels ?? []),
          key.expiresAt ?? null,
          key.dailyRequestLimit ?? 0,
          key.dailyTokenLimit ?? 0,
          key.monthlyTokenLimit ?? 0,
        );
      }

      const insertSetting = this.stmt(
        'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
      );
      const now = Date.now();
      let hashWritten = false;
      let settingsCount = 0;
      for (const [key, value] of Object.entries(data.settings)) {
        if (key !== 'dashboard_password_hash') {
          insertSetting.run(key, value, now);
          settingsCount += 1;
          continue;
        }
        // A11: an omitted/empty snapshot hash must not clear the current credential.
        hashWritten = true;
        insertSetting.run(key, value.length > 0 ? value : currentPasswordHash, now);
        settingsCount += 1;
      }
      if (!hashWritten && currentPasswordHash.length > 0) {
        insertSetting.run('dashboard_password_hash', currentPasswordHash, now);
        settingsCount += 1;
      }

      return {
        settings: settingsCount,
        providers: data.providers.length,
        models: data.models.length,
        apiKeys: data.apiKeys.length,
      };
    });
  }

  /* ----------------------------------------------------------------- providers */

  private mapProvider(row: Row): ProviderRow {
    return {
      id: String(row.id),
      name: String(row.name),
      baseUrl: String(row.base_url),
      apiKey: String(row.api_key),
      enabled: bool(row.enabled),
      priority: num(row.priority),
      status: String(row.status) as ProviderStatus,
      cooldownUntil: numOrNull(row.cooldown_until),
      lastError: strOrNull(row.last_error),
      lastCheckedAt: numOrNull(row.last_checked_at),
      lastLatencyMs: numOrNull(row.last_latency_ms),
      successCount: num(row.success_count),
      failureCount: num(row.failure_count),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
      headers: parseStringMap(row.headers),
      modelAliases: parseStringMap(row.model_aliases),
      maxConcurrency: num(row.max_concurrency),
      weight: num(row.weight),
    };
  }

  listProviders(): ProviderRow[] {
    const rows = this.stmt(
      'SELECT * FROM providers ORDER BY priority ASC, created_at ASC')
      .all() as Row[];
    return rows.map((r) => this.mapProvider(r));
  }

  getProvider(id: string): ProviderRow | null {
    const row = this.stmt('SELECT * FROM providers WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapProvider(row) : null;
  }

  createProvider(input: {
    id?: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    enabled?: boolean;
    priority?: number;
    headers?: Record<string, string>;
    modelAliases?: Record<string, string>;
    maxConcurrency?: number;
    weight?: number;
  }): ProviderRow {
    const now = Date.now();
    const id = input.id?.trim() || uuid();
    this.stmt(
        `INSERT INTO providers (id, name, base_url, api_key, enabled, priority, status, created_at, updated_at,
           headers, model_aliases, max_concurrency, weight)
         VALUES (?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.baseUrl,
        input.apiKey,
        input.enabled === false ? 0 : 1,
        input.priority ?? 100,
        now,
        now,
        JSON.stringify(input.headers ?? {}),
        JSON.stringify(input.modelAliases ?? {}),
        input.maxConcurrency ?? 0,
        input.weight ?? 1,
      );
    return this.getProvider(id)!;
  }

  updateProvider(
    id: string,
    patch: Partial<{
      name: string;
      baseUrl: string;
      apiKey: string;
      enabled: boolean;
      priority: number;
      status: ProviderStatus;
      cooldownUntil: number | null;
      lastError: string | null;
      headers: Record<string, string>;
      modelAliases: Record<string, string>;
      maxConcurrency: number;
      weight: number;
    }>,
  ): ProviderRow | null {
    const current = this.getProvider(id);
    if (!current) return null;
    const next = {
      name: patch.name ?? current.name,
      baseUrl: patch.baseUrl ?? current.baseUrl,
      apiKey: patch.apiKey ?? current.apiKey,
      enabled: patch.enabled ?? current.enabled,
      priority: patch.priority ?? current.priority,
      status: patch.status ?? current.status,
      cooldownUntil: patch.cooldownUntil === undefined ? current.cooldownUntil : patch.cooldownUntil,
      lastError: patch.lastError === undefined ? current.lastError : patch.lastError,
      headers: patch.headers ?? current.headers,
      modelAliases: patch.modelAliases ?? current.modelAliases,
      maxConcurrency: patch.maxConcurrency ?? current.maxConcurrency,
      weight: patch.weight ?? current.weight,
      updatedAt: Date.now(),
    };
    this.stmt(
        `UPDATE providers SET name=?, base_url=?, api_key=?, enabled=?, priority=?, status=?,
           cooldown_until=?, last_error=?, updated_at=?, headers=?, model_aliases=?, max_concurrency=?, weight=?
         WHERE id=?`,
      )
      .run(
        next.name,
        next.baseUrl,
        next.apiKey,
        next.enabled ? 1 : 0,
        next.priority,
        next.status,
        next.cooldownUntil,
        next.lastError,
        next.updatedAt,
        JSON.stringify(next.headers),
        JSON.stringify(next.modelAliases),
        next.maxConcurrency,
        next.weight,
        id,
      );
    return this.getProvider(id);
  }

  deleteProvider(id: string): boolean {
    const res = this.stmt('DELETE FROM providers WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  /**
   * AD-02: `PRAGMA foreign_keys=ON` has no FK constraints, so deleting a provider
   * used to leave its synced models with a dangling `provider_id` forever. P04: only the
   * synced rows go; a manual row that referenced the provider survives with a cleared
   * `provider_id`, and `modelsRemoved` counts the synced rows.
   */
  deleteProviderWithModels(id: string): { deleted: boolean; modelsRemoved: number } {
    return this.transaction(() => {
      const modelsRemoved = this.deleteModelsByProvider(id);
      const res = this.stmt('DELETE FROM providers WHERE id = ?').run(id);
      return { deleted: Number(res.changes) > 0, modelsRemoved };
    });
  }

  /**
   * Records a completed upstream success. B-02: an in-flight success must not erase a
   * newer cooldown recorded by another request, so status/cooldown/lastError are only
   * cleared when the stored cooldown is absent or already elapsed. Returns true when the
   * provider is healthy after the update (the caller can emit a state transition).
   */
  recordProviderSuccess(id: string, latencyMs: number): boolean {
    const now = Date.now();
    const before = this.getProvider(id);
    if (!before) return false;
    const wasHealthy =
      before.status === 'ok' && (before.cooldownUntil === null || before.cooldownUntil <= now);
    this.stmt(
        `UPDATE providers SET
           success_count = success_count + 1,
           last_latency_ms = ?,
           last_checked_at = ?,
           updated_at = ?,
           status = CASE WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN status ELSE 'ok' END,
           cooldown_until = CASE WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN cooldown_until ELSE NULL END,
           last_error = CASE WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN last_error ELSE NULL END
         WHERE id=?`,
      )
      .run(latencyMs, now, now, now, now, now, id);
    const row = this.getProvider(id);
    return !wasHealthy && row !== null && (row.cooldownUntil === null || row.cooldownUntil <= now);
  }

  /**
   * B13: clears a *lapsed* cooldown after a successful recovery probe, but only while the
   * stored deadline is still the lapsed one. The probe awaits a network round-trip, so a
   * real client failure recorded in the meantime may have written a fresh, longer cooldown;
   * an unconditional `updateProvider({cooldownUntil: null})` used to erase it and send the
   * router straight back to a provider that had just failed.
   *
   * Returns true when this call was the one that cleared the row, so the caller only emits a
   * `provider:update` transition for a real change.
   */
  clearLapsedProviderCooldown(id: string, now = Date.now()): boolean {
    const res = this.stmt(
      `UPDATE providers SET status='ok', cooldown_until=NULL, last_error=NULL, updated_at=?
         WHERE id=? AND cooldown_until IS NOT NULL AND cooldown_until <= ?`,
    ).run(now, id, now);
    return Number(res.changes) > 0;
  }

  recordProviderFailure(id: string, status: number | null, error: string, cooldownMs: number): void {
    const now = Date.now();
    const rateLimited = status === 429 || status === 503 || status === 529 || (status !== null && status >= 500);
    // GW-15: a network failure (`status === null`), 408/409/425 or a 3xx is retryable
    // too, so the provider backs off instead of being re-hit on the next request.
    // The `status` column keeps its previous rate-limit-only semantics.
    const coolDown =
      status === null ||
      status === 408 ||
      status === 409 ||
      status === 425 ||
      status === 429 ||
      status === 503 ||
      status === 529 ||
      status >= 500 ||
      (status >= 300 && status < 400);
    // B-01: the deadline is monotonic — a shorter cooldown (or the scheduler's
    // `cooldownMs: 0` probe) must never lower a cooldown that is still in force.
    // `cooldownMs <= 0` therefore pins the provider to `now` only when nothing is
    // active; a non-cooling failure still clears the column as before.
    const nextCooldown = coolDown ? now + cooldownMs : null;
    if (coolDown) {
      this.stmt(
        `UPDATE providers SET status=?,
             cooldown_until=CASE
               WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN cooldown_until
               ELSE ? END,
             last_error=?, last_checked_at=?, failure_count=failure_count+1, updated_at=? WHERE id=?`,
      ).run(
        rateLimited ? 'cooldown' : 'error',
        now,
        nextCooldown,
        error.slice(0, 500),
        now,
        now,
        id,
      );
    } else {
      this.stmt(
        `UPDATE providers SET status=?,
             cooldown_until=CASE
               WHEN cooldown_until IS NOT NULL AND cooldown_until > ? THEN cooldown_until
               ELSE NULL END,
             last_error=?, last_checked_at=?, failure_count=failure_count+1, updated_at=? WHERE id=?`,
      ).run(
        rateLimited ? 'cooldown' : 'error',
        now,
        error.slice(0, 500),
        now,
        now,
        id,
      );
    }
  }

  /* -------------------------------------------------------------------- models */

  private mapModel(row: Row): ModelRow {
    const parsedCapabilities = parseModelCapabilitiesStrict(parseJson<unknown>(row.capabilities, null));
    const parsedReasoning = parseModelReasoningStrict(parseJson<unknown>(row.reasoning, null));
    return {
      id: String(row.id),
      name: String(row.name),
      providerId: strOrNull(row.provider_id),
      contextLength: numOrNull(row.context_length),
      maxOutputTokens: numOrNull(row.max_output_tokens),
      capabilities: parsedCapabilities.ok ? parsedCapabilities.value : DEFAULT_MODEL_CAPABILITIES,
      reasoning: parsedReasoning.ok ? parsedReasoning.value : DEFAULT_MODEL_REASONING,
      enabled: bool(row.enabled),
      source: String(row.source) === 'sync' ? 'sync' : 'manual',
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    };
  }

  listModels(): ModelRow[] {
    const rows = this.stmt('SELECT * FROM models ORDER BY id ASC').all() as Row[];
    return rows.map((r) => this.mapModel(r));
  }

  getModel(id: string): ModelRow | null {
    const row = this.stmt('SELECT * FROM models WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapModel(row) : null;
  }

  /**
   * OPT-10: `known` lets a bulk caller (provider sync) pass the row it already
   * loaded, so the upsert does not re-read every model. The returned row is built
   * from the inputs — no trailing `getModel` round-trip either.
   */
  upsertModel(
    input: {
      id: string;
      name?: string;
      providerId?: string | null;
      contextLength?: number | null;
      maxOutputTokens?: number | null;
      capabilities?: ModelCapabilities;
      reasoning?: ModelReasoning;
      enabled?: boolean;
      source?: 'sync' | 'manual';
    },
    known?: ModelRow | null,
  ): { row: ModelRow; created: boolean } {
    const existing = known === undefined ? this.getModel(input.id) : known;
    const now = Date.now();
    if (!existing) {
      const capabilities = input.capabilities ?? DEFAULT_MODEL_CAPABILITIES;
      const reasoning = input.reasoning ?? DEFAULT_MODEL_REASONING;
      const row: ModelRow = {
        id: input.id,
        name: input.name ?? input.id,
        providerId: input.providerId ?? null,
        contextLength: input.contextLength ?? null,
        maxOutputTokens: input.maxOutputTokens ?? null,
        capabilities,
        reasoning,
        enabled: input.enabled !== false,
        source: input.source ?? 'manual',
        createdAt: now,
        updatedAt: now,
      };
      this.stmt(
        `INSERT INTO models (id, name, provider_id, context_length, max_output_tokens, capabilities, reasoning, enabled, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        row.id,
        row.name,
        row.providerId,
        row.contextLength,
        row.maxOutputTokens,
        JSON.stringify(capabilities),
        JSON.stringify(reasoning),
        row.enabled ? 1 : 0,
        row.source,
        row.createdAt,
        row.updatedAt,
      );
      return { row, created: true };
    }
    const row: ModelRow = {
      ...existing,
      name: input.name ?? existing.name,
      providerId: input.providerId === undefined ? existing.providerId : input.providerId,
      contextLength: input.contextLength === undefined ? existing.contextLength : input.contextLength,
      maxOutputTokens: input.maxOutputTokens === undefined ? existing.maxOutputTokens : input.maxOutputTokens,
      capabilities: input.capabilities ?? existing.capabilities,
      reasoning: input.reasoning ?? existing.reasoning,
      enabled: input.enabled ?? existing.enabled,
      source: input.source ?? existing.source,
      updatedAt: now,
    };
    this.stmt(
      `UPDATE models SET name=?, provider_id=?, context_length=?, max_output_tokens=?, capabilities=?, reasoning=?,
           enabled=?, source=?, updated_at=? WHERE id=?`,
    ).run(
      row.name,
      row.providerId,
      row.contextLength,
      row.maxOutputTokens,
      JSON.stringify(row.capabilities),
      JSON.stringify(row.reasoning),
      row.enabled ? 1 : 0,
      row.source,
      row.updatedAt,
      row.id,
    );
    return { row, created: false };
  }

  updateModel(
    id: string,
    patch: Partial<{
      name: string;
      enabled: boolean;
      contextLength: number | null;
      maxOutputTokens: number | null;
      capabilities: ModelCapabilities;
      reasoning: ModelReasoning;
    }>,
  ): ModelRow | null {
    const existing = this.getModel(id);
    if (!existing) return null;
    this.stmt(
        `UPDATE models SET name=?, enabled=?, context_length=?, max_output_tokens=?, capabilities=?, reasoning=?,
           updated_at=? WHERE id=?`,
      )
      .run(
        patch.name ?? existing.name,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        patch.contextLength === undefined ? existing.contextLength : patch.contextLength,
        patch.maxOutputTokens === undefined ? existing.maxOutputTokens : patch.maxOutputTokens,
        JSON.stringify(patch.capabilities ?? existing.capabilities),
        JSON.stringify(patch.reasoning ?? existing.reasoning),
        Date.now(),
        id,
      );
    return this.getModel(id);
  }

  deleteModel(id: string): boolean {
    const res = this.stmt('DELETE FROM models WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  deleteAllModels(): number {
    const res = this.stmt('DELETE FROM models').run();
    return Number(res.changes);
  }

  enabledModelIds(): string[] {
    const rows = this.stmt('SELECT id FROM models WHERE enabled = 1').all() as Row[];
    return rows.map((r) => String(r.id));
  }

  /**
   * Existence check for the gateway hot path: `enabledModelIds().length === 0`
   * materialized every id just to answer a boolean question.
   */
  hasEnabledModel(): boolean {
    const row = this.stmt('SELECT EXISTS(SELECT 1 FROM models WHERE enabled = 1) AS c').get() as Row;
    return num(row.c) > 0;
  }

  /**
   * A6: dashboards only render the number of enabled models; materializing every id
   * (`enabledModelIds().length`) allocated the whole catalog on each polled request.
   */
  countEnabledModels(): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM models WHERE enabled = 1').get() as Row;
    return num(row.c);
  }

  /**
   * A9: count-only reads (`/admin/api/bootstrap`) must not materialize the catalog
   * through `listModels()`, which parses two JSON columns per row.
   */
  countModels(): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM models').get() as Row;
    return num(row.c);
  }

  /**
   * AD-05: one set-based statement inside a transaction instead of a
   * `getModel` + `UPDATE` per id. Returns the number of existing rows matched.
   */
  setModelsEnabled(ids: string[], enabled: boolean): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(',');
    return this.transaction(() => {
      const result = this.stmt(
        `UPDATE models SET enabled = ?, updated_at = ? WHERE id IN (${placeholders})`,
      ).run(enabled ? 1 : 0, Date.now(), ...ids);
      return Number(result.changes);
    });
  }

  /** AD-05: bulk delete counterpart of `setModelsEnabled`. */
  deleteModels(ids: string[]): number {
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(',');
    return this.transaction(() => {
      const result = this.stmt(`DELETE FROM models WHERE id IN (${placeholders})`).run(...ids);
      return Number(result.changes);
    });
  }

  /* ------------------------------------------------------------------ api keys */

  private mapApiKey(row: Row): ApiKeyRow {
    return {
      id: String(row.id),
      name: String(row.name),
      keyHash: String(row.key_hash),
      keyPrefix: String(row.key_prefix),
      keySuffix: String(row.key_suffix),
      enabled: bool(row.enabled),
      requestCount: num(row.request_count),
      lastUsedAt: numOrNull(row.last_used_at),
      createdAt: num(row.created_at),
      revokedAt: numOrNull(row.revoked_at),
      rateLimitRpm: num(row.rate_limit_rpm),
      allowedModels: parseAllowedModels(row.allowed_models),
      expiresAt: numOrNull(row.expires_at),
      dailyRequestLimit: num(row.daily_request_limit),
      dailyTokenLimit: num(row.daily_token_limit),
      monthlyTokenLimit: num(row.monthly_token_limit),
    };
  }

  listApiKeys(): ApiKeyRow[] {
    const rows = this.stmt('SELECT * FROM api_keys ORDER BY created_at DESC').all() as Row[];
    return rows.map((r) => this.mapApiKey(r));
  }

  /**
   * A7: gateway auth only asks whether one active key exists. `COUNT(*)` scanned every
   * matching row on the per-request hot path; `EXISTS` stops at the first index hit.
   */
  hasActiveApiKey(now = Date.now()): boolean {
    const row = this.stmt(
      `SELECT EXISTS(SELECT 1 FROM api_keys
        WHERE enabled = 1 AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)) AS c`,
    ).get(now) as Row;
    return num(row.c) > 0;
  }

  /** Total number of key rows, for count-only dashboard reads (A9). */
  countApiKeys(): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM api_keys').get() as Row;
    return num(row.c);
  }

  /** Cheaper than `listApiKeys().length` for the gateway hot path. */
  countActiveApiKeys(now = Date.now()): number {
    const row = this.stmt(
      `SELECT COUNT(*) AS c FROM api_keys
        WHERE enabled = 1 AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)`,
    ).get(now) as Row;
    return num(row.c);
  }

  /**
   * Removes a provider's **synced** models when the provider itself is deleted. Manual rows
   * are never deleted (SPEC: "Manual rows are never deleted"), but a manual row that points
   * at the removed provider keeps a `provider_id` no provider owns, so its reference is
   * cleared in the same transaction. `deleteProviderWithModels` reports the returned count
   * as `modelsRemoved`, i.e. only the synced rows that actually went away.
   */
  deleteModelsByProvider(providerId: string): number {
    const res = this.stmt("DELETE FROM models WHERE provider_id = ? AND source = 'sync'").run(providerId);
    this.stmt("UPDATE models SET provider_id = NULL, updated_at = ? WHERE provider_id = ? AND source = 'manual'")
      .run(Date.now(), providerId);
    return Number(res.changes);
  }

  /** C3: `limits` defaults to "unlimited / every model" when omitted. */
  createApiKey(name: string, limits: ApiKeyLimitsInput = {}): { row: ApiKeyRow; plaintext: string } {
    const plaintext = generateApiKey();
    const id = uuid();
    const now = Date.now();
    this.stmt(
      `INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count, created_at,
           rate_limit_rpm, allowed_models, expires_at, daily_request_limit, daily_token_limit, monthly_token_limit)
         VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        name,
        hashApiKey(plaintext),
        plaintext.slice(0, 8),
        plaintext.slice(-4),
        now,
        limits.rateLimitRpm ?? 0,
        JSON.stringify(limits.allowedModels ?? []),
        limits.expiresAt ?? null,
        limits.dailyRequestLimit ?? 0,
        limits.dailyTokenLimit ?? 0,
        limits.monthlyTokenLimit ?? 0,
      );
    return { row: this.getApiKey(id)!, plaintext };
  }

  getApiKey(id: string): ApiKeyRow | null {
    const row = this.stmt('SELECT * FROM api_keys WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapApiKey(row) : null;
  }

  findApiKeyByPlaintext(plaintext: string): ApiKeyRow | null {
    const row = this.stmt('SELECT * FROM api_keys WHERE key_hash = ?').get(hashApiKey(plaintext)) as
      | Row
      | undefined;
    return row ? this.mapApiKey(row) : null;
  }

  /**
   * Renames/enables/revokes a key and, since C3, replaces its request budget and model
   * allowlist. An omitted limit keeps the stored value (`allowedModels: []` explicitly
   * clears the allowlist back to "every model").
   */
  updateApiKey(
    id: string,
    patch: { name?: string; enabled?: boolean; revoked?: boolean } & ApiKeyLimitsPatch,
  ): ApiKeyRow | null {
    const existing = this.getApiKey(id);
    if (!existing) return null;
    this.stmt(
      `UPDATE api_keys SET name = ?, enabled = ?, revoked_at = ?, rate_limit_rpm = ?, allowed_models = ?, expires_at = ?,
         daily_request_limit = ?, daily_token_limit = ?, monthly_token_limit = ?
       WHERE id = ?`)
      .run(
        patch.name ?? existing.name,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        patch.revoked ? Date.now() : patch.revoked === false ? null : existing.revokedAt,
        patch.rateLimitRpm ?? existing.rateLimitRpm,
        JSON.stringify(patch.allowedModels ?? existing.allowedModels),
        patch.expiresAt === undefined ? existing.expiresAt : patch.expiresAt,
        patch.dailyRequestLimit ?? existing.dailyRequestLimit,
        patch.dailyTokenLimit ?? existing.dailyTokenLimit,
        patch.monthlyTokenLimit ?? existing.monthlyTokenLimit,
        id,
      );
    return this.getApiKey(id);
  }

  /**
   * Replaces the plaintext hash of an existing key (rotation) while keeping the
   * id, name, counters, C3 limits and audit trail. Returns null for unknown ids.
   */
  rotateApiKey(id: string, plaintext: string): ApiKeyRow | null {
    const existing = this.getApiKey(id);
    if (!existing) return null;
    this.stmt(
      'UPDATE api_keys SET key_hash = ?, key_prefix = ?, key_suffix = ? WHERE id = ?')
      .run(hashApiKey(plaintext), plaintext.slice(0, 8), plaintext.slice(-4), id);
    return this.getApiKey(id);
  }

  deleteApiKey(id: string): boolean {
    const res = this.stmt('DELETE FROM api_keys WHERE id = ?').run(id);
    this.stmt('DELETE FROM api_key_usage WHERE key_id = ?').run(id);
    return Number(res.changes) > 0;
  }

  getApiKeyUsage(keyId: string, period: string): { requests: number; tokens: number } {
    const row = this.stmt('SELECT requests, tokens FROM api_key_usage WHERE key_id = ? AND period = ?')
      .get(keyId, period) as Row | undefined;
    return { requests: num(row?.requests), tokens: num(row?.tokens) };
  }

  /**
   * A5: usage bookkeeping is observability, not part of authentication. A write-lock
   * timeout during a long import must not turn an authenticated gateway request into a
   * 500 (its `request_logs` row is already best-effort by the same rule), so the update
   * is swallowed instead of thrown.
   */
  touchApiKey(id: string): void {
    try {
      this.stmt(
        'UPDATE api_keys SET last_used_at = ?, request_count = request_count + 1 WHERE id = ?')
        .run(Date.now(), id);
    } catch {
      /* best-effort: a concurrent writer holds the lock */
    }
  }

  /* ---------------------------------------------------------------------- logs */

  private mapLog(row: Row): RequestLogRow {
    return {
      id: String(row.id),
      ts: num(row.ts),
      keyId: strOrNull(row.key_id),
      keyName: strOrNull(row.key_name),
      providerId: strOrNull(row.provider_id),
      providerName: strOrNull(row.provider_name),
      model: strOrNull(row.model),
      surface: String(row.surface) as Surface,
      stream: bool(row.stream),
      status: num(row.status),
      ok: bool(row.ok),
      errorCode: strOrNull(row.error_code),
      errorMessage: strOrNull(row.error_message),
      latencyMs: numOrNull(row.latency_ms),
      ttfbMs: numOrNull(row.ttfb_ms),
      inputTokens: num(row.input_tokens),
      outputTokens: num(row.output_tokens),
      totalTokens: num(row.total_tokens),
      reasoningTokens: num(row.reasoning_tokens),
      cachedTokens: num(row.cached_tokens),
      attempts: num(row.attempts),
      clientIp: strOrNull(row.client_ip),
      userAgent: strOrNull(row.user_agent),
      upstreamRequestId: strOrNull(row.upstream_request_id),
    };
  }

  insertLog(entry: RequestLogRow): void {
    this.stmt(
        `INSERT INTO request_logs (id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream,
           status, ok, error_code, error_message, latency_ms, ttfb_ms, input_tokens, output_tokens, total_tokens,
           reasoning_tokens, cached_tokens, attempts, client_ip, user_agent, upstream_request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.ts,
        entry.keyId,
        entry.keyName,
        entry.providerId,
        entry.providerName,
        entry.model,
        entry.surface,
        entry.stream ? 1 : 0,
        entry.status,
        entry.ok ? 1 : 0,
        entry.errorCode,
        entry.errorMessage,
        entry.latencyMs,
        entry.ttfbMs,
        entry.inputTokens,
        entry.outputTokens,
        entry.totalTokens,
        entry.reasoningTokens,
        entry.cachedTokens,
        entry.attempts,
        entry.clientIp,
        entry.userAgent,
        entry.upstreamRequestId ?? null,
      );
    if (entry.keyId !== null) {
      const date = new Date(entry.ts);
      const day = `day:${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
      const month = `month:${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
      for (const period of [day, month]) {
        this.stmt(
          `INSERT INTO api_key_usage (key_id, period, requests, tokens) VALUES (?, ?, 1, ?)
           ON CONFLICT(key_id, period) DO UPDATE SET requests = requests + 1, tokens = tokens + excluded.tokens`,
        ).run(entry.keyId, period, entry.totalTokens);
      }
    }
  }

  insertAttempt(entry: AttemptRow): void {
    this.stmt(
        `INSERT INTO request_attempts (id, request_id, ts, provider_id, provider_name, attempt, status, ok, error_code, error_message, latency_ms, upstream_request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.requestId,
        entry.ts,
        entry.providerId,
        entry.providerName,
        entry.attempt,
        entry.status,
        entry.ok ? 1 : 0,
        entry.errorCode,
        entry.errorMessage,
        entry.latencyMs,
        entry.upstreamRequestId ?? null,
      );
  }

  listAttempts(requestId: string): AttemptRow[] {
    const rows = this.stmt(
      'SELECT * FROM request_attempts WHERE request_id = ? ORDER BY attempt ASC')
      .all(requestId) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      requestId: String(r.request_id),
      ts: num(r.ts),
      providerId: String(r.provider_id),
      providerName: strOrNull(r.provider_name),
      attempt: num(r.attempt),
      status: numOrNull(r.status),
      ok: bool(r.ok),
      errorCode: strOrNull(r.error_code),
      errorMessage: strOrNull(r.error_message),
      latencyMs: numOrNull(r.latency_ms),
      upstreamRequestId: strOrNull(r.upstream_request_id),
    }));
  }

  listLogs(query: LogQuery): { rows: RequestLogRow[]; total: number } {
    return this.readTransaction(() => this.listLogsUnsafe(query));
  }

  private listLogsUnsafe(query: LogQuery): { rows: RequestLogRow[]; total: number } {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.surface) {
      where.push('surface = ?');
      params.push(query.surface);
    }
    if (query.model) {
      // B-18: "Model contains" — `LIKE` is ASCII case-insensitive by default in
      // SQLite and the ESCAPE clause keeps `%`/`_`/`\` in the filter literal.
      where.push("model LIKE '%' || ? || '%' ESCAPE '\\'");
      params.push(escapeLike(query.model));
    }
    if (query.providerId) {
      where.push('provider_id = ?');
      params.push(query.providerId);
    }
    if (query.keyId) {
      where.push('key_id = ?');
      params.push(query.keyId);
    }
    if (query.ok !== null && query.ok !== undefined) {
      where.push('ok = ?');
      params.push(query.ok ? 1 : 0);
    }
    if (query.stream !== null && query.stream !== undefined) {
      where.push('stream = ?');
      params.push(query.stream ? 1 : 0);
    }
    if (query.since !== null && query.since !== undefined) {
      where.push('ts >= ?');
      params.push(query.since);
    }
    if (query.until !== null && query.until !== undefined) {
      where.push('ts <= ?');
      params.push(query.until);
    }
    const search = query.search ? query.search.slice(0, MAX_LOG_SEARCH_CHARS) : '';
    if (search) {
      const term = ftsTerm(search);
      if (this.logFts && term.length > 0 && /[\p{L}\p{N}]/u.test(search)) {
        where.push('id IN (SELECT id FROM request_logs_fts WHERE request_logs_fts MATCH ?)');
        params.push(term);
      } else {
        where.push(
          "(model LIKE ? ESCAPE '\\' OR key_name LIKE ? ESCAPE '\\' OR provider_name LIKE ? ESCAPE '\\' OR error_message LIKE ? ESCAPE '\\')",
        );
        const like = `%${escapeLike(search)}%`;
        params.push(like, like, like, like);
      }
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.stmt(`SELECT COUNT(*) AS c FROM request_logs ${clause}`).get(...params) as Row;
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
    const offset = Math.max(query.offset ?? 0, 0);
    const rows = this.stmt(
      `SELECT * FROM request_logs ${clause} ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Row[];
    return { rows: rows.map((r) => this.mapLog(r)), total: num(totalRow.c) };
  }

  getLog(id: string): RequestLogRow | null {
    const row = this.stmt('SELECT * FROM request_logs WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapLog(row) : null;
  }

  /** B-03: both deletes share one transaction, so a crash cannot orphan attempts. */
  deleteLogsBefore(ts: number): number {
    return this.transaction(() => {
      // Attempts whose parent log is being removed go regardless of their own completion
      // timestamp; a fresh orphan (no parent yet) is an in-flight request and survives.
      this.stmt(
        'DELETE FROM request_attempts WHERE request_id IN (SELECT id FROM request_logs WHERE ts < ?)',
      ).run(ts);
      const res = this.stmt('DELETE FROM request_logs WHERE ts < ?').run(ts);
      this.stmt(
        'DELETE FROM request_attempts WHERE ts < ? AND request_id NOT IN (SELECT id FROM request_logs)',
      ).run(ts);
      return Number(res.changes);
    });
  }

  /** Moves old raw logs into the compact long-window archive before retention deletes them. */
  archiveLogsBefore(ts: number): number {
    const res = this.stmt(
      `INSERT OR IGNORE INTO request_logs_archive
         (id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream, status, ok,
          error_code, error_message, latency_ms, ttfb_ms, input_tokens, output_tokens, total_tokens,
          reasoning_tokens, cached_tokens, attempts, client_ip, user_agent)
       SELECT id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream, status, ok,
          error_code, error_message, latency_ms, ttfb_ms, input_tokens, output_tokens, total_tokens,
          reasoning_tokens, cached_tokens, attempts, client_ip, user_agent
       FROM request_logs WHERE ts < ?`,
    ).run(ts);
    return Number(res.changes);
  }

  deleteArchivedBefore(ts: number): number {
    const res = this.stmt('DELETE FROM request_logs_archive WHERE ts < ?').run(ts);
    return Number(res.changes);
  }

  /** Size-based retention: keep only the newest `maxRows` request logs (0 disables). */
  trimLogsToMaxRows(maxRows: number): number {
    if (!Number.isFinite(maxRows) || maxRows <= 0) return 0;
    const limit = Math.floor(maxRows);
    return this.transaction(() => {
      const where = `id NOT IN (SELECT id FROM request_logs ORDER BY ts DESC, id DESC LIMIT ?)`;
      this.stmt(`DELETE FROM request_attempts WHERE request_id IN (SELECT id FROM request_logs WHERE ${where})`).run(limit);
      const res = this.stmt(`DELETE FROM request_logs WHERE ${where}`).run(limit);
      return Number(res.changes);
    });
  }

  /** B-03: transactional counterpart of `deleteLogsBefore`. */
  clearLogs(): number {
    return this.transaction(() => {
      // Remove only attempts owned by logs being cleared; attempts for an in-flight
      // request have no parent row yet and must survive its eventual completion.
      this.stmt('DELETE FROM request_attempts WHERE request_id IN (SELECT id FROM request_logs)').run();
      const res = this.stmt('DELETE FROM request_logs').run();
      this.stmt('DELETE FROM request_logs_archive').run();
      return Number(res.changes);
    });
  }

  /**
   * A10: one statement for the `/events` heartbeat, which previously issued two
   * `listLogs` COUNT scans per connected client per tick.
   */
  recentCounts(windowMs: number): { requests: number; errors: number } {
    const row = this.stmt(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors
         FROM request_logs_all WHERE ts >= ?`,
      )
      .get(Date.now() - windowMs) as Row;
    return { requests: num(row.requests), errors: num(row.errors) };
  }

  /* --------------------------------------------------------------------- stats */

  statsOverview(windowMs: number, bucketMs: number, activeRequests: number): StatsOverview {
    return this.readTransaction(() => this.statsOverviewUnsafe(windowMs, bucketMs, activeRequests));
  }

  private statsOverviewUnsafe(windowMs: number, bucketMs: number, activeRequests: number): StatsOverview {
    // B02: the series `GROUP BY` buckets on `floor(ts / bucketMs) * bucketMs`, so a
    // `Date.now() - windowMs` start lands in the *middle* of the oldest bucket and only the
    // remainder of that bucket is counted. The trailing-edge chart then showed a phantom dip
    // and `sum(series.requests)` never matched `totals.requests`. Aligning the window start
    // down to the bucket grid makes the oldest bucket whole; every other aggregate shares the
    // same `since`, so totals and series describe exactly the same window.
    const bucket = Number.isFinite(bucketMs) && bucketMs > 0 ? Math.floor(bucketMs) : 1;
    const since = Math.floor((Date.now() - windowMs) / bucket) * bucket;
    const totalsRow = this.stmt(
        `SELECT COUNT(*) AS requests,
                COALESCE(SUM(ok), 0) AS ok,
                COALESCE(SUM(CASE WHEN stream = 1 THEN 1 ELSE 0 END), 0) AS streaming,
                COALESCE(SUM(input_tokens), 0) AS tokens_in,
                COALESCE(SUM(output_tokens), 0) AS tokens_out,
                COALESCE(SUM(total_tokens), 0) AS tokens_total,
                COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
                COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
                COALESCE(AVG(latency_ms), 0) AS avg_latency,
                COALESCE(AVG(ttfb_ms), 0) AS avg_ttfb
         FROM request_logs_all WHERE ts >= ?`,
      )
      .get(since) as Row;

    // B-02: every percentile comes from one ordered pass. The previous version ran
    // a full `ORDER BY latency_ms ... OFFSET` per percentile (plus a COUNT), i.e.
    // two extra sorts per cache miss; the window function replaces all three with a
    // single statement and returns the nearest-rank values of the old definition.
    const percentileRow = this.stmt(
        `SELECT
           COALESCE(MAX(CASE WHEN rn = MIN(total - 1, CAST((total * 50 + 99) / 100 AS INTEGER) - 1) THEN latency_ms END), 0) AS p50,
           COALESCE(MAX(CASE WHEN rn = MIN(total - 1, CAST((total * 95 + 99) / 100 AS INTEGER) - 1) THEN latency_ms END), 0) AS p95
         FROM (
           SELECT latency_ms,
                  ROW_NUMBER() OVER (ORDER BY latency_ms ASC) - 1 AS rn,
                  COUNT(*) OVER () AS total
           FROM request_logs_all WHERE ts >= ? AND latency_ms IS NOT NULL
         )`,
      )
      .get(since) as Row;

    const seriesRows = this.stmt(
        `SELECT CAST(ts / ? AS INTEGER) * ? AS bucket,
                COUNT(*) AS requests,
                COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors,
                COALESCE(SUM(total_tokens), 0) AS tokens
         FROM request_logs_all WHERE ts >= ? GROUP BY bucket ORDER BY bucket ASC`,
      )
      .all(bucket, bucket, since) as Row[];

    const byModel = (
      this.stmt(
          `SELECT COALESCE(model, 'unknown') AS normalized_model, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens,
                  COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors, COALESCE(AVG(latency_ms),0) AS avg_latency
           FROM request_logs_all WHERE ts >= ? GROUP BY normalized_model ORDER BY requests DESC, normalized_model ASC LIMIT 12`,
        )
        .all(since) as Row[]
    ).map((r) => ({
      model: String(r.normalized_model),
      requests: num(r.requests),
      tokens: num(r.tokens),
      errors: num(r.errors),
      avgLatencyMs: Math.round(num(r.avg_latency)),
    }));

    const byProvider = (
      this.stmt(
          `SELECT COALESCE(provider_id, '') AS provider_id, COALESCE(MAX(provider_name), 'unknown') AS provider_name,
                  COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors,
                  COALESCE(AVG(latency_ms),0) AS avg_latency
           FROM request_logs_all WHERE ts >= ? AND provider_id IS NOT NULL GROUP BY provider_id ORDER BY requests DESC, provider_id ASC LIMIT 12`,
        )
        .all(since) as Row[]
    ).map((r) => ({
      providerId: String(r.provider_id),
      providerName: String(r.provider_name),
      requests: num(r.requests),
      errors: num(r.errors),
      avgLatencyMs: Math.round(num(r.avg_latency)),
    }));

    const bySurface = (
      this.stmt(
          `SELECT surface, COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors
           FROM request_logs_all WHERE ts >= ? GROUP BY surface`,
        )
        .all(since) as Row[]
    ).map((r) => ({ surface: String(r.surface), requests: num(r.requests), errors: num(r.errors) }));

    const byKey = (
      this.stmt(
          `SELECT COALESCE(key_id, '') AS normalized_key_id, COALESCE(MAX(key_name), 'unknown') AS key_name, COUNT(*) AS requests,
                  COALESCE(SUM(total_tokens),0) AS tokens
           FROM request_logs_all WHERE ts >= ? GROUP BY normalized_key_id ORDER BY requests DESC, normalized_key_id ASC LIMIT 12`,
        )
        .all(since) as Row[]
    ).map((r) => ({
      keyId: String(r.normalized_key_id),
      keyName: String(r.key_name),
      requests: num(r.requests),
      tokens: num(r.tokens),
    }));

    const byStatus = (
      this.stmt(
        'SELECT status, COUNT(*) AS requests FROM request_logs_all WHERE ts >= ? GROUP BY status ORDER BY requests DESC LIMIT 12')
        .all(since) as Row[]
    ).map((r) => ({ status: num(r.status), requests: num(r.requests) }));

    const recentErrors = (
      this.stmt(
          `SELECT ts, model, provider_name, status, error_code, error_message FROM request_logs_all
           WHERE ts >= ? AND ok = 0 ORDER BY ts DESC LIMIT 10`,
        )
        .all(since) as Row[]
    ).map((r) => ({
      ts: num(r.ts),
      model: strOrNull(r.model),
      providerName: strOrNull(r.provider_name),
      status: num(r.status),
      errorCode: strOrNull(r.error_code),
      errorMessage: strOrNull(r.error_message),
    }));

    const last60 = this.stmt(
        `SELECT COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors
         FROM request_logs_all WHERE ts >= ?`,
      )
      .get(Date.now() - 60_000) as Row;

    const requests = num(totalsRow.requests);
    return {
      windowMs,
      totals: {
        requests,
        ok: num(totalsRow.ok),
        errors: requests - num(totalsRow.ok),
        successRate: requests > 0 ? num(totalsRow.ok) / requests : 1,
        streaming: num(totalsRow.streaming),
        tokensIn: num(totalsRow.tokens_in),
        tokensOut: num(totalsRow.tokens_out),
        tokensTotal: num(totalsRow.tokens_total),
        reasoningTokens: num(totalsRow.reasoning_tokens),
        cachedTokens: num(totalsRow.cached_tokens),
        avgLatencyMs: Math.round(num(totalsRow.avg_latency)),
        p50LatencyMs: num(percentileRow.p50),
        p95LatencyMs: num(percentileRow.p95),
        avgTtfbMs: Math.round(num(totalsRow.avg_ttfb)),
      },
      activeRequests,
      requestsLast60s: num(last60.requests),
      errorsLast60s: num(last60.errors),
      series: seriesRows.map((r) => ({
        t: num(r.bucket),
        requests: num(r.requests),
        errors: num(r.errors),
        tokens: num(r.tokens),
      })),
      byModel,
      byProvider,
      bySurface,
      byKey,
      byStatus,
      recentErrors,
    };
  }

  /* ------------------------------------------------------------------ sessions */

  createSession(input: {
    id: string;
    ttlMs: number;
    clientIp: string | null;
    userAgent: string | null;
  }): SessionRow {
    const now = Date.now();
    const expiresAt = now + input.ttlMs;
    this.stmt(
        `INSERT INTO sessions (id, created_at, expires_at, last_seen_at, client_ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, now, expiresAt, now, input.clientIp, input.userAgent);
    return { id: input.id, createdAt: now, expiresAt, lastSeenAt: now, clientIp: input.clientIp, userAgent: input.userAgent };
  }

  getSession(id: string): SessionRow | null {
    const row = this.stmt('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      createdAt: num(row.created_at),
      expiresAt: num(row.expires_at),
      lastSeenAt: num(row.last_seen_at),
      clientIp: strOrNull(row.client_ip),
      userAgent: strOrNull(row.user_agent),
    };
  }

  touchSession(id: string): void {
    this.stmt('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(Date.now(), id);
  }

  deleteSession(id: string): void {
    this.stmt('DELETE FROM sessions WHERE id = ?').run(id);
  }

  deleteAllSessions(): void {
    this.stmt('DELETE FROM sessions').run();
  }

  /** Deletes every session except `keepId` in one statement (no LIMIT 50 pitfall). */
  deleteOtherSessions(keepId: string | null): number {
    const result =
      keepId === null
        ? this.stmt('DELETE FROM sessions').run()
        : this.stmt('DELETE FROM sessions WHERE id <> ?').run(keepId);
    return Number(result.changes);
  }

  /**
   * A13: `resolveSession` already treats `expires_at <= now` as expired, so the purge
   * uses the same comparator; `<` left already-unusable rows listed as active sessions.
   */
  purgeExpiredSessions(): void {
    this.stmt('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now());
  }

  listSessions(): SessionRow[] {
    const rows = this.stmt('SELECT * FROM sessions ORDER BY last_seen_at DESC LIMIT 50').all() as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      createdAt: num(r.created_at),
      expiresAt: num(r.expires_at),
      lastSeenAt: num(r.last_seen_at),
      clientIp: strOrNull(r.client_ip),
      userAgent: strOrNull(r.user_agent),
    }));
  }

  /**
   * A8/A9: an exact count of unexpired sessions. `listSessions()` is capped at 50 rows
   * and does not filter expiry, so its length must never stand in for the dashboard's
   * `counts.sessions`. Uses the same comparator as `resolveSession`/`purgeExpiredSessions`.
   */
  countActiveSessions(now = Date.now()): number {
    const row = this.stmt('SELECT COUNT(*) AS c FROM sessions WHERE expires_at > ?').get(now) as Row;
    return num(row.c);
  }

  /* --------------------------------------------------------------------- audit */

  deleteAuditBefore(ts: number): number {
    const result = this.stmt('DELETE FROM audit_logs WHERE ts < ?').run(ts);
    return Number(result.changes);
  }

  audit(actor: string, action: string, target: string | null, detail: string | null): void {
    this.stmt(
      'INSERT INTO audit_logs (id, ts, actor, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uuid(), Date.now(), actor, action, target, detail);
  }

  private mapAudit(row: Row): AuditRow {
    return {
      id: String(row.id),
      ts: num(row.ts),
      actor: String(row.actor),
      action: String(row.action),
      target: strOrNull(row.target),
      detail: strOrNull(row.detail),
    };
  }

  listAudit(limit = 100): AuditRow[] {
    const rows = this.stmt(
      'SELECT * FROM audit_logs ORDER BY ts DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map((r) => this.mapAudit(r));
  }

  /**
   * F-03: filtered/paginated audit reads. `action` is a literal prefix (for example
   * `provider.`), while `actor` is an exact match; values are parameterized and LIKE
   * metacharacters are escaped.
   */
  listAuditPage(query: AuditQuery, maxLimit = 500): { rows: AuditRow[]; total: number } {
    return this.readTransaction(() => this.listAuditPageUnsafe(query, maxLimit));
  }

  private listAuditPageUnsafe(query: AuditQuery, maxLimit = 500): { rows: AuditRow[]; total: number } {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.action) {
      where.push("action LIKE ? ESCAPE '\\'");
      params.push(`${escapeLike(query.action)}%`);
    }
    if (query.actor) {
      where.push('actor = ?');
      params.push(query.actor);
    }
    if (query.since !== null && query.since !== undefined) {
      where.push('ts >= ?');
      params.push(query.since);
    }
    if (query.until !== null && query.until !== undefined) {
      where.push('ts <= ?');
      params.push(query.until);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.stmt(`SELECT COUNT(*) AS c FROM audit_logs ${clause}`).get(...params) as Row;
    const upper = Math.max(1, Math.min(Math.floor(maxLimit), 5_000));
    const limit = Math.min(Math.max(query.limit ?? 100, 1), upper);
    const offset = Math.min(Math.max(query.offset ?? 0, 0), 1_000_000);
    const rows = this.stmt(
      `SELECT * FROM audit_logs ${clause} ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset) as Row[];
    return { rows: rows.map((r) => this.mapAudit(r)), total: num(totalRow.c) };
  }

  /**
   * A18: `/activity` only wants one action family. Pushing the prefix into SQL avoids
   * over-fetching `limit * 2` audit rows and filtering them in JS. The prefix is
   * app-controlled, but the LIKE metacharacters are still escaped so it stays literal.
   */
  listAuditByActionPrefix(prefix: string, limit: number): AuditRow[] {
    const rows = this.stmt(
        "SELECT * FROM audit_logs WHERE action LIKE ? ESCAPE '\\' ORDER BY ts DESC LIMIT ?")
      .all(`${escapeLike(prefix)}.%`, Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map((r) => this.mapAudit(r));
  }

  tableCounts(): Record<string, number> {
    // A8: `audit_logs` is included so `/admin/api/settings` can publish the documented
    // `counts.audit` without a second ad-hoc query in the route.
    const tables = ['providers', 'models', 'api_keys', 'request_logs', 'sessions', 'audit_logs'];
    const out: Record<string, number> = {};
    for (const table of tables) {
      const row = this.stmt(`SELECT COUNT(*) AS c FROM ${table}`).get() as Row;
      out[table] = num(row.c);
    }
    return out;
  }
}
