/**
 * Shared helpers for the admin API: error shape, body coercion, masking and
 * small view builders. Nothing here touches state outside the admin scope.
 */
import type { FastifyRequest } from 'fastify';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { AppContext } from '../core/context.js';
import { getActiveRequests } from '../core/context.js';
import type { LogQuery } from '../db/repos.js';
import type { ModelCapabilities, ModelReasoning, ProviderRow, ProviderStatus, Surface } from '../types.js';
// The model-id cap is shared with the gateway (`src/gateway/proxy.ts` rejects an
// over-long `model` before any provider attempt) and with the catalog normalizer, so
// there is exactly one declaration of the number.
import {
  MAX_MODEL_ID_CHARS,
  parseModelCapabilitiesStrict,
  parseModelReasoningStrict,
} from '../util/models.js';
import { APP_VERSION } from '../version.js';

export const ADMIN_VERSION = APP_VERSION;

/** Error carrying the `{error:{message,code}}` contract used by `/admin/api`. */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function fail(statusCode: number, code: string, message: string): never {
  throw new HttpError(statusCode, code, message);
}

export function jsonBody(request: FastifyRequest): Record<string, unknown> {
  const body = request.body;
  if (body === null || body === undefined || typeof body !== 'object' || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

export function queryOf(request: FastifyRequest): Record<string, unknown> {
  const query = request.query;
  if (query === null || typeof query !== 'object') return {};
  return query as Record<string, unknown>;
}

/**
 * O04: Fastify's default query parser turns `?model=a&model=b` into an array, and the
 * string/int coercers used to return `null`/fall back for a non-string — so a hand-built or
 * proxied URL silently dropped the filter and returned the full unfiltered table while the
 * UI showed a filter. A repeated parameter is a caller bug, so it is rejected with the same
 * `400 invalid_request` the scalar parsers already produce for junk.
 */
export function rejectRepeatedQuery(request: FastifyRequest, fields: readonly string[]): void {
  const query = queryOf(request);
  for (const field of fields) {
    if (Array.isArray(query[field])) {
      fail(400, 'invalid_request', `Query parameter "${field}" must be given at most once`);
    }
  }
}

export function asString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function asBool(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === 0) return value === 1;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'off'].includes(normalized)) return false;
  }
  return null;
}

/**
 * B-17: kept as the legacy export name, but now strict like every other admin
 * integer parser — fractional/non-canonical input returns null instead of truncating.
 */
export function asInt(value: unknown): number | null {
  return asStrictInt(value);
}

/**
 * AD-12: like `asInt` but refuses to round. Imported snapshot numbers are applied
 * verbatim, so `contextLength: 1.9` must be a `400` instead of silently becoming `1`.
 * B-14/B-17: only safe integers and canonical decimal strings qualify, so `"1e6"`,
 * `"12abc"`, `"0x10"` and values outside `Number.MAX_SAFE_INTEGER` are rejected too.
 */
export function asStrictInt(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^[+-]?\d+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/** Unlike `optionalInt`, a present-but-unparsable value is a client error (A12). */
export function optionalStrictInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  const parsed = asStrictInt(value);
  if (parsed === null || parsed < 0) {
    fail(400, 'invalid_request', `${field} must be a non-negative integer or null`);
  }
  return parsed;
}

/** Strict integer for a field that is always present (A12). */
export function strictInt(value: unknown, field: string, fallback: number): number {
  if (value === undefined) return fallback;
  const parsed = asStrictInt(value);
  if (parsed === null || parsed < 0) {
    fail(400, 'invalid_request', `${field} must be a non-negative integer`);
  }
  return parsed;
}

/* --------------------------------------------------------- settings validation */

const BOOL_SETTINGS: ReadonlySet<string> = new Set(['auto_sync_models', 'model_allow_unknown']);

interface IntSetting {
  min: number;
  max: number;
  /** When set, values below it are only valid as exactly `0` (an "off" sentinel). */
  zeroOrMin?: number;
}

const INT_SETTINGS: Record<string, IntSetting> = {
  max_retries: { min: 1, max: 10 },
  provider_cooldown_ms: { min: 0, max: 3_600_000 },
  request_timeout_ms: { min: 1_000, max: 3_600_000 },
  request_total_timeout_ms: { min: 0, max: 86_400_000 },
  model_sync_interval_ms: { min: 30_000, max: 86_400_000 },
  log_retention_days: { min: 1, max: 3_650 },
  log_max_rows: { min: 0, max: 100_000_000 },
  rollup_retention_days: { min: 1, max: 3_650 },
  audit_retention_days: { min: 1, max: 3_650 },
  // GW-05: per-chunk SSE idle deadline, well below the total request timeout.
  stream_idle_timeout_ms: { min: 1_000, max: 3_600_000 },
  // 0 means "unlimited"; any real cap must be at least 1 KiB so a normal response fits.
  upstream_response_max_bytes: { min: 0, max: 1_073_741_824, zeroOrMin: 1_024 },
};

const ROTATION_STRATEGIES: ReadonlySet<string> = new Set(['round-robin', 'priority', 'random', 'health']);

/**
 * B-17/I-04: a settings patch is a small map of known keys. Bound the entry count and
 * the unknown-key echo so a huge object of ignored keys cannot be materialized in the
 * response (and a single 60 KiB key is never reflected back to the caller).
 */
export const MAX_SETTINGS_PATCH_KEYS = 128;
export const MAX_IGNORED_SETTING_KEYS = 32;
export const MAX_IGNORED_SETTING_KEY_CHARS = 1024;

