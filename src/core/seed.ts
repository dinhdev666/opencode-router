import { hashPassword, verifyPassword } from '../util/crypto.js';
import type { AppContext } from './context.js';

/** Minimal-logging default: request logs older than this are purged. */
export const DEFAULT_LOG_RETENTION_DAYS = '3';
/** Automatic catalog sync is opt-in. */
export const DEFAULT_AUTO_SYNC_MODELS = 'false';
/** How often the automatic catalog sync runs once enabled: three hours. */
export const DEFAULT_MODEL_SYNC_INTERVAL_MS = '10800000';

/**
 * Defaults this project used to ship. A stored row wins over `DEFAULT_SETTINGS` forever,
 * so a database that still holds one of these values was almost certainly never tuned by
 * the operator: it is moved to the current default once (and audited). Any other stored
 * value is an explicit choice and stays untouched.
 */
export const LEGACY_DEFAULTS: ReadonlyArray<{ key: string; from: string; to: string }> = [
  { key: 'log_retention_days', from: '30', to: DEFAULT_LOG_RETENTION_DAYS },
  { key: 'auto_sync_models', from: 'true', to: DEFAULT_AUTO_SYNC_MODELS },
  { key: 'model_sync_interval_ms', from: '300000', to: DEFAULT_MODEL_SYNC_INTERVAL_MS },
];

/** Applies every legacy-default migration that still matches; returns the migrated keys. */
export function migrateLegacyDefaults(ctx: AppContext): string[] {
  const migrated: string[] = [];
  for (const entry of LEGACY_DEFAULTS) {
    if (ctx.repo.getSetting(entry.key) !== entry.from) continue;
    ctx.repo.setSetting(entry.key, entry.to);
    ctx.repo.audit('system', 'settings.default.migrated', entry.key, `${entry.from} -> ${entry.to}`);
    migrated.push(entry.key);
  }
  return migrated;
}

/**
 * Seeds first-run defaults: dashboard password hash, settings and hygiene tasks.
 */
export function seedDefaults(ctx: AppContext): void {
  const { repo } = ctx;
  // P05: a database upgraded from the first release can still hold settings rows this build
  // dropped (`log_store_bodies`). `Repo.allSettings()` would merge such a row into an export
  // and the import parser rejects unknown keys, so the instance's own snapshot would fail to
  // restore. Boot removes the leftover rows once; the audit row keeps the cleanup visible.
  const unknownSettings = repo.deleteUnknownSettings();
  if (unknownSettings > 0) {
    repo.audit('system', 'settings.unknown.removed', null, `removed=${unknownSettings}`);
  }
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
    auto_sync_models: DEFAULT_AUTO_SYNC_MODELS,
    model_sync_interval_ms: DEFAULT_MODEL_SYNC_INTERVAL_MS,
    // Minimal logging by default: keep three days of request logs (audit rows keep
    // their own default so the security trail is not shortened by log retention).
    log_retention_days: DEFAULT_LOG_RETENTION_DAYS,
    model_allow_unknown: 'false',
  })) {
    if (repo.getSetting(key) === null) repo.setSetting(key, value);
  }
  migrateLegacyDefaults(ctx);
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