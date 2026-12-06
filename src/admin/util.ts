/**
 * Shared helpers for the admin API: error shape, body coercion, masking and
 * small view builders. Nothing here touches state outside the admin scope.
 */
import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import { getActiveRequests } from '../core/context.js';
import type { LogQuery } from '../db/repos.js';
import type { ModelCapabilities, ModelReasoning, Surface } from '../types.js';
import { EFFORT_LEVELS } from '../util/models.js';

export const ADMIN_VERSION = '1.0.0';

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

export function asInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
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

export function requireString(value: unknown, field: string): string {
  const parsed = asString(value);
  if (!parsed) fail(400, 'invalid_request', `${field} is required`);
  return parsed;
}

export function requireInt(value: unknown, field: string, min: number, max: number): number {
  const parsed = asInt(value);
  if (parsed === null) fail(400, 'invalid_request', `${field} must be an integer`);
  if (parsed < min || parsed > max) {
    fail(400, 'invalid_request', `${field} must be between ${min} and ${max}`);
  }
  return parsed;
}

export function optionalInt(value: unknown, field: string): number | null {
  if (value === null || value === undefined) return null;
  const parsed = asInt(value);
  if (parsed === null || parsed < 0) {
    fail(400, 'invalid_request', `${field} must be a non-negative integer or null`);
  }
  return parsed;
}

export function asTimestamp(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function httpBaseUrl(value: unknown): string {
  const url = requireString(value, 'baseUrl');
  if (!/^https?:\/\//i.test(url)) {
    fail(400, 'invalid_request', 'baseUrl must start with http:// or https://');
  }
  return url.replace(/\/+$/, '');
}

/** Never expose the stored provider key: prefix + suffix only. */
export function maskApiKey(key: string | null | undefined): string {
  if (!key) return '';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

export function capabilitiesFrom(value: unknown): ModelCapabilities | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(400, 'invalid_request', 'capabilities must be an object');
  }
  const raw = value as Record<string, unknown>;
  const input = stringList(raw.input);
  const output = stringList(raw.output);
  return {
    tools: typeof raw.tools === 'boolean' ? raw.tools : true,
    temperature: typeof raw.temperature === 'boolean' ? raw.temperature : true,
    input: input && input.length > 0 ? input : ['text'],
    output: output && output.length > 0 ? output : ['text'],
  };
}

export function reasoningFrom(value: unknown): ModelReasoning | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(400, 'invalid_request', 'reasoning must be an object');
  }
  const raw = value as Record<string, unknown>;
  const efforts = stringList(raw.efforts) ?? [];
  const known = new Set<string>(EFFORT_LEVELS);
  for (const effort of efforts) {
    if (!known.has(effort)) {
      fail(400, 'invalid_request', `Unknown reasoning effort "${effort}" (allowed: ${EFFORT_LEVELS.join(', ')})`);
    }
  }
  const defaultEffortRaw = raw.defaultEffort ?? raw.default_effort ?? null;
  let defaultEffort: string | null = null;
  if (typeof defaultEffortRaw === 'string' && defaultEffortRaw.trim().length > 0) {
    defaultEffort = defaultEffortRaw.trim();
    if (!known.has(defaultEffort)) {
      fail(400, 'invalid_request', `Unknown default reasoning effort "${defaultEffort}"`);
    }
  }
  const supported = typeof raw.supported === 'boolean' ? raw.supported : efforts.length > 0;
  return { supported, efforts, defaultEffort };
}

/** Settings view with the password hash replaced by a boolean flag. */
export function sanitizeSettings(settings: Record<string, string>): {
  settings: Record<string, string | boolean>;
  passwordSet: boolean;
} {
  const { dashboard_password_hash: hash, ...rest } = settings;
  const passwordSet = typeof hash === 'string' && hash.length > 0;
  return { settings: { ...rest, passwordSet }, passwordSet };
}

export function audit(ctx: AppContext, action: string, target: string | null = null, detail: string | null = null): void {
  try {
    ctx.repo.audit('dashboard', action, target, detail);
  } catch (error) {
    ctx.logger?.warn?.({ err: error, action }, 'failed to write audit entry');
  }
}

export interface ProviderHealthEntry {
  id: string;
  name: string;
  status: string;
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
  return ctx.repo.listApiKeys().filter((key) => key.enabled && key.revokedAt === null).length;
}

export function buildHealth(ctx: AppContext): HealthSnapshot {
  const now = Date.now();
  const providers: ProviderHealthEntry[] = ctx.repo.listProviders().map((provider) => ({
    id: provider.id,
    name: provider.name,
    status:
      provider.cooldownUntil !== null && provider.cooldownUntil > now ? 'cooldown' : provider.status,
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
    activeRequests: getActiveRequests(),
    providers,
    modelsEnabled: ctx.repo.enabledModelIds().length,
    keysActive: activeKeyCount(ctx),
  };
}

export function settingInt(ctx: AppContext, key: string, fallback: number): number {
  const parsed = ctx.repo.getInt(key, fallback);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function settingTimestamp(ctx: AppContext, key: string): number | null {
  const raw = ctx.repo.getSetting(key);
  if (raw === null || raw === undefined || raw.length === 0) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseLogQuery(request: FastifyRequest): LogQuery {
  const query = queryOf(request);
  const surfaceRaw = asString(query.surface);
  let surface: Surface | null = null;
  if (surfaceRaw) {
    if (surfaceRaw === 'chat' || surfaceRaw === 'responses' || surfaceRaw === 'messages') surface = surfaceRaw;
    else fail(400, 'invalid_request', 'surface must be one of chat, responses, messages');
  }
  const limit = query.limit === undefined ? 50 : requireInt(query.limit, 'limit', 1, 500);
  const offset = query.offset === undefined ? 0 : requireInt(query.offset, 'offset', 0, 1_000_000);
  const ok = query.ok === undefined ? null : asBool(query.ok);
  const stream = query.stream === undefined ? null : asBool(query.stream);
  if (ok === null && query.ok !== undefined) fail(400, 'invalid_request', 'ok must be true or false');
  if (stream === null && query.stream !== undefined) fail(400, 'invalid_request', 'stream must be true or false');
  return {
    limit,
    offset,
    surface,
    model: asString(query.model),
    providerId: asString(query.providerId),
    keyId: asString(query.keyId),
    ok,
    stream,
    search: asString(query.search),
    since: asTimestamp(query.since),
    until: asTimestamp(query.until),
  };
}

export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function clientIp(request: FastifyRequest): string | null {
  return typeof request.ip === 'string' && request.ip.length > 0 ? request.ip : null;
}

export function userAgent(request: FastifyRequest): string | null {
  const raw = request.headers['user-agent'];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}
