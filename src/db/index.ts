import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AppConfig } from '../config.js';
import { SCHEMA_SQL } from './schema.js';

export interface DbHandle {
  db: DatabaseSync;
  secret: string;
}

/**
 * Opens (creating if needed) the sqlite database, applies the schema and makes
 * sure a persistent signing secret exists.
 */
export function openDatabase(config: AppConfig): DbHandle {
  const db = new DatabaseSync(config.dbPath);
  db.exec(SCHEMA_SQL);

  const secretFile = resolve(config.dataDir, '.secret');
  let secret = config.secret;
  if (!secret && existsSync(secretFile)) {
    secret = readFileSync(secretFile, 'utf8').trim();
  }
  if (!secret) {
    secret = randomBytes(32).toString('hex');
    writeFileSync(secretFile, secret, { mode: 0o600 });
  }

  return { db, secret };
}

export function nowMs(): number {
  return Date.now();
}