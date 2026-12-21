/**
 * Consistent online SQLite backup (`pnpm backup`).
 *
 * Uses `VACUUM INTO` against the live WAL-mode database, verifies the copy with
 * `PRAGMA integrity_check`, prints its size/checksum and retains the newest 14 files
 * under `<DATA_DIR>/backups`. Stop the server before restoring a backup file.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig, loadDotEnv } from '../src/config.js';

export interface BackupResult {
  path: string;
  sizeBytes: number;
  sha256: string;
}

export function backupDatabase(
  dbPath: string,
  dataDir: string,
  now = new Date(),
  keep = 14,
): BackupResult {
  if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const target = join(dir, `opencode-router-${stamp}.db`);
  const source = new DatabaseSync(dbPath);
  try {
    source.exec('PRAGMA busy_timeout = 5000');
    source.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  } finally {
    source.close();
  }
  const verify = new DatabaseSync(target);
  try {
    const row = verify.prepare('PRAGMA integrity_check').get() as Record<string, unknown> | undefined;
    if (!row || Object.values(row)[0] !== 'ok') throw new Error('Backup integrity_check failed');
  } finally {
    verify.close();
  }
  const bytes = readFileSync(target);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const old = readdirSync(dir)
    .filter((name) => name.startsWith('opencode-router-') && name.endsWith('.db'))
    .sort()
    .reverse()
    .slice(Math.max(1, keep));
  for (const name of old) rmSync(join(dir, name), { force: true });
  return { path: target, sizeBytes: statSync(target).size, sha256 };
}

if (process.argv[1] !== undefined && new URL(process.argv[1], 'file:').href === import.meta.url) {
  const dotEnv = loadDotEnv();
  if (dotEnv.error !== null) console.warn(`Ignoring ${dotEnv.path}: ${dotEnv.error}`);
  const config = loadConfig();
  const result = backupDatabase(config.dbPath, config.dataDir);
  console.log(`Backup written: ${result.path}`);
  console.log(`Size: ${result.sizeBytes} bytes`);
  console.log(`SHA-256: ${result.sha256}`);
  console.log('Restore: stop the server, replace the database file, then start the server again.');
}