/**
 * AD-06: validate every entry *before* anything is written, then apply the whole
 * patch in one transaction. Returns the canonical value to persist, or null when
 * the key is not a known setting (reported back as `ignored`).
 *
 * A1: `PATCH /admin/api/settings` and `POST /admin/api/settings/import` share this
 * one table, so a restored snapshot can never install a value the dashboard rejects.
 */
export function validateSetting(key: string, value: unknown): string | null {
  if (BOOL_SETTINGS.has(key)) {
    const parsed = asBool(value);
    if (parsed === null) fail(400, 'invalid_request', `${key} must be true or false`);
    return parsed ? 'true' : 'false';
  }
  // Own-property guard: prototype keys ("constructor", "toString", ...) must not
  // resolve through the prototype chain and be persisted as settings.
  const range = Object.prototype.hasOwnProperty.call(INT_SETTINGS, key) ? INT_SETTINGS[key] : undefined;
  if (range) {
    const parsed = asStrictInt(value);
    if (parsed === null) fail(400, 'invalid_request', `${key} must be an integer`);
    if (range.zeroOrMin !== undefined && parsed !== 0 && parsed < range.zeroOrMin) {
      fail(
        400,
        'invalid_request',
        `${key} must be 0 (unlimited) or between ${range.zeroOrMin} and ${range.max}`,
      );
    }
    if (parsed < range.min || parsed > range.max) {
      fail(400, 'invalid_request', `${key} must be between ${range.min} and ${range.max}`);
    }
    return String(parsed);
  }
  if (key === 'rotation_strategy') {
    const parsed = asString(value);
    if (!parsed || !ROTATION_STRATEGIES.has(parsed)) {
      fail(400, 'invalid_request', `rotation_strategy must be one of ${[...ROTATION_STRATEGIES].join(', ')}`);
    }
    return parsed;
  }
  if (key === 'upstream_user_agent') {
    const parsed = asString(value);
    if (!parsed || parsed.length > 200) {
      fail(400, 'invalid_request', 'upstream_user_agent must be a string of at most 200 characters');
    }
    // GW-10: CR/LF would make every upstream `fetch` throw ERR_INVALID_CHAR.
    assertNoControlChars(parsed, 'upstream_user_agent');
    // Node's Headers only accepts ByteString-compatible values; rejecting non-ASCII here
    // prevents a persisted setting from turning every proxied request into a 502.
    if (!/^[\x20-\x7e]+$/.test(parsed)) {
      fail(400, 'invalid_request', 'upstream_user_agent must contain printable ASCII characters only');
    }
    return parsed;
  }
  if (key === 'alert_webhook_url') {
    const parsed = asString(value);
    if (!parsed) return '';
    try {
      const url = new URL(parsed);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
      if (url.username || url.password) throw new Error('credentials');
      assertPublicProviderUrl(parsed, false);
      return parsed;
    } catch {
      fail(400, 'invalid_request', 'alert_webhook_url must be a public http(s) URL without credentials');
    }
  }
  if (key === 'alert_webhook_secret') {
    const parsed = asString(value);
    if (!parsed) return '';
    if (parsed.length > 200) fail(400, 'invalid_request', 'alert_webhook_secret must be at most 200 characters');
    assertNoControlChars(parsed, 'alert_webhook_secret');
    return parsed;
  }
  if (key === 'alert_min_severity') {
    const parsed = asString(value);
    if (!parsed || !['info', 'warn', 'error'].includes(parsed)) {
      fail(400, 'invalid_request', 'alert_min_severity must be info, warn or error');
    }
    return parsed;
  }
  return null;
}

export function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const trimmed = item.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

function requireString(value: unknown, field: string): string {
  const parsed = asString(value);
  if (!parsed) fail(400, 'invalid_request', `${field} is required`);
  return parsed;
}

/* ------------------------------------------------- shared field validators (A9) */

/**
 * A9: the create/PATCH routes and the settings import must agree on every field cap,
 * or a self-consistent instance can export a snapshot it cannot import (and an import
 * could install provider state the admin routes refuse). One constant per field, used
 * by both paths.
 */
export const MAX_PROVIDER_ID_CHARS = 64;
const MAX_PROVIDER_NAME_CHARS = 120;
const MAX_PROVIDER_PRIORITY = 10_000;
export const MAX_PROVIDER_BASE_URL_CHARS = 2_000;
const MAX_MODEL_NAME_CHARS = 200;
const MAX_KEY_NAME_CHARS = 120;

function assertMaxChars(value: string, field: string, max: number): void {
  if (value.length > max) {
    fail(400, 'invalid_request', `${field} must be at most ${max} characters`);
  }
}

/** Shared by `POST/PATCH /providers` and the snapshot import. */
export function providerIdFrom(value: unknown, field = 'id'): string {
  const id = requireString(value, field);
  assertNoControlChars(id, field);
  assertMaxChars(id, field, MAX_PROVIDER_ID_CHARS);
  return id;
}

/** Shared by `POST/PATCH /providers` and the snapshot import. */
export function providerNameFrom(value: unknown, field = 'name'): string {
  const name = requireString(value, field);
  assertNoControlChars(name, field);
  assertMaxChars(name, field, MAX_PROVIDER_NAME_CHARS);
  return name;
}

/**
 * Shared by `POST/PATCH /providers` and the snapshot import: a whole number in
 * `0..MAX_PROVIDER_PRIORITY`. Fractions are refused on both paths (the import always
 * refused them; the route used to truncate them).
 */
