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

/** Removes old request logs and audit entries according to the retention setting. */
export function pruneLogs(ctx: AppContext): number {
  const days = Math.max(1, ctx.repo.getInt('log_retention_days', 30));
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  ctx.repo.deleteAuditBefore(cutoff);
  return ctx.repo.deleteLogsBefore(cutoff);
}

export function verifyDashboardPassword(ctx: AppContext, password: string): boolean {
  const hash = ctx.repo.getSetting('dashboard_password_hash') ?? '';
  if (!hash) return password === ctx.config.defaultDashboardPassword;
  return verifyPassword(password, hash);
}

export function setDashboardPassword(ctx: AppContext, password: string): void {
  ctx.repo.setSetting('dashboard_password_hash', hashPassword(password));
}