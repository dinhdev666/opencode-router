/**
 * `/admin/api/keys` — gateway API key lifecycle. The plaintext key is returned
 * exactly once (at creation) and never stored or echoed again.
 */
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ApiKeyRow } from '../types.js';
import { generateApiKey } from '../util/crypto.js';
import { HttpError, asBool, audit, fail, jsonBody, requireString } from './util.js';

export interface ApiKeyView {
  id: string;
  name: string;
  prefix: string;
  suffix: string;
  enabled: boolean;
  requestCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  revokedAt: number | null;
}

export function apiKeyView(row: ApiKeyRow): ApiKeyView {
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
  };
}

function loadKey(ctx: AppContext, id: string): ApiKeyRow {
  const key = ctx.repo.getApiKey(id);
  if (!key) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
  return key;
}

export function registerKeyRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/keys', async () => ({ keys: ctx.repo.listApiKeys().map(apiKeyView) }));

  scope.post('/keys', async (request) => {
    const body = jsonBody(request);
    const name = requireString(body.name, 'name');
    const { row, plaintext } = ctx.repo.createApiKey(name);
    audit(ctx, 'key.create', row.id, `name=${name} prefix=${row.keyPrefix}`, request);
    return { key: apiKeyView(row), plaintext };
  });

  scope.patch('/keys/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    loadKey(ctx, id);
    const body = jsonBody(request);
    const patch: { name?: string; enabled?: boolean } = {};
    if (body.name !== undefined) patch.name = requireString(body.name, 'name');
    if (body.enabled !== undefined) {
      const enabled = asBool(body.enabled);
      if (enabled === null) fail(400, 'invalid_request', 'enabled must be true or false');
      patch.enabled = enabled;
    }
    if (Object.keys(patch).length === 0) fail(400, 'invalid_request', 'No supported fields to update');
    const updated = ctx.repo.updateApiKey(id, patch);
    if (!updated) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
    audit(ctx, 'key.update', id, `fields=${Object.keys(patch).join(',')}`, request);
    return { key: apiKeyView(updated) };
  });

  scope.post('/keys/:id/revoke', async (request) => {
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
  scope.post('/keys/:id/rotate', async (request) => {
    const id = (request.params as { id: string }).id;
    const existing = loadKey(ctx, id);
    const plaintext = generateApiKey();
    const rotated = ctx.repo.rotateApiKey(id, plaintext);
    if (!rotated) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
    audit(ctx, 'key.rotate', id, `name=${existing.name} prefix=${rotated.keyPrefix}`, request);
    return { key: apiKeyView(rotated), plaintext };
  });

  scope.delete('/keys/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const removed = ctx.repo.deleteApiKey(id);
    if (!removed) throw new HttpError(404, 'key_not_found', `API key "${id}" not found`);
    audit(ctx, 'key.delete', id, `removed=${removed}`, request);
    return { ok: true };
  });
}
