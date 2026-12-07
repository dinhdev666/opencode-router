/**
 * `/admin/api/settings` — settings view/patch, password change, session
 * revocation, signing-secret rotation and the audit log.
 */
import { chmodSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import { setDashboardPassword, verifyDashboardPassword } from '../core/seed.js';
import { randomHex } from '../util/crypto.js';
import {
  ADMIN_CREDENTIAL_BODY_LIMIT,
  ADMIN_VERSION,
  HttpError,
  activeKeyCount,
  asString,
  assertPasswordLength,
  audit,
  fail,
  jsonBody,
  queryInt,
  sanitizeSettings,
  settingTimestamp,
  validateSetting,
} from './util.js';
import { SETTING_MODELS_SYNC_PROVIDER_ID, SETTING_MODELS_SYNCED_AT } from './sync.js';

function settingsView(ctx: AppContext): { settings: Record<string, string | boolean>; passwordSet: boolean } {
  return sanitizeSettings(ctx.repo.allSettings());
}

export function registerSettingsRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/settings', async (request) => {
    const currentId = request.adminSession?.id ?? null;
    const sessions = ctx.repo.listSessions().map((session) => ({
      id: session.id,
      createdAt: session.createdAt,
      expiresAt: session.expiresAt,
      lastSeenAt: session.lastSeenAt,
      clientIp: session.clientIp,
      userAgent: session.userAgent,
      current: session.id === currentId,
    }));
    const view = settingsView(ctx);
    const counts = ctx.repo.tableCounts();
    return {
      settings: view.settings,
      sessions,
      dbPath: ctx.config.dbPath,
      dataDir: ctx.config.dataDir,
      version: ADMIN_VERSION,
      uptimeMs: Date.now() - ctx.startedAt,
      startedAt: ctx.startedAt,
      counts: {
        ...counts,
        keysActive: activeKeyCount(ctx),
        modelsEnabled: ctx.repo.countEnabledModels(),
        sessionsActive: sessions.length,
      },
      syncedAt: settingTimestamp(ctx, SETTING_MODELS_SYNCED_AT),
      syncProviderId: ctx.repo.getSetting(SETTING_MODELS_SYNC_PROVIDER_ID) || null,
    };
  });

  scope.patch('/settings', async (request) => {
    const body = jsonBody(request);
    const changed: string[] = [];
    const ignored: string[] = [];
    const updates: Array<[string, string]> = [];
    for (const [key, value] of Object.entries(body)) {
      const validated = validateSetting(key, value);
      if (validated === null) ignored.push(key);
      else {
        changed.push(key);
        updates.push([key, validated]);
      }
    }
    if (updates.length > 0) {
      ctx.repo.transaction(() => {
        for (const [key, value] of updates) ctx.repo.setSetting(key, value);
      });
      audit(ctx, 'settings.update', null, `changed=${changed.join(',')}`, request);
    }
    return { ...settingsView(ctx), changed, ignored };
  });

  scope.post('/settings/password', { bodyLimit: ADMIN_CREDENTIAL_BODY_LIMIT }, async (request) => {
    const body = jsonBody(request);
    const currentPassword = asString(body.currentPassword);
    const newPassword = asString(body.newPassword);
    if (!currentPassword) fail(400, 'invalid_request', 'currentPassword is required');
    if (!newPassword) fail(400, 'invalid_request', 'newPassword is required');
    assertPasswordLength(currentPassword, 'currentPassword');
    assertPasswordLength(newPassword, 'newPassword');
    if (newPassword.length < 4) fail(400, 'invalid_request', 'newPassword must be at least 4 characters');
    if (!verifyDashboardPassword(ctx, currentPassword)) {
      throw new HttpError(400, 'invalid_password', 'Current password is incorrect');
    }
    if (newPassword === currentPassword) {
      fail(400, 'invalid_request', 'newPassword must differ from the current password');
    }
    setDashboardPassword(ctx, newPassword);
    const currentId = request.adminSession?.id ?? null;
    const revoked = ctx.repo.deleteOtherSessions(currentId);
    audit(ctx, 'settings.password.change', null, `revokedSessions=${revoked}`, request);
    return { ok: true, revoked };
  });

  scope.delete('/settings/sessions', async (request) => {
    const currentId = request.adminSession?.id ?? null;
    const revoked = ctx.repo.deleteOtherSessions(currentId);
    audit(ctx, 'settings.sessions.revoke', null, `revoked=${revoked}`, request);
    return { ok: true, revoked };
  });

  // Per-session revoke (FEAT-03). Deleting your own session would log you out
  // mid-action, so that case is a 400 and the UI asks for confirmation instead.
  scope.delete('/settings/sessions/:id', async (request) => {
    const id = (request.params as { id: string }).id;
    const currentId = request.adminSession?.id ?? null;
    if (id === currentId) {
      throw new HttpError(400, 'cannot_revoke_current', 'Cannot revoke the current session; use logout instead');
    }
    if (!ctx.repo.getSession(id)) {
      throw new HttpError(404, 'session_not_found', `Session "${id}" not found`);
    }
    ctx.repo.deleteSession(id);
    audit(ctx, 'settings.session.revoke', id, null, request);
    return { ok: true, revoked: 1 };
  });

  scope.post('/settings/rotate-secret', async (request, reply) => {
    // An env-provided ROUTER_SECRET always wins over <dataDir>/.secret at boot
    // (see openDatabase), so rotating here would be silently reverted on restart:
    // refuse instead of deleting every session for nothing. Detected in admin code
    // because the config contract does not expose a `secretFromEnv` flag.
    if ((process.env.ROUTER_SECRET ?? '').trim().length > 0) {
      throw new HttpError(
        409,
        'secret_from_env',
        'ROUTER_SECRET is set; the signing secret is managed by the environment. Unset it and restart to rotate from the dashboard.',
      );
    }
    const secret = randomHex(32);
    const secretPath = resolve(ctx.config.dataDir, '.secret');
    try {
      // Durable first: if the write fails nothing changes and no session is lost.
      writeFileSync(secretPath, secret, { mode: 0o600 });
      // A5: `mode` only applies when the file is created, so a pre-existing `.secret`
      // with looser bits would stay world-readable after a rotation.
      try {
        chmodSync(secretPath, 0o600);
      } catch {
        // Windows has no POSIX mode bits; the write already succeeded.
      }
    } catch (error) {
      ctx.logger?.error?.({ err: error }, 'failed to persist rotated signing secret');
      throw new HttpError(500, 'secret_persist_failed', 'Could not persist the new signing secret; nothing was changed');
    }
    ctx.db.secret = secret;
    // Every dashboard cookie is now invalid; gateway keys are sha256(plaintext) and keep working.
    ctx.repo.deleteAllSessions();
    reply.header('cache-control', 'no-store');
    audit(ctx, 'settings.secret.rotate', null, 'dashboard sessions invalidated; gateway key hashes unchanged', request);
    return { ok: true, secret, sessionsRevoked: true, notes: 'Gateway API keys are unaffected (sha256 of plaintext).' };
  });

  scope.get('/audit', async (request) => {
    // AD-22: `limit=abc`/`limit=-5` used to fall back silently; `/logs` rejects them,
    // so both routes now share the documented 1..500 range.
    const query = request.query as Record<string, unknown>;
    const limit = query.limit === undefined ? 100 : queryInt(query.limit, 'limit', 1, 500);
    return { items: ctx.repo.listAudit(limit) };
  });
}
