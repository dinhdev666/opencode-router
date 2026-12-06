import type { DatabaseSync } from 'node:sqlite';
import { hashApiKey, generateApiKey, uuid } from '../util/crypto.js';
import type {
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

export const DEFAULT_SETTINGS: Record<string, string> = {
  dashboard_password_hash: '',
  rotation_strategy: 'round-robin',
  max_retries: '3',
  provider_cooldown_ms: '60000',
  request_timeout_ms: '600000',
  auto_sync_models: 'true',
  model_sync_interval_ms: '300000',
  log_retention_days: '30',
  model_allow_unknown: 'false',
  upstream_user_agent: 'opencode-router/1.0',
};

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

export class Repo {
  constructor(private readonly db: DatabaseSync) {}

  /* ------------------------------------------------------------------ settings */

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    if (!row) return DEFAULT_SETTINGS[key] ?? null;
    return String(row.value);
  }

  getBool(key: string): boolean {
    return this.getSetting(key) === 'true';
  }

  getInt(key: string, fallback = 0): number {
    const raw = this.getSetting(key);
    const parsed = Number.parseInt(raw ?? '', 10);
    return Number.isFinite(parsed) ? parsed : fallback;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(key, value, Date.now());
  }

  allSettings(): Record<string, string> {
    const out: Record<string, string> = { ...DEFAULT_SETTINGS };
    for (const row of this.db.prepare('SELECT key, value FROM settings').all() as Row[]) {
      out[String(row.key)] = String(row.value);
    }
    return out;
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
    };
  }

  listProviders(): ProviderRow[] {
    const rows = this.db
      .prepare('SELECT * FROM providers ORDER BY priority ASC, created_at ASC')
      .all() as Row[];
    return rows.map((r) => this.mapProvider(r));
  }

  getProvider(id: string): ProviderRow | null {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapProvider(row) : null;
  }

  createProvider(input: {
    id?: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    enabled?: boolean;
    priority?: number;
  }): ProviderRow {
    const now = Date.now();
    const id = input.id?.trim() || uuid();
    this.db
      .prepare(
        `INSERT INTO providers (id, name, base_url, api_key, enabled, priority, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'unknown', ?, ?)`,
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
      updatedAt: Date.now(),
    };
    this.db
      .prepare(
        `UPDATE providers SET name=?, base_url=?, api_key=?, enabled=?, priority=?, status=?,
           cooldown_until=?, last_error=?, updated_at=? WHERE id=?`,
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
        id,
      );
    return this.getProvider(id);
  }

  deleteProvider(id: string): boolean {
    const res = this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  recordProviderSuccess(id: string, latencyMs: number): void {
    this.db
      .prepare(
        `UPDATE providers SET status='ok', cooldown_until=NULL, last_error=NULL, last_checked_at=?,
           last_latency_ms=?, success_count=success_count+1, updated_at=? WHERE id=?`,
      )
      .run(Date.now(), latencyMs, Date.now(), id);
  }

  recordProviderFailure(id: string, status: number | null, error: string, cooldownMs: number): void {
    const now = Date.now();
    const rateLimited = status === 429 || status === 503 || status === 529 || (status !== null && status >= 500);
    this.db
      .prepare(
        `UPDATE providers SET status=?, cooldown_until=?, last_error=?, last_checked_at=?,
           failure_count=failure_count+1, updated_at=? WHERE id=?`,
      )
      .run(
        rateLimited ? 'cooldown' : 'error',
        rateLimited ? now + cooldownMs : null,
        error.slice(0, 500),
        now,
        now,
        id,
      );
  }

  /* -------------------------------------------------------------------- models */

  private mapModel(row: Row): ModelRow {
    return {
      id: String(row.id),
      name: String(row.name),
      providerId: strOrNull(row.provider_id),
      contextLength: numOrNull(row.context_length),
      maxOutputTokens: numOrNull(row.max_output_tokens),
      capabilities: parseJson<ModelCapabilities>(row.capabilities, {
        tools: true,
        input: ['text'],
        output: ['text'],
        temperature: true,
      }),
      reasoning: parseJson<ModelReasoning>(row.reasoning, { supported: false, efforts: [], defaultEffort: null }),
      enabled: bool(row.enabled),
      source: String(row.source) === 'sync' ? 'sync' : 'manual',
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at),
    };
  }

  listModels(): ModelRow[] {
    const rows = this.db.prepare('SELECT * FROM models ORDER BY id ASC').all() as Row[];
    return rows.map((r) => this.mapModel(r));
  }

  getModel(id: string): ModelRow | null {
    const row = this.db.prepare('SELECT * FROM models WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapModel(row) : null;
  }

  upsertModel(input: {
    id: string;
    name?: string;
    providerId?: string | null;
    contextLength?: number | null;
    maxOutputTokens?: number | null;
    capabilities?: ModelCapabilities;
    reasoning?: ModelReasoning;
    enabled?: boolean;
    source?: 'sync' | 'manual';
  }): { row: ModelRow; created: boolean } {
    const existing = this.getModel(input.id);
    const now = Date.now();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO models (id, name, provider_id, context_length, max_output_tokens, capabilities, reasoning, enabled, source, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.id,
          input.name ?? input.id,
          input.providerId ?? null,
          input.contextLength ?? null,
          input.maxOutputTokens ?? null,
          JSON.stringify(input.capabilities ?? { tools: true, input: ['text'], output: ['text'], temperature: true }),
          JSON.stringify(input.reasoning ?? { supported: false, efforts: [], defaultEffort: null }),
          input.enabled === false ? 0 : 1,
          input.source ?? 'manual',
          now,
          now,
        );
      return { row: this.getModel(input.id)!, created: true };
    }
    this.db
      .prepare(
        `UPDATE models SET name=?, provider_id=?, context_length=?, max_output_tokens=?, capabilities=?, reasoning=?,
           enabled=?, source=?, updated_at=? WHERE id=?`,
      )
      .run(
        input.name ?? existing.name,
        input.providerId === undefined ? existing.providerId : input.providerId,
        input.contextLength === undefined ? existing.contextLength : input.contextLength,
        input.maxOutputTokens === undefined ? existing.maxOutputTokens : input.maxOutputTokens,
        JSON.stringify(input.capabilities ?? existing.capabilities),
        JSON.stringify(input.reasoning ?? existing.reasoning),
        (input.enabled ?? existing.enabled) ? 1 : 0,
        input.source ?? existing.source,
        now,
        input.id,
      );
    return { row: this.getModel(input.id)!, created: false };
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
    this.db
      .prepare(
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
    const res = this.db.prepare('DELETE FROM models WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  deleteAllModels(): number {
    const res = this.db.prepare('DELETE FROM models').run();
    return Number(res.changes);
  }

  enabledModelIds(): string[] {
    const rows = this.db.prepare('SELECT id FROM models WHERE enabled = 1').all() as Row[];
    return rows.map((r) => String(r.id));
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
    };
  }

  listApiKeys(): ApiKeyRow[] {
    const rows = this.db.prepare('SELECT * FROM api_keys ORDER BY created_at DESC').all() as Row[];
    return rows.map((r) => this.mapApiKey(r));
  }

  hasActiveApiKey(): boolean {
    const row = this.db
      .prepare('SELECT COUNT(*) AS c FROM api_keys WHERE enabled = 1 AND revoked_at IS NULL')
      .get() as Row;
    return num(row.c) > 0;
  }

  createApiKey(name: string): { row: ApiKeyRow; plaintext: string } {
    const plaintext = generateApiKey();
    const id = uuid();
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO api_keys (id, name, key_hash, key_prefix, key_suffix, enabled, request_count, created_at)
         VALUES (?, ?, ?, ?, ?, 1, 0, ?)`,
      )
      .run(id, name, hashApiKey(plaintext), plaintext.slice(0, 8), plaintext.slice(-4), now);
    return { row: this.getApiKey(id)!, plaintext };
  }

  getApiKey(id: string): ApiKeyRow | null {
    const row = this.db.prepare('SELECT * FROM api_keys WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapApiKey(row) : null;
  }

  findApiKeyByPlaintext(plaintext: string): ApiKeyRow | null {
    const row = this.db.prepare('SELECT * FROM api_keys WHERE key_hash = ?').get(hashApiKey(plaintext)) as
      | Row
      | undefined;
    return row ? this.mapApiKey(row) : null;
  }

  updateApiKey(id: string, patch: { name?: string; enabled?: boolean; revoked?: boolean }): ApiKeyRow | null {
    const existing = this.getApiKey(id);
    if (!existing) return null;
    this.db
      .prepare('UPDATE api_keys SET name = ?, enabled = ?, revoked_at = ? WHERE id = ?')
      .run(
        patch.name ?? existing.name,
        (patch.enabled ?? existing.enabled) ? 1 : 0,
        patch.revoked ? Date.now() : patch.revoked === false ? null : existing.revokedAt,
        id,
      );
    return this.getApiKey(id);
  }

  /**
   * Replaces the plaintext hash of an existing key (rotation) while keeping the
   * id, name, counters and audit trail. Returns null for unknown ids.
   */
  rotateApiKey(id: string, plaintext: string): ApiKeyRow | null {
    const existing = this.getApiKey(id);
    if (!existing) return null;
    this.db
      .prepare('UPDATE api_keys SET key_hash = ?, key_prefix = ?, key_suffix = ? WHERE id = ?')
      .run(hashApiKey(plaintext), plaintext.slice(0, 8), plaintext.slice(-4), id);
    return this.getApiKey(id);
  }

  deleteApiKey(id: string): boolean {
    const res = this.db.prepare('DELETE FROM api_keys WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  touchApiKey(id: string): void {
    this.db
      .prepare('UPDATE api_keys SET last_used_at = ?, request_count = request_count + 1 WHERE id = ?')
      .run(Date.now(), id);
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
    };
  }

  insertLog(entry: RequestLogRow): void {
    this.db
      .prepare(
        `INSERT INTO request_logs (id, ts, key_id, key_name, provider_id, provider_name, model, surface, stream,
           status, ok, error_code, error_message, latency_ms, ttfb_ms, input_tokens, output_tokens, total_tokens,
           reasoning_tokens, cached_tokens, attempts, client_ip, user_agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
  }

  insertAttempt(entry: AttemptRow): void {
    this.db
      .prepare(
        `INSERT INTO request_attempts (id, request_id, ts, provider_id, provider_name, attempt, status, ok, error_code, error_message, latency_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
  }

  listAttempts(requestId: string): AttemptRow[] {
    const rows = this.db
      .prepare('SELECT * FROM request_attempts WHERE request_id = ? ORDER BY attempt ASC')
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
    }));
  }

  listLogs(query: LogQuery): { rows: RequestLogRow[]; total: number } {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.surface) {
      where.push('surface = ?');
      params.push(query.surface);
    }
    if (query.model) {
      where.push('model = ?');
      params.push(query.model);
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
    if (query.search) {
      // `%`/`_` in the search term must be literals, not wildcards.
      where.push(
        "(model LIKE ? ESCAPE '\\' OR key_name LIKE ? ESCAPE '\\' OR provider_name LIKE ? ESCAPE '\\' OR error_message LIKE ? ESCAPE '\\')",
      );
      const like = `%${query.search.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
      params.push(like, like, like, like);
    }
    const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db.prepare(`SELECT COUNT(*) AS c FROM request_logs ${clause}`).get(...params) as Row;
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
    const offset = Math.max(query.offset ?? 0, 0);
    const rows = this.db
      .prepare(`SELECT * FROM request_logs ${clause} ORDER BY ts DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Row[];
    return { rows: rows.map((r) => this.mapLog(r)), total: num(totalRow.c) };
  }

  getLog(id: string): RequestLogRow | null {
    const row = this.db.prepare('SELECT * FROM request_logs WHERE id = ?').get(id) as Row | undefined;
    return row ? this.mapLog(row) : null;
  }

  deleteLogsBefore(ts: number): number {
    const res = this.db.prepare('DELETE FROM request_logs WHERE ts < ?').run(ts);
    this.db.prepare('DELETE FROM request_attempts WHERE ts < ?').run(ts);
    return Number(res.changes);
  }

  clearLogs(): number {
    const res = this.db.prepare('DELETE FROM request_logs').run();
    this.db.prepare('DELETE FROM request_attempts').run();
    return Number(res.changes);
  }

  /* --------------------------------------------------------------------- stats */

  statsOverview(windowMs: number, bucketMs: number, activeRequests: number): StatsOverview {
    const since = Date.now() - windowMs;
    const totalsRow = this.db
      .prepare(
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
         FROM request_logs WHERE ts >= ?`,
      )
      .get(since) as Row;

    const latencies = (
      this.db
        .prepare('SELECT latency_ms FROM request_logs WHERE ts >= ? AND latency_ms IS NOT NULL ORDER BY latency_ms ASC')
        .all(since) as Row[]
    ).map((r) => num(r.latency_ms));
    const percentile = (p: number): number => {
      if (latencies.length === 0) return 0;
      const idx = Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length));
      return latencies[idx] ?? 0;
    };

    const seriesRows = this.db
      .prepare(
        `SELECT CAST(ts / ? AS INTEGER) * ? AS bucket,
                COUNT(*) AS requests,
                COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END), 0) AS errors,
                COALESCE(SUM(total_tokens), 0) AS tokens
         FROM request_logs WHERE ts >= ? GROUP BY bucket ORDER BY bucket ASC`,
      )
      .all(bucketMs, bucketMs, since) as Row[];

    const byModel = (
      this.db
        .prepare(
          `SELECT COALESCE(model, 'unknown') AS model, COUNT(*) AS requests, COALESCE(SUM(total_tokens),0) AS tokens,
                  COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors, COALESCE(AVG(latency_ms),0) AS avg_latency
           FROM request_logs WHERE ts >= ? GROUP BY model ORDER BY requests DESC LIMIT 12`,
        )
        .all(since) as Row[]
    ).map((r) => ({
      model: String(r.model),
      requests: num(r.requests),
      tokens: num(r.tokens),
      errors: num(r.errors),
      avgLatencyMs: Math.round(num(r.avg_latency)),
    }));

    const byProvider = (
      this.db
        .prepare(
          `SELECT COALESCE(provider_id, '') AS provider_id, COALESCE(provider_name, 'unknown') AS provider_name,
                  COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors,
                  COALESCE(AVG(latency_ms),0) AS avg_latency
           FROM request_logs WHERE ts >= ? AND provider_id IS NOT NULL GROUP BY provider_id ORDER BY requests DESC LIMIT 12`,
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
      this.db
        .prepare(
          `SELECT surface, COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors
           FROM request_logs WHERE ts >= ? GROUP BY surface`,
        )
        .all(since) as Row[]
    ).map((r) => ({ surface: String(r.surface), requests: num(r.requests), errors: num(r.errors) }));

    const byKey = (
      this.db
        .prepare(
          `SELECT COALESCE(key_id, '') AS key_id, COALESCE(key_name, 'unknown') AS key_name, COUNT(*) AS requests,
                  COALESCE(SUM(total_tokens),0) AS tokens
           FROM request_logs WHERE ts >= ? GROUP BY key_id ORDER BY requests DESC LIMIT 12`,
        )
        .all(since) as Row[]
    ).map((r) => ({
      keyId: String(r.key_id),
      keyName: String(r.key_name),
      requests: num(r.requests),
      tokens: num(r.tokens),
    }));

    const byStatus = (
      this.db
        .prepare('SELECT status, COUNT(*) AS requests FROM request_logs WHERE ts >= ? GROUP BY status ORDER BY requests DESC LIMIT 12')
        .all(since) as Row[]
    ).map((r) => ({ status: num(r.status), requests: num(r.requests) }));

    const recentErrors = (
      this.db
        .prepare(
          `SELECT ts, model, provider_name, status, error_code, error_message FROM request_logs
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

    const last60 = this.db
      .prepare(
        `SELECT COUNT(*) AS requests, COALESCE(SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END),0) AS errors
         FROM request_logs WHERE ts >= ?`,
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
        p50LatencyMs: percentile(50),
        p95LatencyMs: percentile(95),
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
    this.db
      .prepare(
        `INSERT INTO sessions (id, created_at, expires_at, last_seen_at, client_ip, user_agent) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, now, expiresAt, now, input.clientIp, input.userAgent);
    return { id: input.id, createdAt: now, expiresAt, lastSeenAt: now, clientIp: input.clientIp, userAgent: input.userAgent };
  }

  getSession(id: string): SessionRow | null {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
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
    this.db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(Date.now(), id);
  }

  deleteSession(id: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
  }

  deleteAllSessions(): void {
    this.db.prepare('DELETE FROM sessions').run();
  }

  /** Deletes every session except `keepId` in one statement (no LIMIT 50 pitfall). */
  deleteOtherSessions(keepId: string | null): number {
    const result =
      keepId === null
        ? this.db.prepare('DELETE FROM sessions').run()
        : this.db.prepare('DELETE FROM sessions WHERE id <> ?').run(keepId);
    return Number(result.changes);
  }

  purgeExpiredSessions(): void {
    this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  }

  listSessions(): SessionRow[] {
    const rows = this.db.prepare('SELECT * FROM sessions ORDER BY last_seen_at DESC LIMIT 50').all() as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      createdAt: num(r.created_at),
      expiresAt: num(r.expires_at),
      lastSeenAt: num(r.last_seen_at),
      clientIp: strOrNull(r.client_ip),
      userAgent: strOrNull(r.user_agent),
    }));
  }

  /* --------------------------------------------------------------------- audit */

  deleteAuditBefore(ts: number): number {
    const result = this.db.prepare('DELETE FROM audit_logs WHERE ts < ?').run(ts);
    return Number(result.changes);
  }

  audit(actor: string, action: string, target: string | null, detail: string | null): void {
    this.db
      .prepare('INSERT INTO audit_logs (id, ts, actor, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uuid(), Date.now(), actor, action, target, detail);
  }

  listAudit(limit = 100): AuditRow[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY ts DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 500)) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      ts: num(r.ts),
      actor: String(r.actor),
      action: String(r.action),
      target: strOrNull(r.target),
      detail: strOrNull(r.detail),
    }));
  }

  tableCounts(): Record<string, number> {
    const tables = ['providers', 'models', 'api_keys', 'request_logs', 'sessions'];
    const out: Record<string, number> = {};
    for (const table of tables) {
      const row = this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as Row;
      out[table] = num(row.c);
    }
    return out;
  }
}
