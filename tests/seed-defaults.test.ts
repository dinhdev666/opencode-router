/**
 * Shipped defaults and the one-time migration of values older builds seeded. A stored
 * setting row wins over `DEFAULT_SETTINGS` forever, so a legacy default has to be
 * rewritten explicitly or an upgraded install keeps it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../src/core/context.js';
import {
  DEFAULT_AUTO_SYNC_MODELS,
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_MODEL_SYNC_INTERVAL_MS,
  LEGACY_DEFAULTS,
  migrateLegacyDefaults,
  seedDefaults,
} from '../src/core/seed.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { DEFAULT_SETTINGS, Repo } from '../src/db/repos.js';
import { testConfig } from './helpers.js';

let dataDir: string;
let handle: DbHandle;
let repo: Repo;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'okr-seed-'));
  handle = openDatabase(testConfig(dataDir));
  repo = new Repo(handle.db);
});

afterEach(() => {
  handle.db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function ctx(): AppContext {
  return { repo, config: { defaultDashboardPassword: '123456' } } as unknown as AppContext;
}

function migrations(): Array<{ target: string | null; action: string }> {
  return repo
    .listAudit(50)
    .filter((row) => row.action === 'settings.default.migrated')
    .map((row) => ({ target: row.target, action: row.action }));
}

describe('shipped defaults', () => {
  it('mirrors the seed constants in DEFAULT_SETTINGS', () => {
    expect(DEFAULT_SETTINGS.log_retention_days).toBe(DEFAULT_LOG_RETENTION_DAYS);
    expect(DEFAULT_SETTINGS.auto_sync_models).toBe(DEFAULT_AUTO_SYNC_MODELS);
    expect(DEFAULT_SETTINGS.model_sync_interval_ms).toBe(DEFAULT_MODEL_SYNC_INTERVAL_MS);
    expect(DEFAULT_LOG_RETENTION_DAYS).toBe('3');
    expect(DEFAULT_AUTO_SYNC_MODELS).toBe('false');
    expect(DEFAULT_MODEL_SYNC_INTERVAL_MS).toBe('10800000'); // three hours
  });

  it('reports automatic sync as off and a three-hour interval before any row exists', () => {
    // `getSetting` falls back to DEFAULT_SETTINGS, so a fresh database already behaves.
    expect(repo.getBool('auto_sync_models')).toBe(false);
    expect(repo.getInt('model_sync_interval_ms', 0)).toBe(10_800_000);
    expect(repo.getInt('log_retention_days', 0)).toBe(3);
  });

  it('seeds the shipped defaults on a fresh database', () => {
    seedDefaults(ctx());

    expect(repo.getSetting('auto_sync_models')).toBe(DEFAULT_AUTO_SYNC_MODELS);
    expect(repo.getSetting('model_sync_interval_ms')).toBe(DEFAULT_MODEL_SYNC_INTERVAL_MS);
    expect(repo.getSetting('log_retention_days')).toBe(DEFAULT_LOG_RETENTION_DAYS);
    expect(migrations()).toEqual([]);
  });
});

describe('legacy default migration', () => {
  it('rewrites every value that still equals an old shipped default, once', () => {
    for (const entry of LEGACY_DEFAULTS) repo.setSetting(entry.key, entry.from);

    seedDefaults(ctx());

    for (const entry of LEGACY_DEFAULTS) {
      expect(repo.getSetting(entry.key), entry.key).toBe(entry.to);
    }
    expect(migrations().map((row) => row.target).sort()).toEqual(LEGACY_DEFAULTS.map((entry) => entry.key).sort());

    // A second boot is a no-op: the audit trail does not grow and values stay put.
    seedDefaults(ctx());
    expect(migrations()).toHaveLength(LEGACY_DEFAULTS.length);
  });

  it('leaves explicitly chosen values alone', () => {
    repo.setSetting('log_retention_days', '14');
    repo.setSetting('auto_sync_models', 'false');
    repo.setSetting('model_sync_interval_ms', '7200000');

    seedDefaults(ctx());

    expect(repo.getSetting('log_retention_days')).toBe('14');
    expect(repo.getSetting('auto_sync_models')).toBe('false');
    expect(repo.getSetting('model_sync_interval_ms')).toBe('7200000');
    expect(migrations()).toEqual([]);
  });

  it('reports the migrated keys from migrateLegacyDefaults', () => {
    repo.setSetting('auto_sync_models', 'true');
    repo.setSetting('log_retention_days', '30');

    expect(migrateLegacyDefaults(ctx()).sort()).toEqual(['auto_sync_models', 'log_retention_days']);
    expect(repo.getBool('auto_sync_models')).toBe(false);
  });
});