export function priorityFrom(value: unknown, field = 'priority'): number {
  const parsed = asStrictInt(value);
  if (parsed === null) fail(400, 'invalid_request', `${field} must be an integer`);
  if (parsed < 0 || parsed > MAX_PROVIDER_PRIORITY) {
    fail(400, 'invalid_request', `${field} must be between 0 and ${MAX_PROVIDER_PRIORITY}`);
  }
  return parsed;
}

const RESERVED_PROVIDER_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'cookie',
]);

export function providerHeadersFrom(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail(400, 'invalid_request', 'headers must be an object of header names to values');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 32) fail(400, 'invalid_request', 'headers must contain at most 32 entries');
  const out: Record<string, string> = {};
  for (const [name, raw] of entries) {
    const lower = name.toLowerCase();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || RESERVED_PROVIDER_HEADERS.has(lower)) {
      fail(400, 'invalid_request', `headers contains an invalid or reserved name at "${name.slice(0, 40)}"`);
    }
    if (typeof raw !== 'string' || raw.length > 200 || !/^[\x20-\x7e]*$/.test(raw)) {
      fail(400, 'invalid_request', `headers["${name.slice(0, 40)}"] must be printable ASCII text`);
    }
    out[lower] = raw;
  }
  return out;
}

export function modelAliasesFrom(value: unknown): Record<string, string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail(400, 'invalid_request', 'modelAliases must be an object of model ids to provider model ids');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > 200) fail(400, 'invalid_request', 'modelAliases must contain at most 200 entries');
  const out: Record<string, string> = {};
  for (const [from, to] of entries) {
    if (typeof to !== 'string' || to.trim().length === 0 || to.length > MAX_MODEL_ID_CHARS) {
      fail(400, 'invalid_request', `modelAliases["${from.slice(0, 40)}"] must be a model id`);
    }
    out[from] = to.trim();
  }
  return out;
}

export function providerConcurrencyFrom(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = asStrictInt(value);
  if (parsed === null || parsed < 0 || parsed > 1_000) {
    fail(400, 'invalid_request', 'maxConcurrency must be an integer between 0 and 1000');
  }
  return parsed;
}

export function providerWeightFrom(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = asStrictInt(value);
  if (parsed === null || parsed < 1 || parsed > 100) {
    fail(400, 'invalid_request', 'weight must be an integer between 1 and 100');
  }
  return parsed;
}

/** Shared by `POST/PATCH /models` and the snapshot import. */
export function modelIdFrom(value: unknown, field = 'id'): string {
  const id = requireString(value, field);
  assertNoControlChars(id, field);
  assertMaxChars(id, field, MAX_MODEL_ID_CHARS);
  return id;
}

/** Shared by `POST/PATCH /models` and the snapshot import. */
export function modelNameFrom(value: unknown, field = 'name'): string {
  const name = requireString(value, field);
  assertNoControlChars(name, field);
  assertMaxChars(name, field, MAX_MODEL_NAME_CHARS);
  return name;
}

/** Shared by `POST/PATCH /keys` and the snapshot import. */
export function keyNameFrom(value: unknown, field = 'name'): string {
  const name = requireString(value, field);
  assertNoControlChars(name, field);
  assertMaxChars(name, field, MAX_KEY_NAME_CHARS);
  return name;
}

/* ------------------------------------------------- C3 per-key request limits */

/** C3: requests per minute a single gateway key may issue; `0` means unlimited. */
const MAX_KEY_RATE_LIMIT_RPM = 100_000;
/** C3: most model ids one key's allowlist may carry (the column is JSON in one row). */
const MAX_KEY_ALLOWED_MODELS = 200;
/** C3: longest single model id accepted in an allowlist. */
const MAX_KEY_ALLOWED_MODEL_CHARS = 200;

/**
 * Parses an optional request budget. `undefined` means "the field was omitted"; an explicit
 * `null` is accepted only where a caller treats it as "no value" (the import, which may
 * carry a field an older build never wrote). Shared by `POST/PATCH /keys` and the import.
 */
function parseKeyRateLimit(value: unknown, field: string, allowNull: boolean): number | undefined {
  if (value === undefined || (allowNull && value === null)) return undefined;
  const parsed = asStrictInt(value);
  if (parsed === null) fail(400, 'invalid_request', `${field} must be an integer`);
  if (parsed < 0 || parsed > MAX_KEY_RATE_LIMIT_RPM) {
    fail(400, 'invalid_request', `${field} must be between 0 and ${MAX_KEY_RATE_LIMIT_RPM}`);
  }
  return parsed;
}

/**
 * C3: `PATCH /keys/:id` budget field. Omitted keeps the stored value; any present value
 * must be a whole number in `0..MAX_KEY_RATE_LIMIT_RPM` (`0` = unlimited).
 */
export function keyRateLimitFrom(value: unknown, field = 'rateLimitRpm'): number | undefined {
  return parseKeyRateLimit(value, field, false);
}

/** C3: `POST /keys` budget field. Omitted means the default (`0` = unlimited). */
export function keyRateLimitCreateFrom(value: unknown, field = 'rateLimitRpm'): number {
  return parseKeyRateLimit(value, field, false) ?? 0;
}

/** C3: snapshot-import budget field; absent/`null` falls back to the default. */
export function keyRateLimitImportFrom(value: unknown, field = 'rateLimitRpm', fallback = 0): number {
  return parseKeyRateLimit(value, field, true) ?? fallback;
}

export const MAX_KEY_DAILY_REQUEST_LIMIT = 10_000_000;
export const MAX_KEY_TOKEN_LIMIT = 1_000_000_000;

