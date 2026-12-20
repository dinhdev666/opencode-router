/**
 * `/admin/api/keys` — gateway API key lifecycle. The plaintext key is returned
 * exactly once (at creation) and never stored or echoed again.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ApiKeyLimitsPatch, ApiKeyRow } from '../types.js';
import { generateApiKey } from '../util/crypto.js';
import {
  ADMIN_ROUTE_LIMITS,
  HttpError,
  asBool,
  audit,
  fail,
  jsonBody,
  keyAllowedModelsCreateFrom,
  keyAllowedModelsFrom,
  keyExpiresAtCreateFrom,
  keyExpiresAtFrom,
  keyNameFrom,
  keyRateLimitCreateFrom,
  keyRateLimitFrom,
} from './util.js';

interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  suffix: string;
  enabled: boolean;
  requestCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  revokedAt: number | null;
  /** C3: requests per minute allowed for this key; `0` means unlimited. */
  rateLimitRpm: number;
  /** C3: exact model ids this key may call; an empty array allows every model. */
  allowedModels: string[];
  /** F-01: optional expiry timestamp; null means the key never expires. */
  expiresAt: number | null;
}

function apiKeyView(row: ApiKeyRow): ApiKeyView {
  return {
    id: row.id,
    name: row.name,
    prefix: row.keyPrefix,
    suffix: row.keySuffix,
    enabled: row.enabled,
    requestCount: row.requestCount,
    lastUsedAt: row.lastUsedAt,
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
    rateLimitRpm: row.rateLimitRpm,
    allowedModels: row.allowedModels,
    expiresAt: row.expiresAt,
  };
}

function loadKey(ctx: AppContext, id: string): ApiKeyRow {
  const key = ctx.repo.getApiKey(id);
  if (!key) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
  return key;
}

export function registerKeyRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/keys', async () => ({ keys: ctx.repo.listApiKeys().map(apiKeyView) }));

  scope.post('/keys', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const body = jsonBody(request);
    // A9: same cap as the snapshot import so a created key always re-imports.
    const name = keyNameFrom(body.name);
    // C3: validated before anything is created, so an invalid limit cannot leave a key
    // behind with a half-applied configuration.
    const rateLimitRpm = keyRateLimitCreateFrom(body.rateLimitRpm);
    const allowedModels = keyAllowedModelsCreateFrom(body.allowedModels);
    const expiresAt = keyExpiresAtCreateFrom(body.expiresAt);
    const { row, plaintext } = ctx.repo.createApiKey(name, { rateLimitRpm, allowedModels, expiresAt });
    audit(ctx, 'key.create', row.id, `name=${name} prefix=${row.keyPrefix}`, request);
    return { key: apiKeyView(row), plaintext };
  });

  scope.patch('/keys/:id', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const id = (request.params as { id: string }).id;
    const existing = loadKey(ctx, id);
    const body = jsonBody(request);
    const patch: { name?: string; enabled?: boolean } & ApiKeyLimitsPatch = {};
    if (body.name !== undefined) patch.name = keyNameFrom(body.name);
    if (body.enabled !== undefined) {
      const enabled = asBool(body.enabled);
      if (enabled === null) fail(400, 'invalid_request', 'enabled must be true or false');
      patch.enabled = enabled;
    }
    // C3: absent keeps the stored value; `allowedModels: []` clears the allowlist.
    const rateLimitRpm = keyRateLimitFrom(body.rateLimitRpm);
    if (rateLimitRpm !== undefined) patch.rateLimitRpm = rateLimitRpm;
    const allowedModels = keyAllowedModelsFrom(body.allowedModels);
    if (allowedModels !== undefined) patch.allowedModels = allowedModels;
    const expiresAt = keyExpiresAtFrom(body.expiresAt);
    if (expiresAt !== undefined) patch.expiresAt = expiresAt;
    if (Object.keys(patch).length === 0) fail(400, 'invalid_request', 'No supported fields to update');
    // B-15: a revoked key cannot authenticate again, so reporting `enabled:true` would
    // claim a usable credential. The dashboard maps this documented `409 key_revoked`
    // code to "create a new key" (F-01 expiry, restore/delete flows stay separate).
    if (existing.revokedAt !== null && patch.enabled === true) {
      throw new HttpError(
        409,
        'key_revoked',
        'Revoked API keys cannot be re-enabled; create a new key instead',
      );
    }
    const updated = ctx.repo.updateApiKey(id, patch);
    if (!updated) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
    audit(ctx, 'key.update', id, `fields=${Object.keys(patch).join(',')}`, request);
    return { key: apiKeyView(updated) };
  });

  scope.post('/keys/:id/revoke', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const id = (request.params as { id: string }).id;
    loadKey(ctx, id);
    const revoked = ctx.repo.updateApiKey(id, { revoked: true, enabled: false });
    if (!revoked) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
    audit(ctx, 'key.revoke', id, `name=${revoked.name}`, request);
    return { key: apiKeyView(revoked) };
  });

  // FEAT-05: replace the secret material while keeping the row identity, so
  // request counts and audit history survive. Disabled keys are rotated too —
  // only an unknown id is an error.
  scope.post('/keys/:id/rotate', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const id = (request.params as { id: string }).id;
    const existing = loadKey(ctx, id);
    // B-15: rotating a revoked key would return a fresh plaintext that can never
    // authenticate (`revokedAt` stays non-null), so refuse with the same 409 code.
    if (existing.revokedAt !== null) {
      throw new HttpError(
        409,
        'key_revoked',
        'Revoked API keys cannot be rotated; create a new key instead',
      );
    }
    const plaintext = generateApiKey();
    const rotated = ctx.repo.rotateApiKey(id, plaintext);
    if (!rotated) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
    audit(ctx, 'key.rotate', id, `name=${existing.name} prefix=${rotated.keyPrefix}`, request);
    return { key: apiKeyView(rotated), plaintext };
  });

  scope.delete('/keys/:id', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const id = (request.params as { id: string }).id;
    const removed = ctx.repo.deleteApiKey(id);
    if (!removed) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
    audit(ctx, 'key.delete', id, `removed=${removed}`, request);
    return { ok: true };
  });
}
