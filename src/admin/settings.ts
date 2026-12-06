/**
 * `/admin/api/settings` — settings view/patch, password change, session
 * revocation, signing-secret rotation and the audit log.
 */
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import { setDashboardPassword, verifyDashboardPassword } from '../core/seed.js';
import { randomHex } from '../util/crypto.js';
import {
  ADMIN_VERSION,
  HttpError,
  activeKeyCount,
  asBool,
  asInt,
  asString,
  audit,
  fail,
  jsonBody,
  sanitizeSettings,
  settingTimestamp,
} from './util.js';
import { clearSessionCookie } from './session.js';
import { SETTING_MODELS_SYNC_PROVIDER_ID, SETTING_MODELS_SYNCED_AT } from './sync.js';

const BOOL_SETTINGS = new Set(['auto_sync_models', 'log_store_bodies', 'model_allow_unknown']);

const INT_SETTINGS: Record<string, { min: number; max: number }> = {
  max_retries: { min: 1, max: 10 },
  provider_cooldown_ms: { min: 0, max: 3_600_000 },
  request_timeout_ms: { min: 1_000, max: 3_600_000 },
  model_sync_interval_ms: { min: 30_000, max: 86_400_000 },
  log_retention_days: { min: 1, max: 3_650 },
};

const ROTATION_STRATEGIES = new Set(['round-robin', 'priority', 'random']);

function settingsView(ctx: AppContext): { settings: Record<string, string | boolean>; passwordSet: boolean } {
  return sanitizeSettings(ctx.repo.allSettings());
}

function applySetting(ctx: AppContext, key: string, value: unknown): string | null {
  if (BOOL_SETTINGS.has(key)) {
    const parsed = asBool(value);
    if (parsed === null) fail(400, 'invalid_request', `${key} must be true or false`);
    ctx.repo.setSetting(key, parsed ? 'true' : 'false');
    return parsed ? 'true' : 'false';
  }
  const range = INT_SETTINGS[key];
  if (range) {
    const parsed = asInt(value);
    if (parsed === null) fail(400, 'invalid_request', `${key} must be an integer`);
    if (parsed < range.min || parsed > range.max) {
      fail(400, 'invalid_request', `${key} must be between ${range.min} and ${range.max}`);
    }
    ctx.repo.setSetting(key, String(parsed));
    return String(parsed);
  }
  if (key === 'rotation_strategy') {
    const parsed = asString(value);
    if (!parsed || !ROTATION_STRATEGIES.has(parsed)) {
      fail(400, 'invalid_request', `rotation_strategy must be one of ${[...ROTATION_STRATEGIES].join(', ')}`);
    }
    ctx.repo.setSetting(key, parsed);
    return parsed;
  }
  if (key === 'upstream_user_agent') {
    const parsed = asString(value);
    if (!parsed || parsed.length > 200) {
      fail(400, 'invalid_request', 'upstream_user_agent must be a string of at most 200 characters');
    }
    ctx.repo.setSetting(key, parsed);
    return parsed;
  }
  return null;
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
        modelsEnabled: ctx.repo.enabledModelIds().length,
        sessionsActive: sessions.length,
      },
      syncedAt: settingTimestamp(ctx, SETTING_MODELS_SYNCED_AT),
      syncProviderId: ctx.repo.getSetting(SETTING_MODELS_SYNC_PROVIDER_ID),
    };
  });

  scope.patch('/settings', async (request) => {
    const body = jsonBody(request);
    const changed: string[] = [];
    const ignored: string[] = [];
    for (const [key, value] of Object.entries(body)) {
      const applied = applySetting(ctx, key, value);
      if (applied === null) ignored.push(key);
      else changed.push(key);
    }
    if (changed.length > 0) audit(ctx, 'settings.update', null, `changed=${changed.join(',')}`);
    return { ...settingsView(ctx), changed, ignored };
  });

  scope.post('/settings/password', async (request) => {
    const body = jsonBody(request);
    const currentPassword = asString(body.currentPassword);
    const newPassword = asString(body.newPassword);
    if (!currentPassword) fail(400, 'invalid_request', 'currentPassword is required');
    if (!newPassword) fail(400, 'invalid_request', 'newPassword is required');
    if (newPassword.length < 4) fail(400, 'invalid_request', 'newPassword must be at least 4 characters');
    if (!verifyDashboardPassword(ctx, currentPassword)) {
      throw new HttpError(400, 'invalid_password', 'Current password is incorrect');
    }
    if (newPassword === currentPassword) {
      fail(400, 'invalid_request', 'newPassword must differ from the current password');
    }
    setDashboardPassword(ctx, newPassword);
    const currentId = request.adminSession?.id ?? null;
    let revoked = 0;
    for (const session of ctx.repo.listSessions()) {
      if (session.id === currentId) continue;
      ctx.repo.deleteSession(session.id);
      revoked += 1;
    }
    audit(ctx, 'settings.password.change', null, `revokedSessions=${revoked}`);
    return { ok: true, revoked };
  });

  scope.delete('/settings/sessions', async (request) => {
    const currentId = request.adminSession?.id ?? null;
    let revoked = 0;
    for (const session of ctx.repo.listSessions()) {
      if (session.id === currentId) continue;
      ctx.repo.deleteSession(session.id);
      revoked += 1;
    }
    audit(ctx, 'settings.sessions.revoke', null, `revoked=${revoked}`);
    return { ok: true, revoked };
  });

  scope.post('/settings/rotate-secret', async (request, reply) => {
    const secret = randomHex(32);
    ctx.db.secret = secret;
    writeFileSync(resolve(ctx.config.dataDir, '.secret'), secret, { mode: 0o600 });
    // Every dashboard cookie is now invalid; gateway keys are sha256(plaintext) and keep working.
    ctx.repo.deleteAllSessions();
    clearSessionCookie(ctx, request, reply);
    audit(ctx, 'settings.secret.rotate', null, 'dashboard sessions invalidated; gateway key hashes unchanged');
    return { ok: true, secret, sessionsRevoked: true, notes: 'Gateway API keys are unaffected (sha256 of plaintext).' };
  });

  scope.get('/audit', async (request) => {
    const requested = asInt((request.query as Record<string, unknown>).limit) ?? 100;
    const limit = Math.min(Math.max(requested, 1), 500);
    return { items: ctx.repo.listAudit(limit) };
  });
}