/** FEAT-02 daily/monthly quota field (`0` = unlimited); omitted keeps the default. */
export function keyQuotaLimitFrom(
  value: unknown,
  field: string,
  max: number,
  allowNull = false,
): number | undefined {
  if (value === undefined || (allowNull && value === null)) return undefined;
  const parsed = asStrictInt(value);
  if (parsed === null) fail(400, 'invalid_request', `${field} must be an integer`);
  if (parsed < 0 || parsed > max) {
    fail(400, 'invalid_request', `${field} must be between 0 and ${max}`);
  }
  return parsed;
}

/**
 * C3: a key's exact-model allowlist. Omitted (or `null` when `allowNull`) means "no value";
 * an empty array clears the allowlist (every model allowed). Every entry must be a
 * non-empty string of at most `MAX_KEY_ALLOWED_MODEL_CHARS` characters without control
 * characters, and at most `MAX_KEY_ALLOWED_MODELS` entries are accepted. Duplicates are
 * collapsed, keeping the first occurrence, so a re-submitted list is stable. Errors name
 * the entry **position** only — a rejected id is never echoed.
 */
function parseKeyAllowedModels(
  value: unknown,
  field: string,
  allowNull: boolean,
): string[] | undefined {
  if (value === undefined || (allowNull && value === null)) return undefined;
  if (!Array.isArray(value)) fail(400, 'invalid_request', `${field} must be an array`);
  if (value.length > MAX_KEY_ALLOWED_MODELS) {
    fail(400, 'invalid_request', `${field} must contain at most ${MAX_KEY_ALLOWED_MODELS} model ids`);
  }
  const seen = new Set<string>();
  const models: string[] = [];
  value.forEach((entry, index) => {
    const at = `${field}[${index}]`;
    if (typeof entry !== 'string') fail(400, 'invalid_request', `${at} must be a string`);
    // Whitespace-only ids are rejected rather than trimmed: the contract is an *exact*
    // model id, so a value that only looks like one must not be silently normalized.
    if (entry.trim().length === 0) fail(400, 'invalid_request', `${at} must not be empty`);
    assertNoControlChars(entry, at);
    assertMaxChars(entry, at, MAX_KEY_ALLOWED_MODEL_CHARS);
    if (seen.has(entry)) return;
    seen.add(entry);
    models.push(entry);
  });
  return models;
}

/** C3: `PATCH /keys/:id` allowlist. Omitted keeps the stored list. */
export function keyAllowedModelsFrom(value: unknown, field = 'allowedModels'): string[] | undefined {
  return parseKeyAllowedModels(value, field, false);
}

/** C3: `POST /keys` allowlist. Omitted means the empty list (every model allowed). */
export function keyAllowedModelsCreateFrom(value: unknown, field = 'allowedModels'): string[] {
  return parseKeyAllowedModels(value, field, false) ?? [];
}

/** C3: snapshot-import allowlist; absent/`null` falls back to the stored default. */
export function keyAllowedModelsImportFrom(
  value: unknown,
  field = 'allowedModels',
  fallback: string[] = [],
): string[] {
  return parseKeyAllowedModels(value, field, true) ?? fallback;
}

/**
 * F-01: optional API-key expiry. `undefined` means the field was omitted, `null`
 * explicitly clears it, and any other value must be a valid timestamp (epoch ms or ISO
 * string). Create/PATCH require a future deadline; snapshot import preserves past values.
 */
function parseKeyExpiresAt(
  value: unknown,
  field: string,
  options: { allowPast: boolean; allowNull: boolean },
): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) {
    if (options.allowNull) return null;
    fail(400, 'invalid_request', `${field} must be a unix/ISO timestamp`);
  }
  const parsed = asStrictKeyTimestamp(value);
  if (parsed === null) fail(400, 'invalid_request', `${field} must be a unix/ISO timestamp or null`);
  if (!options.allowPast && parsed <= Date.now()) {
    fail(400, 'invalid_request', `${field} must be in the future`);
  }
  return parsed;
}

/** `PATCH /keys/:id`: omitted keeps the value; `null` clears it. */
export function keyExpiresAtFrom(value: unknown, field = 'expiresAt'): number | null | undefined {
  return parseKeyExpiresAt(value, field, { allowPast: false, allowNull: true });
}

/** `POST /keys`: omitted or null means the key never expires. */
export function keyExpiresAtCreateFrom(value: unknown, field = 'expiresAt'): number | null {
  return parseKeyExpiresAt(value, field, { allowPast: false, allowNull: true }) ?? null;
}

/** Snapshot import: missing/null becomes never-expiring; past deadlines are preserved. */
export function keyExpiresAtImportFrom(value: unknown, field = 'expiresAt'): number | null {
  return parseKeyExpiresAt(value, field, { allowPast: true, allowNull: true }) ?? null;
}

/**
 * Route-level `bodyLimit` for credential endpoints. The global limit (128 MB by
 * default) exists for media payloads; unauthenticated login must not accept them.
 */
export const ADMIN_CREDENTIAL_BODY_LIMIT = 4096;

/**
 * I-04: authenticated admin JSON mutations only carry a few kilobytes. The global
 * `BODY_LIMIT` is media-friendly (128 MiB by default), so every mutation opts into a
 * small route limit instead of buffering/parsing an arbitrary body. Credentials keep
 * their 4 KiB cap, logout is public and only needs a cookie, and the settings snapshot
 * import is the one documented large payload.
 */
export const ADMIN_MUTATION_BODY_LIMIT = 64 * 1024;
export const ADMIN_LOGOUT_BODY_LIMIT = 1024;
export const ADMIN_IMPORT_BODY_LIMIT = 16 * 1024 * 1024;

