/**
 * `/admin/api/settings/export` and `/admin/api/settings/import` — full configuration
 * backup and restore: settings (including the dashboard password hash), providers,
 * models and gateway API keys. Request logs, audit rows and sessions are never part of a
 * snapshot, and both directions require the dashboard password again.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import { verifyDashboardPassword } from '../core/seed.js';
import { DEFAULT_SETTINGS, KNOWN_SETTING_KEYS, type SnapshotCounts, type SnapshotData } from '../db/repos.js';
import type {
  ApiKeyRow,
  ModelCapabilities,
  ModelReasoning,
  ModelRow,
  ProviderRow,
  ProviderStatus,
} from '../types.js';
import { SETTING_MODELS_SYNC_PROVIDER_ID, SETTING_MODELS_SYNCED_AT } from './sync.js';
import { isValidScryptHash } from '../util/crypto.js';
import { resetRotationCursor } from '../gateway/rotation.js';
import { clearHeartbeatMemo, clearStatsCache } from './stats.js';
import {
  ADMIN_VERSION,
  HttpError,
  MAX_PROVIDER_BASE_URL_CHARS,
  MAX_PROVIDER_ID_CHARS,
  asBool,
  asString,
  assertApiKey,
  assertNoControlChars,
  assertPasswordLength,
  assertPublicProviderUrl,
  audit,
  fail,
  httpBaseUrl,
  jsonBody,
  keyAllowedModelsImportFrom,
  keyNameFrom,
  keyRateLimitImportFrom,
  modelIdFrom,
  modelNameFrom,
  optionalStrictInt,
  priorityFrom,
  providerIdFrom,
  providerNameFrom,
  strictInt,
  validateSetting,
} from './util.js';

/** Identifies the file so a JSON document from anywhere else is rejected up front. */
export const SNAPSHOT_KIND = 'opencode-router.settings';
export const SNAPSHOT_VERSION = 1;

/**
 * Configuration-only payloads stay small (thousands of models fit in a few MiB), so the
 * import route caps the body well below the global media-friendly `BODY_LIMIT`.
 */
export const MAX_IMPORT_BYTES = 16 * 1024 * 1024;

export const MAX_SNAPSHOT_PROVIDERS = 500;
export const MAX_SNAPSHOT_MODELS = 20_000;
export const MAX_SNAPSHOT_KEYS = 1_000;

/**
 * Settings the admin API persists on its own (model-sync bookkeeping). They are not part
 * of `DEFAULT_SETTINGS`, but `allSettings()` exports them, so a restore must accept them
 * instead of rejecting its own file.
 */
export const INTERNAL_SETTING_KEYS: ReadonlySet<string> = new Set([
  SETTING_MODELS_SYNCED_AT,
  SETTING_MODELS_SYNC_PROVIDER_ID,
]);

/**
 * A1: snapshot keys that bypass the PATCH range table on purpose. The dashboard
 * password hash is not a range-checked value (it has its own format validator), and the
 * two internal bookkeeping keys are written by the sync path itself.
 */
const RAW_SETTING_KEYS: ReadonlySet<string> = new Set(['dashboard_password_hash', ...INTERNAL_SETTING_KEYS]);

export const PROVIDER_STATUSES: ReadonlySet<ProviderStatus> = new Set<ProviderStatus>([
  'unknown',
  'ok',
  'error',
  'cooldown',
]);

