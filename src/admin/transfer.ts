/**
 * `/admin/api/settings/export` and `/admin/api/settings/import` — full configuration
 * backup and restore: settings (including the dashboard password hash), providers,
 * models and gateway API keys. Request logs, audit rows and sessions are never part of a
 * snapshot, and both directions require the dashboard password again.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import type { AppContext } from '../core/context.js';
import { verifyDashboardPasswordAsync } from '../core/seed.js';
import {
  DEFAULT_SETTINGS,
  KNOWN_SETTING_KEYS,
  SETTING_MODELS_SYNC_PROVIDER_ID,
  SETTING_MODELS_SYNCED_AT,
  type SnapshotCounts,
  type SnapshotData,
} from '../db/repos.js';
import type {
  ApiKeyRow,
  ModelCapabilities,
  ModelReasoning,
  ModelRow,
  ProviderRow,
  ProviderStatus,
} from '../types.js';
import { isValidScryptHash } from '../util/crypto.js';
import {
  parseModelCapabilitiesStrict,
  parseModelReasoningStrict,
} from '../util/models.js';
import { resetRotationCursor } from '../gateway/rotation.js';
import { resetKeyRateLimiter } from '../gateway/key-limits.js';
import { resetAuthFailureThrottle } from '../gateway/ip-throttle.js';
import { resetApiKeyTouchThrottle } from '../gateway/auth.js';
import { resetModelAffinity } from '../gateway/model-affinity.js';
import { bumpConfigGeneration } from './config-generation.js';
import { clearHeartbeatMemo, clearStatsCache } from './stats.js';
import {
  ADMIN_VERSION,
  ADMIN_IMPORT_BODY_LIMIT,
  ADMIN_ROUTE_LIMITS,
  HttpError,
  MAX_PROVIDER_BASE_URL_CHARS,
  MAX_PROVIDER_ID_CHARS,
  asBool,
  asString,
  assertApiKey,
  assertNoControlChars,
  assertPasswordLength,
  assertPublicProviderUrl,
  assertPublicProviderUrlResolved,
  audit,
  fail,
  httpBaseUrl,
  jsonBody,
  keyAllowedModelsImportFrom,
  keyExpiresAtImportFrom,
  keyNameFrom,
  keyRateLimitImportFrom,
  keyQuotaLimitFrom,
  modelAliasesFrom,
  providerConcurrencyFrom,
  providerHeadersFrom,
  providerWeightFrom,
  MAX_KEY_DAILY_REQUEST_LIMIT,
  MAX_KEY_TOKEN_LIMIT,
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

const MAX_SNAPSHOT_PROVIDERS = 500;
const MAX_SNAPSHOT_MODELS = 20_000;
const MAX_SNAPSHOT_KEYS = 1_000;
const ENCRYPTED_KIND = 'opencode-router.settings.encrypted';
const ENCRYPTED_VERSION = 1;
const BACKUP_N = 16_384;
const BACKUP_R = 8;
const BACKUP_P = 1;

function encryptSnapshot(snapshot: SettingsSnapshot, password: string): Record<string, unknown> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(password, salt, 32, { N: BACKUP_N, r: BACKUP_R, p: BACKUP_P });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${ENCRYPTED_KIND}:${ENCRYPTED_VERSION}`));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(snapshot), 'utf8'), cipher.final()]);
  return {
    kind: ENCRYPTED_KIND,
    version: ENCRYPTED_VERSION,
    kdf: { name: 'scrypt', N: BACKUP_N, r: BACKUP_R, p: BACKUP_P, salt: salt.toString('base64url') },
    cipher: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: cipher.getAuthTag().toString('base64url'),
    data: ciphertext.toString('base64url'),
  };
}

function decryptSnapshot(envelope: Record<string, unknown>, password: string): unknown {
  if (envelope.version !== ENCRYPTED_VERSION || envelope.cipher !== 'aes-256-gcm') {
    fail(400, 'invalid_request', 'Unsupported encrypted backup format');
  }
  const kdf = envelope.kdf as Record<string, unknown> | undefined;
  if (
    !kdf ||
    kdf.name !== 'scrypt' ||
    kdf.N !== BACKUP_N ||
    kdf.r !== BACKUP_R ||
    kdf.p !== BACKUP_P ||
    typeof kdf.salt !== 'string' ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.data !== 'string'
  ) {
    fail(400, 'invalid_request', 'Malformed encrypted backup');
  }
  try {
    const key = scryptSync(password, Buffer.from(kdf.salt, 'base64url'), 32, {
      N: BACKUP_N,
      r: BACKUP_R,
      p: BACKUP_P,
    });
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64url'));
    decipher.setAAD(Buffer.from(`${ENCRYPTED_KIND}:${ENCRYPTED_VERSION}`));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64url'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(plaintext) as unknown;
  } catch {
    fail(400, 'invalid_request', 'Encrypted backup could not be decrypted with this password');
  }
}

/**
 * Settings the admin API persists on its own (model-sync bookkeeping). They are not part
 * of `DEFAULT_SETTINGS`, but `allSettings()` exports them, so a restore must accept them
 * instead of rejecting its own file.
 */