/** Route options shared by the admin mutation handlers (body limit only). */
export const ADMIN_ROUTE_LIMITS = {
  mutation: { bodyLimit: ADMIN_MUTATION_BODY_LIMIT },
  credentials: { bodyLimit: ADMIN_CREDENTIAL_BODY_LIMIT },
  logout: { bodyLimit: ADMIN_LOGOUT_BODY_LIMIT },
  import: { bodyLimit: ADMIN_IMPORT_BODY_LIMIT },
} as const;

/** Passwords are scrypt-hashed; cap the input so a caller cannot burn CPU for free. */
export function assertPasswordLength(password: string, field: string): void {
  if (password.length > 200) fail(400, 'invalid_request', `${field} must be at most 200 characters`);
}

export function optionalInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  const parsed = asStrictInt(value);
  if (parsed === null || parsed < 0) {
    fail(400, 'invalid_request', `${field} must be a non-negative integer or null`);
  }
  return parsed;
}

/**
 * AD-12: the largest timestamp any client may filter on (9999-12-31T23:59:59.999Z).
 * Without a bound a 400-digit `?since=` parsed to `Infinity` and silently returned
 * an empty page instead of a `400`.
 */
const MAX_TIMESTAMP_MS = 253_402_300_799_999;

export function asTimestamp(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value >= 0 && value <= MAX_TIMESTAMP_MS ? Math.trunc(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed > MAX_TIMESTAMP_MS) return null;
      return parsed;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_TIMESTAMP_MS) return parsed;
  }
  return null;
}

/**
 * API-key expiry is persisted verbatim, so a fractional epoch must be rejected instead
 * of silently truncating to a different deadline. ISO strings still go through Date.parse.
 */
function asStrictKeyTimestamp(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TIMESTAMP_MS) return null;
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TIMESTAMP_MS) return null;
      return parsed;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_TIMESTAMP_MS ? parsed : null;
  }
  return null;
}

/** Like `asTimestamp`, but a present-yet-unparsable value is a client error. */
export function queryTimestamp(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = asTimestamp(value);
  if (parsed === null) fail(400, 'invalid_request', `${field} must be a unix timestamp or an ISO date`);
  return parsed;
}

/** Like `asInt`, but rejects fractional values instead of truncating them. */
export function queryInt(value: unknown, field: string, min: number, max: number): number {
  const parsed = asStrictInt(value);
  if (parsed === null) fail(400, 'invalid_request', `${field} must be an integer`);
  if (parsed < min || parsed > max) {
    fail(400, 'invalid_request', `${field} must be between ${min} and ${max}`);
  }
  return parsed;
}

/* ------------------------------------------------------------------- SSRF guard */

const PRIVATE_HOSTS = new Set(['localhost', 'localhost.localdomain', 'ip6-localhost', 'ip6-loopback']);

/** Private / loopback / link-local ranges a provider URL must never point at. */
const BLOCKED_V4: Array<{ bytes: number[]; bits: number }> = [
  { bytes: [0, 0, 0, 0], bits: 8 }, // unspecified / "this network": routes to localhost on Linux
  { bytes: [127, 0, 0, 0], bits: 8 }, // loopback
  { bytes: [169, 254, 0, 0], bits: 16 }, // link-local
  { bytes: [10, 0, 0, 0], bits: 8 },
  { bytes: [172, 16, 0, 0], bits: 12 },
  { bytes: [192, 168, 0, 0], bits: 16 },
  { bytes: [100, 64, 0, 0], bits: 10 }, // CGNAT (RFC 6598) / Tailscale
  { bytes: [192, 0, 0, 0], bits: 24 }, // IETF protocol assignments (RFC 6890)
  { bytes: [198, 18, 0, 0], bits: 15 }, // benchmarking (RFC 2544)
];

const BLOCKED_V6: Array<{ bytes: number[]; bits: number }> = [
  { bytes: v6Bytes('::'), bits: 128 }, // unspecified
  { bytes: v6Bytes('::1'), bits: 128 }, // loopback
  { bytes: v6Bytes('fc00::'), bits: 7 }, // unique-local
  { bytes: v6Bytes('fe80::'), bits: 10 }, // link-local
  { bytes: v6Bytes('64:ff9b::'), bits: 96 }, // NAT64 (RFC 6052)
  { bytes: v6Bytes('2002::'), bits: 16 }, // 6to4 (RFC 3056)
];

function v6Bytes(address: string): number[] {
  const [head, tail] = address.split('::');
  const headParts = head ? head.split(':').filter((part) => part.length > 0) : [];
  const tailParts = tail ? tail.split(':').filter((part) => part.length > 0) : [];
  const groups = [...headParts, ...Array(Math.max(0, 8 - headParts.length - tailParts.length)).fill('0'), ...tailParts];
  const bytes: number[] = [];
  for (const group of groups.slice(0, 8)) {
    // Each group is one to four hex digits; a longer group is not a valid address.
    const value = /^[0-9a-f]{1,4}$/.test(group) ? Number.parseInt(group, 16) : 0;
    bytes.push((value >> 8) & 0xff, value & 0xff);
  }
  while (bytes.length < 16) bytes.push(0);
  return bytes;
}

function v4Bytes(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    bytes.push(value);
  }
  return bytes;
}

function startsWithBits(bytes: number[], prefix: number[], bits: number): boolean {
  const whole = Math.floor(bits / 8);
  for (let index = 0; index < whole; index += 1) {
    if (bytes[index] !== prefix[index]) return false;
  }
  const rest = bits % 8;
  if (rest === 0) return true;
  const mask = (0xff << (8 - rest)) & 0xff;
  return ((bytes[whole] ?? 0) & mask) === ((prefix[whole] ?? 0) & mask);
}