export interface SettingsSnapshot {
  kind: string;
  version: number;
  exportedAt: number;
  app: { name: string; version: string };
  settings: Record<string, string>;
  providers: ProviderRow[];
  models: ModelRow[];
  apiKeys: ApiKeyRow[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireField(value: unknown, field: string, maxLength: number): string {
  const parsed = asString(value);
  if (!parsed) fail(400, 'invalid_request', `${field} is required`);
  if (parsed.length > maxLength) {
    fail(400, 'invalid_request', `${field} must be at most ${maxLength} characters`);
  }
  assertNoControlChars(parsed, field);
  return parsed;
}

function optionalFlag(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const parsed = asBool(value);
  if (parsed === null) fail(400, 'invalid_request', `${field} must be true or false`);
  return parsed;
}

function requireCount(value: unknown, field: string, fallback: number): number {
  return strictInt(value, field, fallback);
}

function requireTimestamp(value: unknown, field: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  return strictInt(value, field, fallback);
}

/**
 * A12: absent/null stays null, but a value that is present and unparsable (or
 * fractional) is a `400` instead of being silently dropped like an absent one.
 */
function optionalTimestamp(value: unknown, field: string): number | null {
  return optionalStrictInt(value, field);
}

function requireArray(value: unknown, field: string, max: number): unknown[] {
  if (!Array.isArray(value)) fail(400, 'invalid_request', `${field} must be an array`);
  if (value.length > max) fail(400, 'invalid_request', `${field} must contain at most ${max} entries`);
  return value;
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) {
    fail(400, 'invalid_request', `${field} must be an array of at most 16 strings`);
  }
  return value.map((entry, index) => requireField(entry, `${field}[${index}]`, 32));
}

function parseCapabilities(value: unknown, field: string): ModelCapabilities {
  if (value === undefined) {
    return { tools: true, input: ['text'], output: ['text'], temperature: true };
  }
  if (!isRecord(value)) fail(400, 'invalid_request', `${field} must be an object`);
  return {
    tools: optionalFlag(value.tools, `${field}.tools`, true),
    input: value.input === undefined ? ['text'] : stringList(value.input, `${field}.input`),
    output: value.output === undefined ? ['text'] : stringList(value.output, `${field}.output`),
    temperature: optionalFlag(value.temperature, `${field}.temperature`, true),
  };
}

function parseReasoning(value: unknown, field: string): ModelReasoning {
  if (value === undefined) return { supported: false, efforts: [], defaultEffort: null };
  if (!isRecord(value)) fail(400, 'invalid_request', `${field} must be an object`);
  const defaultEffort = value.defaultEffort === undefined || value.defaultEffort === null
    ? null
    : requireField(value.defaultEffort, `${field}.defaultEffort`, 32);
  return {
    supported: optionalFlag(value.supported, `${field}.supported`, false),
    efforts: stringList(value.efforts, `${field}.efforts`),
    defaultEffort,
  };
}

function parseSettings(value: unknown, currentHash: string): Record<string, string> {
  if (!isRecord(value)) fail(400, 'invalid_request', 'data.settings must be an object');
  const settings: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key) && !INTERNAL_SETTING_KEYS.has(key)) {
      fail(400, 'invalid_request', `data.settings.${key} is not a known setting`);
    }
    if (typeof raw !== 'string') fail(400, 'invalid_request', `data.settings.${key} must be a string`);
    if (raw.length > 500) fail(400, 'invalid_request', `data.settings.${key} is too long`);
    if (key === 'dashboard_password_hash') {
      // P03: a hash outside the verifiable scrypt band would either accept every password
      // (empty derived key) or throw on every login (absurd N/r/p). Refuse the snapshot
      // instead of persisting a dashboard that can no longer authenticate anyone. An empty
      // value keeps the current hash (the fallback below), as documented for old snapshots.
      if (raw.length > 0 && !isValidScryptHash(raw)) {
        fail(400, 'invalid_request', 'data.settings.dashboard_password_hash is not a valid scrypt hash');
      }
      settings[key] = raw;
      continue;
    }
    if (RAW_SETTING_KEYS.has(key)) {
      settings[key] = raw;
      continue;
    }
    // A1: one validator for PATCH and import. A snapshot that would make the sweeper
    // delete every log row (`log_retention_days: "0"`) is refused here, not applied.
    const validated = validateSetting(key, raw);
    // Every key that reaches this point exists in DEFAULT_SETTINGS, so the table
    // always recognises it; a null would mean the two tables drifted.
    settings[key] = validated ?? raw;
  }
  // An export always carries the hash; if it is missing/empty, keep the current password
  // instead of silently falling back to the shipped default.
  if (!settings.dashboard_password_hash) settings.dashboard_password_hash = currentHash;
  return settings;
}