const INTERNAL_SETTING_KEYS: ReadonlySet<string> = new Set([
  SETTING_MODELS_SYNCED_AT,
  SETTING_MODELS_SYNC_PROVIDER_ID,
]);

/**
 * A1: snapshot keys that bypass the PATCH range table on purpose. The dashboard
 * password hash is not a range-checked value (it has its own format validator), and the
 * two internal bookkeeping keys are written by the sync path itself.
 */
const RAW_SETTING_KEYS: ReadonlySet<string> = new Set(['dashboard_password_hash', ...INTERNAL_SETTING_KEYS]);

const PROVIDER_STATUSES: ReadonlySet<ProviderStatus> = new Set<ProviderStatus>([
  'unknown',
  'ok',
  'error',
  'cooldown',
]);

interface SettingsSnapshot {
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

/**
 * B-14: import runs the exact same strict capabilities/reasoning validators as the
 * manual routes and the provider normalizer, so an exported snapshot always round-trips.
 */
function parseCapabilities(value: unknown, field: string): ModelCapabilities {
  const parsed = parseModelCapabilitiesStrict(value, field);
  if (!parsed.ok) fail(400, 'invalid_request', parsed.error);
  return parsed.value;
}

function parseReasoning(value: unknown, field: string): ModelReasoning {
  const parsed = parseModelReasoningStrict(value, field);
  if (!parsed.ok) fail(400, 'invalid_request', parsed.error);
  return parsed.value;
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
      headers: providerHeadersFrom(entry.headers) ?? {},
      modelAliases: modelAliasesFrom(entry.modelAliases) ?? {},
      maxConcurrency: providerConcurrencyFrom(entry.maxConcurrency) ?? 0,
      weight: providerWeightFrom(entry.weight) ?? 1,
    };
  });
}

function parseModels(value: unknown, providerIds: ReadonlySet<string>): ModelRow[] {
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
    const providerId = entry.providerId === undefined || entry.providerId === null
      ? null
      : requireField(entry.providerId, `${field}.providerId`, MAX_PROVIDER_ID_CHARS);
    if (providerId !== null && !providerIds.has(providerId)) {
      fail(400, 'invalid_request', `${field}.providerId references an unknown provider`);
    }
    if (source === 'sync' && providerId === null) {
      fail(400, 'invalid_request', `${field}.providerId is required for synced models`);
    }
    return {
      id,
      name: rawName ?? id,
      providerId,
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
    const revokedAt = optionalTimestamp(entry.revokedAt, `${field}.revokedAt`);
    const enabled = optionalFlag(entry.enabled, `${field}.enabled`, true);
    if (enabled && revokedAt !== null) {
      fail(400, 'invalid_request', `${field} cannot be enabled after it was revoked`);
    }
    return {
      id,
      // A9: same cap as POST/PATCH /keys.
      name: keyNameFrom(entry.name, `${field}.name`),
      keyHash,
      keyPrefix: requireField(entry.keyPrefix, `${field}.keyPrefix`, 16),
      keySuffix: requireField(entry.keySuffix, `${field}.keySuffix`, 16),
      enabled,
      requestCount: requireCount(entry.requestCount, `${field}.requestCount`, 0),
      lastUsedAt: optionalTimestamp(entry.lastUsedAt, `${field}.lastUsedAt`),
      createdAt: requireTimestamp(entry.createdAt, `${field}.createdAt`, now),
      revokedAt,
      // C3: the same validators as POST/PATCH /keys, so a budget or allowlist the admin
      // routes accept always re-imports. An older snapshot without the fields falls back
      // to "unlimited / every model" instead of being refused.
      rateLimitRpm: keyRateLimitImportFrom(entry.rateLimitRpm, `${field}.rateLimitRpm`),
      allowedModels: keyAllowedModelsImportFrom(entry.allowedModels, `${field}.allowedModels`),
      // F-01: key expiry is part of the snapshot row; older snapshots omit it.
      expiresAt: keyExpiresAtImportFrom(entry.expiresAt, `${field}.expiresAt`),
      dailyRequestLimit:
        keyQuotaLimitFrom(entry.dailyRequestLimit, `${field}.dailyRequestLimit`, MAX_KEY_DAILY_REQUEST_LIMIT, true) ?? 0,
      dailyTokenLimit:
        keyQuotaLimitFrom(entry.dailyTokenLimit, `${field}.dailyTokenLimit`, MAX_KEY_TOKEN_LIMIT, true) ?? 0,
      monthlyTokenLimit:
        keyQuotaLimitFrom(entry.monthlyTokenLimit, `${field}.monthlyTokenLimit`, MAX_KEY_TOKEN_LIMIT, true) ?? 0,
    };
  });
}