function isBlockedAddress(host: string): boolean {
  // `URL.hostname` keeps the brackets around an IPv6 literal.
  const address = host.replace(/^\[|\]$/g, '').toLowerCase();

  const v4 = v4Bytes(address);
  if (v4) return BLOCKED_V4.some((range) => startsWithBits(v4, range.bytes, range.bits));

  if (address.includes(':')) {
    // An IPv4-mapped/compatible address must be judged by its embedded IPv4 part.
    const mapped = /(?:^|:)((?:\d{1,3}\.){3}\d{1,3})$/.exec(address);
    if (mapped?.[1]) {
      const inner = v4Bytes(mapped[1]);
      if (inner) return BLOCKED_V4.some((range) => startsWithBits(inner, range.bytes, range.bits));
    }
    const bytes = v6Bytes(address);
    if (BLOCKED_V6.some((range) => startsWithBits(bytes, range.bytes, range.bits))) return true;
    // IPv4-mapped (`::ffff:7f00:1`) and IPv4-compatible (`::7f00:1`) are rendered
    // in hex by WHATWG URL, so decode the embedded IPv4 address and re-check it.
    const firstTenZero = bytes.slice(0, 10).every((byte) => byte === 0);
    const v4Mapped = bytes[10] === 0xff && bytes[11] === 0xff;
    const v4Compatible = bytes[10] === 0 && bytes[11] === 0;
    if (firstTenZero && (v4Mapped || v4Compatible)) {
      const inner = bytes.slice(12, 16);
      if (inner.some((byte) => byte !== 0)) return BLOCKED_V4.some((range) => startsWithBits(inner, range.bytes, range.bits));
    }
    return false;
  }

  return false;
}

/**
 * Rejects provider URLs that would make the server talk to itself or to the
 * private network (SSRF). Hostnames are matched literally; an attacker fully
 * controls the provider URL, so DNS resolution is deliberately not attempted.
 */
export function assertPublicProviderUrl(rawUrl: string, allowPrivate: boolean): void {
  let host: string;
  try {
    host = new URL(rawUrl).hostname;
  } catch {
    fail(400, 'invalid_request', 'baseUrl must be a valid URL');
  }
  if (allowPrivate) return;
  // AD-01: `new URL('http://localhost./').hostname` keeps the trailing dot, which
  // defeated every literal check (`localhost.`, `127.0.0.1.`, `10.0.0.5.`).
  const normalized = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (PRIVATE_HOSTS.has(normalized) || normalized.endsWith('.localhost') || isBlockedAddress(normalized)) {
    fail(
      400,
      'invalid_request',
      'baseUrl must not point at a loopback, link-local or private network address (set PROVIDER_ALLOW_PRIVATE_HOSTS=true to allow)',
    );
  }
}

type HostResolver = (host: string) => Promise<Array<{ address: string; family: number }>>;

/**
 * DNS-aware companion to the literal guard. Resolves every non-IP hostname and rejects
 * the destination if any resolved address falls into a blocked range (DNS rebinding /
 * internal hostnames). The optional resolver is a test seam.
 */
export async function assertPublicProviderUrlResolved(
  rawUrl: string,
  allowPrivate: boolean,
  resolver: HostResolver = (host) => lookup(host, { all: true, verbatim: true }),
): Promise<void> {
  assertPublicProviderUrl(rawUrl, allowPrivate);
  if (allowPrivate) return;
  const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (isIP(host) !== 0) return;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await resolver(host);
  } catch {
    // An unresolvable hostname may be saved for a temporary DNS outage; the literal
    // guard still applies and the actual request will fail with a connection error.
    return;
  }
  if (addresses.length === 0) return;
  if (addresses.some((entry) => isBlockedAddress(entry.address))) {
    fail(
      400,
      'invalid_request',
      'baseUrl must not resolve to a loopback, link-local or private network address (set PROVIDER_ALLOW_PRIVATE_HOSTS=true to allow)',
    );
  }
}

/**
 * GW-10: control characters (CR/LF especially) in a header-bound value make Node
 * throw `ERR_INVALID_CHAR` at write time, turning every proxied request into a 5xx.
 */
export function assertNoControlChars(value: string, field: string): void {
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    fail(400, 'invalid_request', `${field} must not contain control characters`);
  }
}

/** GW-10/AD-13: an API key is sent as an HTTP header, so it must be printable ASCII. */
export const MAX_API_KEY_LENGTH = 4096;

const PRINTABLE_ASCII = /^[\u0020-\u007e]+$/;

/**
 * Validates a user-submitted provider key without ever echoing it. A control
 * character (CR/LF) makes `fetch` throw with the raw key in the message, and a
 * non-ASCII byte throws `ERR_INVALID_CHAR` on the header write.
 */
export function assertApiKey(value: string, field = 'apiKey'): void {
  assertNoControlChars(value, field);
  if (!PRINTABLE_ASCII.test(value)) {
    fail(400, 'invalid_request', `${field} must contain printable ASCII characters only`);
  }
  if (value.length > MAX_API_KEY_LENGTH) {
    fail(400, 'invalid_request', `${field} must be at most ${MAX_API_KEY_LENGTH} characters`);
  }
}