function parseProviders(value: unknown, ctx: AppContext): ProviderRow[] {
  const entries = requireArray(value, 'data.providers', MAX_SNAPSHOT_PROVIDERS);
  const seen = new Set<string>();
  return entries.map((entry, index) => {
    const field = `data.providers[${index}]`;
    if (!isRecord(entry)) fail(400, 'invalid_request', `${field} must be an object`);
    // A9: id/name/priority/baseUrl run the same validators as POST/PATCH /providers,
    // so an exported snapshot always re-imports and an import cannot install state
    // the admin routes would refuse.
    const id = providerIdFrom(entry.id, `${field}.id`);
    if (seen.has(id)) fail(400, 'invalid_request', `${field}.id "${id}" is duplicated`);
    seen.add(id);
    // Length/control-character gate first, then the same scheme/userinfo checks the
    // admin routes apply (`httpBaseUrl` returns the normalized, slash-stripped URL).
    const baseUrl = httpBaseUrl(requireField(entry.baseUrl, `${field}.baseUrl`, MAX_PROVIDER_BASE_URL_CHARS));
    // The SSRF guard still applies to a restore: a snapshot must not smuggle in a URL the
    // current deployment is configured to refuse.
    assertPublicProviderUrl(baseUrl, ctx.config.providerAllowPrivateHosts);
    // A6: the same header-bound key rules as POST/PATCH /providers, or an imported row
    // could make every proxied request fail with a 502 invalid_provider_credentials.
    const apiKey = requireField(entry.apiKey, `${field}.apiKey`, 4_096);
    assertApiKey(apiKey, `${field}.apiKey`);
    const status = asString(entry.status) ?? 'unknown';
    if (!PROVIDER_STATUSES.has(status as ProviderStatus)) {
      fail(400, 'invalid_request', `${field}.status must be one of ${[...PROVIDER_STATUSES].join(', ')}`);
    }
    const now = Date.now();
    return {
      id,
      name: providerNameFrom(entry.name, `${field}.name`),
      baseUrl,
      apiKey,
      enabled: optionalFlag(entry.enabled, `${field}.enabled`, true),
      priority:
        entry.priority === undefined ? 100 : priorityFrom(entry.priority, `${field}.priority`),
      status: status as ProviderStatus,
      cooldownUntil: optionalTimestamp(entry.cooldownUntil, `${field}.cooldownUntil`),
      lastError: entry.lastError === undefined || entry.lastError === null
        ? null
        : requireField(entry.lastError, `${field}.lastError`, 500),
      lastCheckedAt: optionalTimestamp(entry.lastCheckedAt, `${field}.lastCheckedAt`),
      lastLatencyMs: optionalTimestamp(entry.lastLatencyMs, `${field}.lastLatencyMs`),
      successCount: requireCount(entry.successCount, `${field}.successCount`, 0),
      failureCount: requireCount(entry.failureCount, `${field}.failureCount`, 0),
      createdAt: requireTimestamp(entry.createdAt, `${field}.createdAt`, now),
      updatedAt: requireTimestamp(entry.updatedAt, `${field}.updatedAt`, now),
    };
  });
}

