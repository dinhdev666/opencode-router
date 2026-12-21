import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, linkSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config.js';
import { LOG_FTS_SQL, SCHEMA_SQL, SCHEMA_VERSION } from './schema.js';

export interface DbHandle {
  db: DatabaseSync;
  secret: string;
}

/** Current `PRAGMA user_version`, or `null` when the file cannot answer it. */
function schemaUserVersion(db: DatabaseSync): number | null {
  try {
    const row = db.prepare('PRAGMA user_version').get() as Record<string, unknown> | undefined;
    const value = row === undefined ? undefined : Object.values(row)[0];
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Columns generation 3 adds to `api_keys` (C3), with the exact `ALTER TABLE` body so a
 * fresh file (columns already in `CREATE TABLE`) and an existing one converge. Added
 * columns land at the end of the table, which is all the migration needs.
 */
const API_KEY_COLUMNS: ReadonlyArray<{ name: string; definition: string }> = [
  { name: 'rate_limit_rpm', definition: 'rate_limit_rpm INTEGER NOT NULL DEFAULT 0' },
  { name: 'allowed_models', definition: "allowed_models TEXT NOT NULL DEFAULT '[]'" },
  { name: 'expires_at', definition: 'expires_at INTEGER' },
  { name: 'daily_request_limit', definition: 'daily_request_limit INTEGER NOT NULL DEFAULT 0' },
  { name: 'daily_token_limit', definition: 'daily_token_limit INTEGER NOT NULL DEFAULT 0' },
  { name: 'monthly_token_limit', definition: 'monthly_token_limit INTEGER NOT NULL DEFAULT 0' },
];

/** Column names `PRAGMA table_info` reports, or `null` when the table does not exist yet. */
function tableColumns(db: DatabaseSync, table: string): Set<string> | null {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>;
    if (rows.length === 0) return null;
    return new Set(rows.map((row) => String(row.name)));
  } catch {
    return null;
  }
}

/**
 * C3: `CREATE TABLE IF NOT EXISTS` never reshapes a table that already exists, so an
 * existing database needs an explicit migration. Guarded by `PRAGMA table_info` (not by
 * the stamped version alone) so it is idempotent and also repairs a column a half-applied
 * migration left missing. New columns carry a default, so existing rows are valid
 * immediately, and SQLite never rejects this `ALTER TABLE` on a populated table.
 */
function migrateApiKeyColumns(db: DatabaseSync): void {
  // Serialize the check-and-ALTER across processes. A concurrent first boot otherwise
  // reads the same missing column and one ALTER fails with duplicate-column.
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = tableColumns(db, 'api_keys');
    if (columns !== null) {
      for (const column of API_KEY_COLUMNS) {
        if (columns.has(column.name)) continue;
        db.exec(`ALTER TABLE api_keys ADD COLUMN ${column.definition}`);
        columns.add(column.name);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw error;
  }
}

function ensureColumn(db: DatabaseSync, table: string, name: string, definition: string): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const columns = tableColumns(db, table);
    if (columns !== null && !columns.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw error;
  }
}

/**
 * Opens (creating if needed) the sqlite database, applies the schema and makes
 * sure a persistent signing secret exists.
 */
export function openDatabase(config: AppConfig): DbHandle {
  const db = new DatabaseSync(config.dbPath);
  db.exec(SCHEMA_SQL);
  // FTS5 is compiled into macOS/Windows Node SQLite but absent from some Linux builds.
  // Search falls back to LIKE when the optional module is unavailable.
  try {
    db.exec(LOG_FTS_SQL);
    try {
      db.exec(
        `INSERT INTO request_logs_fts (id, model, provider_name, key_name, error_message)
         SELECT id, model, provider_name, key_name, error_message FROM request_logs
         WHERE id NOT IN (SELECT id FROM request_logs_fts)`,
      );
    } catch {
      /* index backfill is best-effort; the LIKE fallback remains available */
    }
  } catch {
    /* FTS5 unavailable: request_logs keeps working without the optional index. */
  }
  // Column-level migrations run before the version stamp so the stamped generation always
  // describes a file this build can read.
  migrateApiKeyColumns(db);
  ensureColumn(db, 'request_logs', 'upstream_request_id', 'TEXT');
  ensureColumn(db, 'request_attempts', 'upstream_request_id', 'TEXT');
  ensureColumn(db, 'providers', 'headers', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'providers', 'model_aliases', "TEXT NOT NULL DEFAULT '{}'");
  ensureColumn(db, 'providers', 'max_concurrency', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'providers', 'weight', 'INTEGER NOT NULL DEFAULT 1');

  // Stamp the schema generation only when the file is older (or brand new): the write
  // needs the header lock, and an already-initialized file must not take it on every boot
  // (a second process may be applying the schema while another holds a transaction).
  //
  // A13: a file carrying a *higher* version was written by a newer build. Re-stamping it
  // down to this build's number used to hide exactly the mismatch `/diagnostics` exists
  // to report (`version.schema` said `ok` while the code was older than the schema).
  const currentUserVersion = schemaUserVersion(db);
  if (currentUserVersion === null || currentUserVersion < SCHEMA_VERSION) {
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  const secretFile = resolve(config.dataDir, '.secret');
  let secret = config.secret.trim();
  if (!secret && existsSync(secretFile)) {
    secret = readFileSync(secretFile, 'utf8').trim();
    // Best-effort: tighten a pre-existing secret file opened by this process.
    try {
      chmodSync(secretFile, 0o600);
    } catch {
      /* Windows has no POSIX mode bits */
    }
  }
  if (!secret) {
    const candidate = randomBytes(32).toString('hex');
    // Publish a complete file with an atomic exclusive link so two first-boot processes
    // cannot observe a half-written secret or keep different losing secrets in memory.
    const tempFile = `${secretFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tempFile, candidate, { mode: 0o600, flag: 'wx' });
    try {
      linkSync(tempFile, secretFile);
      secret = candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      secret = readFileSync(secretFile, 'utf8').trim();
      if (!secret) {
        // A legacy empty file is not a usable secret; replace it and tighten permissions.
        writeFileSync(secretFile, candidate, { mode: 0o600 });
        secret = candidate;
      }
    } finally {
      rmSync(tempFile, { force: true });
    }
    try {
      chmodSync(secretFile, 0o600);
    } catch {
      /* Windows has no POSIX mode bits */
    }
  }

  return { db, secret };
}
