import { hashPassword, verifyPassword } from '../util/crypto.js';
import type { AppContext } from './context.js';

/** Minimal-logging default: request logs older than this are purged. */
export const DEFAULT_LOG_RETENTION_DAYS = '3';
/** The value older builds seeded; a database still holding it was never tuned by hand. */
export const LEGACY_DEFAULT_LOG_RETENTION_DAYS = '30';

/**
 * Existing installs seeded `log_retention_days` with `30`, and a stored row wins over the
 * new default forever. A value that still equals the old shipped default was almost
 * certainly never chosen by the operator, so it is lowered to the minimal 3-day default
 * once (and audited); any other value is an explicit choice and stays untouched.
 */
function migrateLegacyLogRetention(ctx: AppContext): void {
  if (ctx.repo.getSetting('log_retention_days') !== LEGACY_DEFAULT_LOG_RETENTION_DAYS) return;
  ctx.repo.setSetting('log_retention_days', DEFAULT_LOG_RETENTION_DAYS);
  ctx.repo.audit(
    'system',
    'settings.log_retention.default',
    null,
    `minimal logging default applied (${LEGACY_DEFAULT_LOG_RETENTION_DAYS} -> ${DEFAULT_LOG_RETENTION_DAYS})`,
  );
}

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
    // Minimal logging by default: keep three days of request logs (audit rows keep
    // their own default so the security trail is not shortened by log retention).
    log_retention_days: DEFAULT_LOG_RETENTION_DAYS,
    model_allow_unknown: 'false',
  })) {
    if (repo.getSetting(key) === null) repo.setSetting(key, value);
  }
  migrateLegacyLogRetention(ctx);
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
 * 1-day log retention can no longer wipe the audit history. Request logs default to
 * three days (minimal logging) and are swept on boot and every local midnight.
 */
export function pruneLogs(ctx: AppContext): number {
  const now = Date.now();
  const auditDays = retentionDays(ctx, 'audit_retention_days', 90);
  const logDays = retentionDays(ctx, 'log_retention_days', 3);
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