function parseModels(value: unknown): ModelRow[] {
  const entries = requireArray(value, 'data.models', MAX_SNAPSHOT_MODELS);
  const seen = new Set<string>();
  return entries.map((entry, index) => {
    const field = `data.models[${index}]`;
    if (!isRecord(entry)) fail(400, 'invalid_request', `${field} must be an object`);
    // A9: same caps as POST/PATCH /models.
    const id = modelIdFrom(entry.id, `${field}.id`);
    if (seen.has(id)) fail(400, 'invalid_request', `${field}.id "${id}" is duplicated`);
    seen.add(id);
    const source = entry.source === undefined ? 'manual' : requireField(entry.source, `${field}.source`, 16);
    if (source !== 'sync' && source !== 'manual') {
      fail(400, 'invalid_request', `${field}.source must be sync or manual`);
    }
    const now = Date.now();
    const rawName = entry.name === undefined || entry.name === null ? null : modelNameFrom(entry.name, `${field}.name`);
    return {
      id,
      name: rawName ?? id,
      providerId: entry.providerId === undefined || entry.providerId === null
        ? null
        : requireField(entry.providerId, `${field}.providerId`, MAX_PROVIDER_ID_CHARS),
      contextLength: optionalTimestamp(entry.contextLength, `${field}.contextLength`),
      maxOutputTokens: optionalTimestamp(entry.maxOutputTokens, `${field}.maxOutputTokens`),
      capabilities: parseCapabilities(entry.capabilities, `${field}.capabilities`),
      reasoning: parseReasoning(entry.reasoning, `${field}.reasoning`),
      enabled: optionalFlag(entry.enabled, `${field}.enabled`, true),
      source,
      createdAt: requireTimestamp(entry.createdAt, `${field}.createdAt`, now),
      updatedAt: requireTimestamp(entry.updatedAt, `${field}.updatedAt`, now),
    };
  });
}

function parseApiKeys(value: unknown): ApiKeyRow[] {
  const entries = requireArray(value, 'data.apiKeys', MAX_SNAPSHOT_KEYS);
  const seenIds = new Set<string>();
  const seenHashes = new Set<string>();
  return entries.map((entry, index) => {
    const field = `data.apiKeys[${index}]`;
    if (!isRecord(entry)) fail(400, 'invalid_request', `${field} must be an object`);
    const id = requireField(entry.id, `${field}.id`, 64);
    const keyHash = requireField(entry.keyHash, `${field}.keyHash`, 64);
    if (!/^[0-9a-f]{64}$/.test(keyHash)) {
      fail(400, 'invalid_request', `${field}.keyHash must be a 64-character hex SHA-256 hash`);
    }
    if (seenIds.has(id)) fail(400, 'invalid_request', `${field}.id "${id}" is duplicated`);
    if (seenHashes.has(keyHash)) fail(400, 'invalid_request', `${field}.keyHash is duplicated`);
    seenIds.add(id);
    seenHashes.add(keyHash);
    const now = Date.now();
    return {
      id,
      // A9: same cap as POST/PATCH /keys.
      name: keyNameFrom(entry.name, `${field}.name`),
      keyHash,
      keyPrefix: requireField(entry.keyPrefix, `${field}.keyPrefix`, 16),
      keySuffix: requireField(entry.keySuffix, `${field}.keySuffix`, 16),
      enabled: optionalFlag(entry.enabled, `${field}.enabled`, true),
      requestCount: requireCount(entry.requestCount, `${field}.requestCount`, 0),
      lastUsedAt: optionalTimestamp(entry.lastUsedAt, `${field}.lastUsedAt`),
      createdAt: requireTimestamp(entry.createdAt, `${field}.createdAt`, now),
      revokedAt: optionalTimestamp(entry.revokedAt, `${field}.revokedAt`),
      // C3: the same validators as POST/PATCH /keys, so a budget or allowlist the admin
      // routes accept always re-imports. An older snapshot without the fields falls back
      // to "unlimited / every model" instead of being refused.
      rateLimitRpm: keyRateLimitImportFrom(entry.rateLimitRpm, `${field}.rateLimitRpm`),
      allowedModels: keyAllowedModelsImportFrom(entry.allowedModels, `${field}.allowedModels`),
    };
  });
}

