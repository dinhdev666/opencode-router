/**
 * `/admin/api/settings` — settings view/patch, password change, session
 * revocation, signing-secret rotation and the audit log.
 */
import { chmodSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../core/context.js';
import { setDashboardPassword, verifyDashboardPasswordAsync } from '../core/seed.js';
import { SETTING_MODELS_SYNC_PROVIDER_ID, SETTING_MODELS_SYNCED_AT } from '../db/repos.js';
import { randomHex } from '../util/crypto.js';
import {
  ADMIN_ROUTE_LIMITS,
  ADMIN_VERSION,
  HttpError,
  MAX_IGNORED_SETTING_KEYS,
  MAX_IGNORED_SETTING_KEY_CHARS,
  MAX_SETTINGS_PATCH_KEYS,
  asString,
  assertPasswordLength,
  audit,
  csvEscape,
  fail,
  jsonBody,
  queryInt,
  queryTimestamp,
  sanitizeSettings,
  settingTimestamp,
  validateSetting,
} from './util.js';
import {
  clearTransferAttempts,
  finishPasswordAttempt,
  reservePasswordAttempt,
} from './transfer.js';
import { sendTestAlert } from './alerts.js';

function settingsView(ctx: AppContext): { settings: Record<string, string | boolean>; passwordSet: boolean } {
  return sanitizeSettings(ctx.repo.allSettings());
}

const AUDIT_FILTER_FIELDS = ['action', 'actor', 'since', 'until', 'limit', 'offset', 'format'] as const;
const MAX_AUDIT_FILTER_CHARS = 200;

function auditFilter(request: { query: unknown }): {
  action: string | null;
  actor: string | null;
  since: number | null;
  until: number | null;
  limit: number;
  offset: number;
} {
  const raw = (request.query ?? {}) as Record<string, unknown>;
  for (const field of AUDIT_FILTER_FIELDS) {
    if (Array.isArray(raw[field])) {
      fail(400, 'invalid_request', `Query parameter "${field}" must be given at most once`);
    }
  }
  const action = asString(raw.action);
  const actor = asString(raw.actor);
  if (action !== null && action.length > MAX_AUDIT_FILTER_CHARS) {
    fail(400, 'invalid_request', `action must be at most ${MAX_AUDIT_FILTER_CHARS} characters`);
  }
  if (actor !== null && actor.length > MAX_AUDIT_FILTER_CHARS) {
    fail(400, 'invalid_request', `actor must be at most ${MAX_AUDIT_FILTER_CHARS} characters`);
  }
  return {
    action,
    actor,
    since: queryTimestamp(raw.since, 'since'),
    until: queryTimestamp(raw.until, 'until'),
    limit: raw.limit === undefined ? 100 : queryInt(raw.limit, 'limit', 1, 500),
    offset: raw.offset === undefined ? 0 : queryInt(raw.offset, 'offset', 0, 1_000_000),
  };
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
    // A8: the counts object is a documented dashboard contract, not a dump of table
    // names. Every key here is read by `web/src/pages/Settings.tsx` (or listed in
    // docs/SPEC.md §3), so the two sides cannot drift silently again.
    const tableCounts = ctx.repo.tableCounts();
    return {
      settings: view.settings,
      sessions,
      dbPath: ctx.config.dbPath,
      dataDir: ctx.config.dataDir,
      version: ADMIN_VERSION,
      uptimeMs: Date.now() - ctx.startedAt,
      startedAt: ctx.startedAt,
      counts: {
        providers: tableCounts.providers ?? 0,
        models: tableCounts.models ?? 0,
        modelsEnabled: ctx.repo.countEnabledModels(),
        keys: tableCounts.api_keys ?? 0,
        logs: tableCounts.request_logs ?? 0,
        // A9: a true count, not `sessions.length` (capped at 50 and including rows
        // `resolveSession` would already reject).
        sessions: ctx.repo.countActiveSessions(),
        audit: tableCounts.audit_logs ?? 0,
      },
      syncedAt: settingTimestamp(ctx, SETTING_MODELS_SYNCED_AT),
      syncProviderId: ctx.repo.getSetting(SETTING_MODELS_SYNC_PROVIDER_ID) || null,
    };
  });

  scope.patch('/settings', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const body = jsonBody(request);
    const changed: string[] = [];
    const ignored: string[] = [];
    const updates: Array<[string, string]> = [];
    const entries = Object.entries(body);
    if (entries.length > MAX_SETTINGS_PATCH_KEYS) {
      fail(
        413,
        'payload_too_large',
        `Settings patch may contain at most ${MAX_SETTINGS_PATCH_KEYS} keys`,
      );
    }
    let ignoredChars = 0;
    for (const [key, value] of entries) {
      const validated = validateSetting(key, value);
      if (validated === null) {
        // B-17/I-04: never echo an unbounded unknown-key list.
        if (
          ignored.length >= MAX_IGNORED_SETTING_KEYS ||
          ignoredChars + key.length > MAX_IGNORED_SETTING_KEY_CHARS
        ) {
          fail(
            413,
            'payload_too_large',
            `Unknown settings are limited to ${MAX_IGNORED_SETTING_KEYS} keys and ${MAX_IGNORED_SETTING_KEY_CHARS} characters`,
          );
        }
        ignored.push(key);
        ignoredChars += key.length;
      } else {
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

  scope.post('/settings/password', ADMIN_ROUTE_LIMITS.credentials, async (request, reply) => {
    const body = jsonBody(request);
    const currentPassword = asString(body.currentPassword);
    const newPassword = asString(body.newPassword);
    if (!currentPassword) fail(400, 'invalid_request', 'currentPassword is required');
    if (!newPassword) fail(400, 'invalid_request', 'newPassword is required');
    assertPasswordLength(currentPassword, 'currentPassword');
    assertPasswordLength(newPassword, 'newPassword');
    if (newPassword.length < 8) fail(400, 'invalid_request', 'newPassword must be at least 8 characters');
    if (newPassword === '123456') {
      fail(400, 'invalid_request', 'newPassword must not be the shipped default password');
    }
    // A10: a stolen session cookie must not give an unlimited scrypt oracle on the
    // password guarding the instance. The bucket is shared with the transfer routes
    // (same credential, same per-session window); failures are audited.
    const sessionId = request.adminSession?.id ?? null;
    reservePasswordAttempt(ctx, sessionId, 'settings.password', request, reply);
    const now = Date.now();
    let verified = false;
    try {
      verified = await verifyDashboardPasswordAsync(ctx, currentPassword);
    } catch (error) {
      finishPasswordAttempt(sessionId, false, now);
      throw error;
    }
    if (!verified) {
      finishPasswordAttempt(sessionId, true, now);
      audit(ctx, 'settings.password.denied', null, 'invalid current password', request);
      throw new HttpError(400, 'invalid_password', 'Current password is incorrect');
    }
    finishPasswordAttempt(sessionId, false, now);
    if (newPassword === currentPassword) {
      fail(400, 'invalid_request', 'newPassword must differ from the current password');
    }
    const revoked = ctx.repo.transaction(() => {
      setDashboardPassword(ctx, newPassword);
      return ctx.repo.deleteOtherSessions(sessionId);
    });
    clearTransferAttempts(sessionId);
    audit(ctx, 'settings.password.change', null, `revokedSessions=${revoked}`, request);
    return { ok: true, revoked };
  });

  scope.delete('/settings/sessions', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    const currentId = request.adminSession?.id ?? null;
    const revoked = ctx.repo.deleteOtherSessions(currentId);
    audit(ctx, 'settings.sessions.revoke', null, `revoked=${revoked}`, request);
    return { ok: true, revoked };
  });

  scope.post('/alerts/test', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
    if (!ctx.repo.getSetting('alert_webhook_url')) {
      fail(400, 'invalid_request', 'Alert webhook URL is not configured');
    }
    await sendTestAlert(ctx);
    audit(ctx, 'alerts.test', null, 'webhook test delivered', request);
    return { ok: true };
  });

  // Per-session revoke (FEAT-03). Deleting your own session would log you out
  // mid-action, so that case is a 400 and the UI asks for confirmation instead.
  scope.delete('/settings/sessions/:id', ADMIN_ROUTE_LIMITS.mutation, async (request) => {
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

  scope.post('/settings/rotate-secret', ADMIN_ROUTE_LIMITS.mutation, async (request, reply) => {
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
    // F-03: filtered/paginated reads keep the legacy `items` key and add paging metadata.
    const query = auditFilter(request);
    const page = ctx.repo.listAuditPage(query);
    return { items: page.rows, total: page.total, limit: query.limit, offset: query.offset };
  });

  scope.get('/audit/export', async (request, reply) => {
    const rawFormat = asString((request.query as Record<string, unknown>).format) ?? 'json';
    const format = rawFormat.toLowerCase();
    if (format !== 'json' && format !== 'csv') {
      fail(400, 'invalid_request', 'format must be json or csv');
    }
    const query = auditFilter(request);
    const page = ctx.repo.listAuditPage({ ...query, limit: 5_000, offset: 0 }, 5_000);
    const truncated = page.total > page.rows.length;
    audit(ctx, 'audit.export', null, `format=${format} rows=${page.rows.length} total=${page.total}`, request);
      if (truncated) reply.header('x-export-truncated', 'true');
      reply.header('cache-control', 'no-store');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    if (format === 'csv') {
      const header = ['id', 'ts', 'iso', 'actor', 'action', 'target', 'detail'].join(',');
      const lines = page.rows.map((row) =>
        [
          row.id,
          row.ts,
          new Date(row.ts).toISOString(),
          row.actor,
          row.action,
          row.target,
          row.detail,
        ]
          .map(csvEscape)
          .join(','),
      );
      reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="opencode-router-audit-${stamp}.csv"`);
      return reply.send([header, ...lines].join('\r\n') + '\r\n');
    }
    reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="opencode-router-audit-${stamp}.json"`);
    return reply.send(
      JSON.stringify({ exportedAt: Date.now(), total: page.total, count: page.rows.length, truncated, items: page.rows }, null, 2),
    );
  });
}