export function httpBaseUrl(value: unknown): string {
  const url = requireString(value, 'baseUrl');
  assertNoControlChars(url, 'baseUrl');
  // A9: the same cap the snapshot import applies, so a saved URL always re-imports.
  assertMaxChars(url, 'baseUrl', MAX_PROVIDER_BASE_URL_CHARS);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail(400, 'invalid_request', 'baseUrl must be a valid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(400, 'invalid_request', 'baseUrl must start with http:// or https://');
  }
  if (!parsed.hostname) fail(400, 'invalid_request', 'baseUrl must include a host');
  // GW-12: credentials in the URL would be echoed back in upstream error messages.
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    fail(400, 'invalid_request', 'baseUrl must not contain credentials');
  }
  if (parsed.hash.length > 0) {
    fail(400, 'invalid_request', 'baseUrl must not contain a fragment');
  }
  // Trim trailing slashes from the pathname only. A query-string credential may itself
  // end in `/`, and stripping the whole URL would silently corrupt it.
  const queryIndex = url.indexOf('?');
  const base = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : url.slice(queryIndex);
  return `${base.replace(/\/+$/, '')}${query}`;
}

/**
 * AD-08: never expose the stored provider key. Short keys are fully masked and
 * long keys reveal at most 4 characters in total (`sk-123456` used to leak 8 of 9).
 */
const MASKED_KEY_MIN_LENGTH = 12;

export function maskApiKey(key: string | null | undefined): string {
  if (!key) return '';
  if (key.length < MASKED_KEY_MIN_LENGTH) return '****';
  return `${key.slice(0, 2)}...${key.slice(-2)}`;
}

export function capabilitiesFrom(value: unknown): ModelCapabilities | undefined {
  if (value === undefined) return undefined;
  // B-14: the manual routes, snapshot import and provider sync share this strict parser.
  const parsed = parseModelCapabilitiesStrict(value);
  if (!parsed.ok) fail(400, 'invalid_request', parsed.error);
  return parsed.value;
}

export function reasoningFrom(value: unknown): ModelReasoning | undefined {
  if (value === undefined) return undefined;
  const parsed = parseModelReasoningStrict(value);
  if (!parsed.ok) fail(400, 'invalid_request', parsed.error);
  return parsed.value;
}

/** Settings view with the password hash replaced by a boolean flag. */
export function sanitizeSettings(settings: Record<string, string>): {
  settings: Record<string, string | boolean>;
  passwordSet: boolean;
} {
  const { dashboard_password_hash: hash, alert_webhook_secret: alertSecret, ...rest } = settings;
  const passwordSet = typeof hash === 'string' && hash.length > 0;
  return {
    settings: { ...rest, passwordSet, alertWebhookSecretSet: Boolean(alertSecret) },
    passwordSet,
  };
}

/**
 * FEAT-05: the audit trail must say *who* acted. The session id goes into the
 * actor column and the client IP is appended to the detail; both stay absent
 * (actor `dashboard`) for callers without a request.
 */
function auditActor(request: FastifyRequest | null | undefined): string {
  const sessionId = request?.adminSession?.id;
  if (sessionId) return `session:${sessionId}`;
  return 'dashboard';
}

/**
 * B-12: audit rows retain long enough (90 days by default) that unbounded client text
 * is a cheap log-amplification vector. Every admin audit call passes through one cap;
 * control characters are folded to spaces so a header value cannot forge log lines.
 */
export const MAX_AUDIT_TARGET_CHARS = 200;
export const MAX_AUDIT_DETAIL_CHARS = 1000;

function boundedAuditText(value: string | null, max: number): string | null {
  if (value === null) return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}

export function audit(
  ctx: AppContext,
  action: string,
  target: string | null = null,
  detail: string | null = null,
  request?: FastifyRequest | null,
  /** A3: explicit actor for routes that create the session being audited. */
  actor?: string,
): void {
  const ip = request ? clientIp(request) : null;
  const safeDetail = boundedAuditText(detail, MAX_AUDIT_DETAIL_CHARS);
  const withIp = boundedAuditText(ip ? (safeDetail ? `${safeDetail} ip=${ip}` : `ip=${ip}`) : safeDetail, MAX_AUDIT_DETAIL_CHARS);
  const safeTarget = boundedAuditText(target, MAX_AUDIT_TARGET_CHARS);
  try {
    ctx.repo.audit(actor ?? auditActor(request), action, safeTarget, withIp);
  } catch (error) {
    ctx.logger?.warn?.({ err: error, action }, 'failed to write audit entry');
  }
}

interface ProviderHealthEntry {
  id: string;
  name: string;
  status: ProviderStatus;
  enabled: boolean;
  cooldownUntil: number | null;
  lastLatencyMs: number | null;
  successCount: number;
  failureCount: number;
  lastError: string | null;
  lastCheckedAt: number | null;
}

export interface HealthSnapshot {
  status: 'ok' | 'degraded' | 'unknown' | 'down';
  activeRequests: number;
  providers: ProviderHealthEntry[];
  modelsEnabled: number;
  keysActive: number;
}

export function activeKeyCount(ctx: AppContext): number {
  // OPT-04: COUNT in SQLite instead of materializing every key row.
  return ctx.repo.countActiveApiKeys();
}

/**
 * B01: the one place that decides what a provider's status *is right now*.
 *
 * `Repo.recordProviderFailure` stores `status = 'cooldown'` only for the statuses that are
 * unambiguously rate limiting (`429/503/529/5xx`); every other cooling failure (a network
 * error, a timeout, `408/409/425`, a redirect) keeps `status = 'error'` while still writing a
 * future `cooldown_until`. The effective status therefore has to fold the stored label with the
 * deadline — a live cooldown outranks it — and `/health`, `/stats`, the scheduler and the
 * Prometheus exposition must all use this derivation or they contradict each other.
 */
