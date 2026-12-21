/**
 * AD-18: `GET /admin/api/diagnostics` — one self-check endpoint for operators.
 *
 * Reports what the background scheduler last did, what the storage engine looks
 * like and a list of pass/warn checks (default password, empty catalog, clock
 * skew, active cooldowns...). It never returns a secret: no key material, no
 * session ids and no upstream credentials.
 */
import { statSync } from 'node:fs';
import type { AppContext } from '../core/context.js';
import { verifyDashboardPassword, verifyDashboardPasswordAsync } from '../core/seed.js';
import { SHIPPED_DEFAULT_DASHBOARD_PASSWORD } from '../config.js';
import { SCHEMA_VERSION } from '../db/schema.js';
import { ADMIN_VERSION } from './util.js';
import { getSchedulerStatus, type SchedulerStatus } from './scheduler.js';

type DiagnosticStatus = 'ok' | 'warn' | 'fail';

interface DiagnosticCheck {
  id: string;
  status: DiagnosticStatus;
  detail: string;
}

export interface DiagnosticsReport {
  scheduler: SchedulerStatus;
  storage: {
    dbPath: string;
    walSizeBytes: number;
    dbSizeBytes: number;
    busyTimeoutMs: number;
    logRows: number;
    attemptRows: number;
    sessionRows: number;
    oldestLogTs: number | null;
  };
  checks: DiagnosticCheck[];
}

/** Schema generation this build understands, mirrored by `PRAGMA user_version`. */
const EXPECTED_SCHEMA_USER_VERSION = SCHEMA_VERSION;
/** Tables a usable database must have; a missing one means a partial/foreign file. */
const REQUIRED_TABLES = [
  'settings',
  'providers',
  'models',
  'api_keys',
  'request_logs',
  'request_attempts',
  'sessions',
  'audit_logs',
] as const;
/** Tolerated difference between the wall clock and the newest recorded timestamp. */
const CLOCK_SKEW_TOLERANCE_MS = 60_000;