/** Validates a whole snapshot document; throws `HttpError(400)` on the first problem. */
export function parseSnapshot(ctx: AppContext, raw: unknown): SnapshotData {
  if (!isRecord(raw)) fail(400, 'invalid_request', 'data must be an object');
  if (raw.kind !== SNAPSHOT_KIND) {
    fail(400, 'invalid_request', `data.kind must be "${SNAPSHOT_KIND}"`);
  }
  if (raw.version !== SNAPSHOT_VERSION) {
    fail(400, 'invalid_request', `data.version must be ${SNAPSHOT_VERSION}`);
  }
  const currentHash = ctx.repo.getSetting('dashboard_password_hash') ?? '';
  return {
    settings: parseSettings(raw.settings, currentHash),
    providers: parseProviders(raw.providers, ctx),
    models: parseModels(raw.models),
    apiKeys: parseApiKeys(raw.apiKeys),
  };
}

export function buildSnapshot(ctx: AppContext): SettingsSnapshot {
  const stored = ctx.repo.allSettings();
  const settings: Record<string, string> = {};
  // P05: export only keys this build knows (`DEFAULT_SETTINGS` + the internal sync keys). A
  // DB upgraded from the first release can still hold a dropped row (`log_store_bodies`);
  // `allSettings()` would merge it verbatim and `parseSettings` would then reject the file
  // produced by this very instance.
  for (const key of KNOWN_SETTING_KEYS) {
    const value = stored[key];
    if (typeof value === 'string') settings[key] = value;
  }
  return {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    exportedAt: Date.now(),
    app: { name: 'OpenCode Router', version: ADMIN_VERSION },
    settings,
    providers: ctx.repo.listProviders(),
    models: ctx.repo.listModels(),
    apiKeys: ctx.repo.listApiKeys(),
  };
}

/**
 * Wrong-password attempts allowed per dashboard session before the transfer endpoints
 * back off. A session holder guessing the dashboard password here would otherwise get an
 * unlimited oracle on the credential that guards the whole snapshot.
 */
export const TRANSFER_MAX_ATTEMPTS = 10;
export const TRANSFER_WINDOW_MS = 5 * 60 * 1000;
const transferAttempts = new Map<string, { count: number; firstAt: number }>();

/** Test helper: forget every recorded transfer password failure. */
export function resetTransferAttempts(): void {
  transferAttempts.clear();
}

/** Test helper: how many session buckets the rate limiter currently tracks. */
export function transferAttemptCount(): number {
  return transferAttempts.size;
}

/**
 * A16: entries are keyed by session id and are only mutated when the same id is seen
 * again, so a session deleted by logout/password change/revoke-all/import would leave
 * its bucket behind for the process lifetime. Prune opportunistically on every write.
 */
function pruneTransferAttempts(now: number): void {
  for (const [id, record] of transferAttempts) {
    if (now - record.firstAt >= TRANSFER_WINDOW_MS) transferAttempts.delete(id);
  }
}

/** Seconds to wait, or 0 when another attempt is allowed. */
export function transferRateLimit(sessionId: string | null, now: number): number {
  if (sessionId === null) return 0;
  const record = transferAttempts.get(sessionId);
  if (!record || now - record.firstAt >= TRANSFER_WINDOW_MS) {
    transferAttempts.delete(sessionId);
    return 0;
  }
  if (record.count < TRANSFER_MAX_ATTEMPTS) return 0;
  return Math.max(1, Math.ceil((record.firstAt + TRANSFER_WINDOW_MS - now) / 1000));
}

export function recordTransferFailure(sessionId: string | null, now: number): void {
  if (sessionId === null) return;
  pruneTransferAttempts(now);
  const record = transferAttempts.get(sessionId);
  if (!record || now - record.firstAt >= TRANSFER_WINDOW_MS) {
    transferAttempts.set(sessionId, { count: 1, firstAt: now });
    return;
  }
  record.count += 1;
}