export function effectiveProviderStatus(
  provider: Pick<ProviderRow, 'status' | 'cooldownUntil'>,
  now: number = Date.now(),
): ProviderStatus {
  if (provider.cooldownUntil !== null && provider.cooldownUntil > now) return 'cooldown';
  return provider.status;
}

/**
 * AD-14: `/stats` caches the expensive aggregates for ~2 s but reports
 * `health.activeRequests` live. Both fields must come from one read of the
 * counter, so callers pass the value they already snapshotted.
 */
export function buildHealth(ctx: AppContext, activeRequests: number = getActiveRequests()): HealthSnapshot {
  const now = Date.now();
  const providers: ProviderHealthEntry[] = ctx.repo.listProviders().map((provider) => ({
    id: provider.id,
    name: provider.name,
    status: effectiveProviderStatus(provider, now),
    enabled: provider.enabled,
    cooldownUntil: provider.cooldownUntil,
    lastLatencyMs: provider.lastLatencyMs,
    successCount: provider.successCount,
    failureCount: provider.failureCount,
    lastError: provider.lastError,
    lastCheckedAt: provider.lastCheckedAt,
  }));
  const enabled = providers.filter((provider) => provider.enabled);
  let status: HealthSnapshot['status'] = 'unknown';
  if (enabled.length === 0) status = 'down';
  else if (enabled.some((provider) => provider.status === 'ok')) status = 'ok';
  else if (enabled.every((provider) => provider.status === 'error' || provider.status === 'cooldown')) {
    status = 'degraded';
  }
  return {
    status,
    activeRequests,
    providers,
    modelsEnabled: ctx.repo.countEnabledModels(),
    keysActive: activeKeyCount(ctx),
  };
}

export function settingTimestamp(ctx: AppContext, key: string): number | null {
  const raw = ctx.repo.getSetting(key);
  if (raw === null || raw === undefined || raw.length === 0) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

/** AD-23: maximum accepted `/logs?search=` length (the query is a full table scan). */
const MAX_LOG_SEARCH_LENGTH = 200;

/**
 * Every `request_logs.surface` value the admin API accepts as a filter. Kept next to the
 * parser (not only in the type) so an added gateway surface cannot be filtered out of the
 * dashboard by accident: the `Surface` union and this list change together.
 */
const SURFACE_VALUES: readonly Surface[] = ['chat', 'responses', 'messages', 'embeddings'];

export function parseLogQuery(request: FastifyRequest): LogQuery {
  // O04: reject a repeated parameter instead of silently ignoring it (the scalar parsers
  // below already reject the same input, so the route was inconsistent with itself).
  rejectRepeatedQuery(request, [
    'limit',
    'offset',
    'surface',
    'model',
    'providerId',
    'keyId',
    'ok',
    'stream',
    'search',
    'since',
    'until',
    'format',
  ]);
  const query = queryOf(request);
  const surfaceRaw = asString(query.surface);
  let surface: Surface | null = null;
  if (surfaceRaw) {
    if ((SURFACE_VALUES as readonly string[]).includes(surfaceRaw)) surface = surfaceRaw as Surface;
    else fail(400, 'invalid_request', `surface must be one of ${SURFACE_VALUES.join(', ')}`);
  }
  const limit = query.limit === undefined ? 50 : queryInt(query.limit, 'limit', 1, 500);
  const offset = query.offset === undefined ? 0 : queryInt(query.offset, 'offset', 0, 1_000_000);
  const ok = query.ok === undefined ? null : asBool(query.ok);
  const stream = query.stream === undefined ? null : asBool(query.stream);
  if (ok === null && query.ok !== undefined) fail(400, 'invalid_request', 'ok must be true or false');
  if (stream === null && query.stream !== undefined) fail(400, 'invalid_request', 'stream must be true or false');
  const search = asString(query.search);
  // AD-23: `search` is a `LIKE '%…%'` scan; bound its length so a caller cannot hand
  // the database an arbitrarily large pattern.
  if (search !== null && search.length > MAX_LOG_SEARCH_LENGTH) {
    fail(400, 'invalid_request', `search must be at most ${MAX_LOG_SEARCH_LENGTH} characters`);
  }
  return {
    limit,
    offset,
    surface,
    model: asString(query.model),
    providerId: asString(query.providerId),
    keyId: asString(query.keyId),
    ok,
    stream,
    search,
    since: queryTimestamp(query.since, 'since'),
    until: queryTimestamp(query.until, 'until'),
  };
}

/** Characters that would make a spreadsheet treat the cell as a formula. */
const CSV_FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * CSV cell escaping: neutralises formula injection (`=`, `+`, `-`, `@`, tab, CR)
 * and quotes the RFC 4180 specials. Log fields such as `user_agent` and
 * `error_message` are attacker controlled, so both are mandatory.
 */
export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (CSV_FORMULA_PREFIX.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function clientIp(request: FastifyRequest): string | null {
  return typeof request.ip === 'string' && request.ip.length > 0 ? request.ip : null;
}

/**
 * B-12: the same 120-character budget the gateway stores in `request_logs.user_agent`.
 * A User-Agent is unbounded client input; failed-login audits and `sessions` rows must
 * not become a free log-growth sink.
 */
export const MAX_ADMIN_USER_AGENT_CHARS = 120;

/** Truncates and control-strips a raw User-Agent header value; empty becomes null. */
export function boundUserAgent(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (cleaned.length === 0) return null;
  return cleaned.slice(0, MAX_ADMIN_USER_AGENT_CHARS);
}

export function userAgent(request: FastifyRequest): string | null {
  return boundUserAgent(request.headers['user-agent']);
}