function queryNumber(ctx: AppContext, sql: string): number | null {
  try {
    const row = ctx.db.db.prepare(sql).get() as Record<string, unknown> | undefined;
    if (!row) return null;
    const value = Object.values(row)[0];
    if (value === null || value === undefined) return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** True when `sqlite_master` knows about `table` (partial/foreign files answer false). */
function tableExists(ctx: AppContext, table: string): boolean {
  try {
    const row = ctx.db.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
      .get(table) as Record<string, unknown> | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

/**
 * Runs a repository read, falling back when the database cannot answer it (missing
 * table, foreign file). Diagnostics must describe a broken database, not fail on it.
 */
function safeRead<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function busyTimeoutMs(ctx: AppContext): number {
  return queryNumber(ctx, 'PRAGMA busy_timeout') ?? 0;
}

function newestRecordedTs(ctx: AppContext): number | null {
  const logTs = queryNumber(ctx, 'SELECT MAX(ts) AS c FROM request_logs');
  const auditTs = queryNumber(ctx, 'SELECT MAX(ts) AS c FROM audit_logs');
  const newest = Math.max(logTs ?? 0, auditTs ?? 0);
  return newest > 0 ? newest : null;
}

function buildChecks(ctx: AppContext, defaultPasswordInUse: boolean): DiagnosticCheck[] {
  const checks: DiagnosticCheck[] = [];
  const now = Date.now();

  // 1. Default dashboard password.
  checks.push({
    id: 'password.default',
    status: defaultPasswordInUse ? 'warn' : 'ok',
    detail: defaultPasswordInUse
      ? 'The default dashboard password is still in use; change it in Settings > Security'
      : 'The dashboard password is not the built-in default',
  });

  // 2. Enabled provider. The reads below are guarded: a database missing a table (or
  // written by a foreign build) must still produce a report instead of a 500 — that is
  // exactly the situation this endpoint exists to diagnose.
  const providers = safeRead(() => ctx.repo.listProviders(), []);
  const enabledProviders = providers.filter((provider) => provider.enabled);
  checks.push({
    id: 'providers.enabled',
    status: enabledProviders.length > 0 ? 'ok' : 'warn',
    detail:
      enabledProviders.length > 0
        ? `${enabledProviders.length} enabled provider(s)`
        : 'No enabled provider: the gateway cannot serve any request',
  });

  // 3. Active gateway key.
  const keysActive = safeRead(() => ctx.repo.countActiveApiKeys(), 0);
  checks.push({
    id: 'keys.active',
    status: keysActive > 0 ? 'ok' : 'warn',
    detail: keysActive > 0 ? `${keysActive} active gateway key(s)` : 'No active gateway key',
  });

  // 4. Enabled model.
  const modelsEnabled = safeRead(() => ctx.repo.countEnabledModels(), 0);
  checks.push({
    id: 'models.enabled',
    status: modelsEnabled > 0 ? 'ok' : 'warn',
    detail: modelsEnabled > 0 ? `${modelsEnabled} enabled model(s)` : 'No enabled model',
  });

  // 5. Schema generation vs this build, plus the tables a usable file must contain.
  const userVersion = queryNumber(ctx, 'PRAGMA user_version') ?? 0;
  const missingTables = REQUIRED_TABLES.filter((table) => !tableExists(ctx, table));
  const schemaOk = userVersion === EXPECTED_SCHEMA_USER_VERSION && missingTables.length === 0;
  // A13: a higher `user_version` means this build is older than the data file (a rollback
  // or a shared data dir). `openDatabase` no longer re-stamps it down, so name that case
  // explicitly instead of calling it "docs may be stale".
  const schemaDetail = schemaOk
    ? `schema user_version=${userVersion}, api ${ADMIN_VERSION}`
    : missingTables.length > 0
      ? `schema user_version=${userVersion} is missing table(s): ${missingTables.join(', ')}`
      : userVersion > EXPECTED_SCHEMA_USER_VERSION
        ? `schema user_version=${userVersion} is newer than this build's ${EXPECTED_SCHEMA_USER_VERSION} (api ${ADMIN_VERSION}); the data file was written by a newer release`
        : `schema user_version=${userVersion} (expected ${EXPECTED_SCHEMA_USER_VERSION}) for api ${ADMIN_VERSION}; docs may be stale`;
  checks.push({
    id: 'version.schema',
    status: schemaOk ? 'ok' : 'warn',
    detail: schemaDetail,
  });

  // 6. Clock skew against the newest recorded timestamp.
  const newest = newestRecordedTs(ctx);
  const skewed = newest !== null && newest > now + CLOCK_SKEW_TOLERANCE_MS;
  checks.push({
    id: 'clock.skew',
    status: skewed ? 'warn' : 'ok',
    detail: skewed
      ? `Newest recorded timestamp is ${Math.round((newest - now) / 1000)}s in the future; check the system clock`
      : 'System clock is consistent with recorded timestamps',
  });

  // 7. Providers currently cooling down.
  const cooling = providers.filter(
    (provider) => provider.cooldownUntil !== null && provider.cooldownUntil > now,
  );
  checks.push({
    id: 'providers.cooldown',
    status: cooling.length === 0 ? 'ok' : 'warn',
    detail:
      cooling.length === 0
        ? 'No provider is cooling down'
        : `${cooling.length} provider(s) cooling down: ${cooling.map((provider) => provider.id).join(', ')}`,
  });

  return checks;
}

function buildReport(ctx: AppContext, defaultPasswordInUse: boolean): DiagnosticsReport {
  const storage: DiagnosticsReport['storage'] = {
    dbPath: ctx.config.dbPath,
    walSizeBytes: fileSize(`${ctx.config.dbPath}-wal`),
    dbSizeBytes: fileSize(ctx.config.dbPath),
    busyTimeoutMs: busyTimeoutMs(ctx),
    logRows: queryNumber(ctx, 'SELECT COUNT(*) AS c FROM request_logs') ?? 0,
    attemptRows: queryNumber(ctx, 'SELECT COUNT(*) AS c FROM request_attempts') ?? 0,
    sessionRows: queryNumber(ctx, 'SELECT COUNT(*) AS c FROM sessions') ?? 0,
    oldestLogTs: queryNumber(ctx, 'SELECT MIN(ts) AS c FROM request_logs'),
  };
  return {
    scheduler: safeRead(
      () => getSchedulerStatus(ctx),
      {
        running: false,
        lastSyncAt: null,
        lastSyncError: null,
        nextSyncInMs: null,
        lastRecoveryAt: null,
      },
    ),
    storage,
    checks: buildChecks(ctx, defaultPasswordInUse),
  };
}

/** Synchronous variant retained for startup/tests and read-only diagnostic scripts. */
export function buildDiagnostics(ctx: AppContext): DiagnosticsReport {
  const defaultPasswordInUse = safeRead(
    () => verifyDashboardPassword(ctx, SHIPPED_DEFAULT_DASHBOARD_PASSWORD),
    false,
  );
  return buildReport(ctx, defaultPasswordInUse);
}

/** Request-path variant: scrypt verification runs off the event loop. */
export async function buildDiagnosticsAsync(ctx: AppContext): Promise<DiagnosticsReport> {
  let defaultPasswordInUse = false;
  try {
    defaultPasswordInUse = await verifyDashboardPasswordAsync(ctx, SHIPPED_DEFAULT_DASHBOARD_PASSWORD);
  } catch {
    defaultPasswordInUse = false;
  }
  return buildReport(ctx, defaultPasswordInUse);
}
