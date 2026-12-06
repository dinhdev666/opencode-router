import { hashPassword, verifyPassword } from '../util/crypto.js';
import type { AppContext } from './context.js';

/**
 * Seeds first-run defaults: dashboard password hash, settings and hygiene tasks.
 */
export function seedDefaults(ctx: AppContext): void {
  const { repo } = ctx;
  const existingHash = repo.getSetting('dashboard_password_hash') ?? '';
  if (!existingHash) {
    const password = ctx.config.defaultDashboardPassword;
    repo.setSetting('dashboard_password_hash', hashPassword(password));
    repo.audit('system', 'settings.password.initialized', null, 'Default dashboard password hashed at first boot');
  }
  for (const [key, value] of Object.entries({
    rotation_strategy: 'round-robin',
    max_retries: '3',
    provider_cooldown_ms: '60000',
    request_timeout_ms: '600000',
    auto_sync_models: 'true',
    model_sync_interval_ms: '300000',
    log_retention_days: '30',
    model_allow_unknown: 'false',
  })) {
    if (repo.getSetting(key) === null) repo.setSetting(key, value);
  }
  repo.purgeExpiredSessions();
}

const DAY_MS = 24 * 60 * 60 * 1000;

function retentionDays(ctx: AppContext, key: string, fallback: number): number {
  const configured = ctx.repo.getInt(key, fallback);
  if (!Number.isFinite(configured)) return fallback;
  return Math.min(Math.max(configured, 1), 3_650);
}

/**
 * Removes old request logs and audit entries according to their retention settings.
 * FEAT-05: the security trail is pruned by `audit_retention_days` (default 90), so a
 * 1-day log retention can no longer wipe the audit history.
 */
export function pruneLogs(ctx: AppContext): number {
  const now = Date.now();
  const auditDays = retentionDays(ctx, 'audit_retention_days', 90);
  const logDays = retentionDays(ctx, 'log_retention_days', 30);
  ctx.repo.deleteAuditBefore(now - auditDays * DAY_MS);
  return ctx.repo.deleteLogsBefore(now - logDays * DAY_MS);
}

export function verifyDashboardPassword(ctx: AppContext, password: string): boolean {
  const hash = ctx.repo.getSetting('dashboard_password_hash') ?? '';
  if (!hash) return password === ctx.config.defaultDashboardPassword;
  return verifyPassword(password, hash);
}

export function setDashboardPassword(ctx: AppContext, password: string): void {
  ctx.repo.setSetting('dashboard_password_hash', hashPassword(password));
}