/**
 * A10: a successful password confirmation forgets the session's bucket, so a later
 * run of wrong attempts starts from zero. Shared by the transfer routes and
 * `POST /settings/password`, since both endpoints verify the same credential.
 */
export function clearTransferAttempts(sessionId: string | null): void {
  if (sessionId !== null) transferAttempts.delete(sessionId);
}

/**
 * A10: shared gate for every endpoint that verifies the dashboard password. Returns when
 * another attempt is allowed; throws the documented `429 too_many_attempts` (+ `Retry-After`)
 * once the session's bucket is hot. Callers record their own failure/denial audit row so
 * each route keeps its existing error shape.
 */
export function assertPasswordAttemptAllowed(
  ctx: AppContext,
  sessionId: string | null,
  action: string,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const retryAfter = transferRateLimit(sessionId, Date.now());
  if (retryAfter <= 0) return;
  audit(ctx, `${action}.throttled`, null, `retryAfter=${retryAfter}s`, request);
  reply.header('retry-after', String(retryAfter));
  throw new HttpError(
    429,
    'too_many_attempts',
    `Too many failed password attempts. Try again in ${retryAfter}s.`,
  );
}

/**
 * Both directions re-ask for the dashboard password, because the snapshot it hands out —
 * or takes in — contains every credential the instance holds.
 */
function confirmPassword(ctx: AppContext, request: FastifyRequest, reply: FastifyReply, action: string): void {
  const sessionId = request.adminSession?.id ?? null;
  const now = Date.now();
  assertPasswordAttemptAllowed(ctx, sessionId, action, request, reply);
  const body = jsonBody(request);
  const password = asString(body.password);
  if (!password) fail(400, 'invalid_request', 'password is required');
  assertPasswordLength(password, 'password');
  if (!verifyDashboardPassword(ctx, password)) {
    recordTransferFailure(sessionId, now);
    audit(ctx, `${action}.denied`, null, 'invalid password', request);
    throw new HttpError(401, 'invalid_password', 'Invalid password');
  }
  clearTransferAttempts(sessionId);
}

export function registerTransferRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.post('/settings/export', async (request, reply) => {
    confirmPassword(ctx, request, reply, 'settings.export');
    const snapshot = buildSnapshot(ctx);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    audit(
      ctx,
      'settings.export',
      null,
      `providers=${snapshot.providers.length} models=${snapshot.models.length} keys=${snapshot.apiKeys.length}`,
      request,
    );
    reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="opencode-router-settings-${stamp}.json"`)
      // The body carries secrets; never let a proxy or the browser cache it.
      .header('cache-control', 'no-store');
    return reply.send(JSON.stringify(snapshot, null, 2));
  });

  scope.post('/settings/import', { bodyLimit: MAX_IMPORT_BYTES }, async (request, reply) => {
    confirmPassword(ctx, request, reply, 'settings.import');
    const body = jsonBody(request);
    const snapshot = parseSnapshot(ctx, body.data);
    const counts: SnapshotCounts = ctx.repo.restoreSnapshot(snapshot);
    // A5: the tables were replaced wholesale, so every process-level view of them must
    // be dropped in the same request: the ~2 s stats TTL caches, the round-robin cursor
    // (its index may no longer exist) and the transfer-rate-limit buckets, whose keys
    // are session ids that this import is about to revoke.
    clearStatsCache();
    clearHeartbeatMemo();
    resetRotationCursor();
    resetTransferAttempts();
    // A restored snapshot can carry a different password: keep the current session (the
    // operator just proved the password) and revoke every other one.
    const sessionsRevoked = ctx.repo.deleteOtherSessions(request.adminSession?.id ?? null);
    audit(
      ctx,
      'settings.import',
      null,
      `providers=${counts.providers} models=${counts.models} keys=${counts.apiKeys} settings=${counts.settings} sessionsRevoked=${sessionsRevoked}`,
      request,
    );
    return { ok: true, imported: counts, sessionsRevoked };
  });
}