/** Validates a whole snapshot document; throws `HttpError(400)` on the first problem. */
function parseSnapshot(ctx: AppContext, raw: unknown): SnapshotData {
  if (!isRecord(raw)) fail(400, 'invalid_request', 'data must be an object');
  if (raw.kind !== SNAPSHOT_KIND) {
    fail(400, 'invalid_request', `data.kind must be "${SNAPSHOT_KIND}"`);
  }
  if (raw.version !== SNAPSHOT_VERSION) {
    fail(400, 'invalid_request', `data.version must be ${SNAPSHOT_VERSION}`);
  }
  const currentHash = ctx.repo.getSetting('dashboard_password_hash') ?? '';
  const providers = parseProviders(raw.providers, ctx);
  const providerIds = new Set(providers.map((provider) => provider.id));
  return {
    settings: parseSettings(raw.settings, currentHash),
    providers,
    models: parseModels(raw.models, providerIds),
    apiKeys: parseApiKeys(raw.apiKeys),
  };
}

function buildSnapshot(ctx: AppContext): SettingsSnapshot {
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
const inFlightTransfers = new Map<string, number>();

/** Test helper: forget every recorded transfer password failure. */
export function resetTransferAttempts(): void {
  transferAttempts.clear();
  inFlightTransfers.clear();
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
function transferRateLimit(sessionId: string | null, now: number): number {
  if (sessionId === null) return 0;
  const record = transferAttempts.get(sessionId);
  if (!record || now - record.firstAt >= TRANSFER_WINDOW_MS) {
    transferAttempts.delete(sessionId);
  }
  const active = transferAttempts.get(sessionId);
  const pending = inFlightTransfers.get(sessionId) ?? 0;
  const count = (active?.count ?? 0) + pending;
  if (count < TRANSFER_MAX_ATTEMPTS) return 0;
  const firstAt = active?.firstAt ?? now;
  return Math.max(1, Math.ceil((firstAt + TRANSFER_WINDOW_MS - now) / 1000));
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
 * Reserves one password-verification slot after checking the shared limit. The check and
 * reservation are synchronous, so concurrent requests cannot all pass the limit before
 * the first scrypt callback records a failure.
 */
export function reservePasswordAttempt(
  ctx: AppContext,
  sessionId: string | null,
  action: string,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  assertPasswordAttemptAllowed(ctx, sessionId, action, request, reply);
  if (sessionId !== null) {
    inFlightTransfers.set(sessionId, (inFlightTransfers.get(sessionId) ?? 0) + 1);
  }
}

/** Releases the reservation and records the failure only when verification failed. */
export function finishPasswordAttempt(sessionId: string | null, failed: boolean, now = Date.now()): void {
  if (sessionId === null) return;
  const pending = inFlightTransfers.get(sessionId) ?? 0;
  if (pending <= 1) inFlightTransfers.delete(sessionId);
  else inFlightTransfers.set(sessionId, pending - 1);
  if (failed) recordTransferFailure(sessionId, now);
}

/**
 * Both directions re-ask for the dashboard password, because the snapshot it hands out —
 * or takes in — contains every credential the instance holds.
 */
async function confirmPassword(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  action: string,
): Promise<string> {
  const sessionId = request.adminSession?.id ?? null;
  const now = Date.now();
  reservePasswordAttempt(ctx, sessionId, action, request, reply);
  const body = jsonBody(request);
  const password = asString(body.password);
  if (!password) {
    finishPasswordAttempt(sessionId, false, now);
    fail(400, 'invalid_request', 'password is required');
  }
  try {
    assertPasswordLength(password, 'password');
  } catch (error) {
    finishPasswordAttempt(sessionId, false, now);
    throw error;
  }
  let verified = false;
  try {
    verified = await verifyDashboardPasswordAsync(ctx, password);
  } catch (error) {
    finishPasswordAttempt(sessionId, false, now);
    throw error;
  }
  if (!verified) {
    finishPasswordAttempt(sessionId, true, now);
    audit(ctx, `${action}.denied`, null, 'invalid password', request);
    throw new HttpError(401, 'invalid_password', 'Invalid password');
  }
  finishPasswordAttempt(sessionId, false, now);
  clearTransferAttempts(sessionId);
  return password;
}

export function registerTransferRoutes(scope: FastifyInstance, ctx: AppContext): void {
  // Credentials-only body (I-04): the snapshot comes back in the response, not the request.
  scope.post('/settings/export', ADMIN_ROUTE_LIMITS.credentials, async (request, reply) => {
    const password = await confirmPassword(ctx, request, reply, 'settings.export');
    const snapshot = buildSnapshot(ctx);
    if (
      snapshot.providers.length > MAX_SNAPSHOT_PROVIDERS ||
      snapshot.models.length > MAX_SNAPSHOT_MODELS ||
      snapshot.apiKeys.length > MAX_SNAPSHOT_KEYS
    ) {
      fail(
        413,
        'payload_too_large',
        'The configuration exceeds the import limits (500 providers, 20000 models, 1000 keys); export was not created',
      );
    }
    const encrypt = jsonBody(request).encrypt === true;
    const output = encrypt ? encryptSnapshot(snapshot, password) : snapshot;
    const serialized = JSON.stringify(output, null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > ADMIN_IMPORT_BODY_LIMIT - 1024) {
      fail(
        413,
        'payload_too_large',
        'The configuration snapshot exceeds the 16 MiB import-body limit; export was not created',
      );
    }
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
    return reply.send(serialized);
  });

  // I-04: the one admin mutation that legitimately carries a large JSON snapshot.
  scope.post('/settings/import', ADMIN_ROUTE_LIMITS.import, async (request, reply) => {
    const password = await confirmPassword(ctx, request, reply, 'settings.import');
    const body = jsonBody(request);
    const rawData = body.data;
    const importedData =
      rawData !== null &&
      typeof rawData === 'object' &&
      !Array.isArray(rawData) &&
      (rawData as Record<string, unknown>).kind === ENCRYPTED_KIND
        ? decryptSnapshot(rawData as Record<string, unknown>, password)
        : rawData;
    const snapshot = parseSnapshot(ctx, importedData);
    for (const provider of snapshot.providers) {
      await assertPublicProviderUrlResolved(provider.baseUrl, ctx.config.providerAllowPrivateHosts);
    }
    // B-13: a restore replaces the whole catalog; any sync still probing upstream must
    // abort when it resumes instead of writing pre-import results over this snapshot.
    bumpConfigGeneration();
    const { counts, sessionsRevoked } = ctx.repo.transaction(() => {
      const restored: SnapshotCounts = ctx.repo.restoreSnapshot(snapshot);
      const revoked = ctx.repo.deleteOtherSessions(request.adminSession?.id ?? null);
      return { counts: restored, sessionsRevoked: revoked };
    });
    // A5: the tables were replaced wholesale, so every process-level view of them must
    // be dropped in the same request: the ~2 s stats TTL caches, the round-robin cursor
    // (its index may no longer exist) and the transfer-rate-limit buckets, whose keys
    // are session ids that this import is about to revoke.
    clearStatsCache();
    clearHeartbeatMemo();
    resetRotationCursor();
    resetTransferAttempts();
    resetKeyRateLimiter();
    resetAuthFailureThrottle();
    resetApiKeyTouchThrottle();
    resetModelAffinity();
    ctx.metricsCache = undefined;
    // A restored snapshot can carry a different password: keep the current session (the
    // operator just proved the password) and revoke every other one.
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
