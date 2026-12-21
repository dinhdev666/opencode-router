import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/config.js';
import { openDatabase, type DbHandle } from '../src/db/index.js';
import { Repo } from '../src/db/repos.js';
import type { ProviderRow } from '../src/types.js';

/** Config fixture shared by every unit test: no env, no proxy trust, no private hosts, no CORS. */
export function testConfig(dir: string): AppConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    dataDir: dir,
    dbPath: join(dir, 'test.db'),
    logLevel: 'silent',
    bodyLimit: 1024,
    defaultDashboardPassword: '123456',
    secret: '',
    sessionTtlMs: 1000 * 60,
    webDistDir: join(dir, 'web'),
    publicUrl: null,
    trustProxy: false,
    providerAllowPrivateHosts: false,
    // CORS is opt-in: the default fixture must behave exactly like a pre-CORS deployment.
    gatewayCorsOrigins: [],
    // C4: metrics are opt-in too; a fixture without a token must answer 404 on /metrics.
    metricsToken: null,
  };
}

export interface TestDb {
  dataDir: string;
  handle: DbHandle;
  repo: Repo;
  cleanup(): void;
}

/**
 * Creates a throw-away temp directory for a fixture that has to compose its own config
 * (the prefix keeps per-suite temp dirs identifiable, exactly like `createTestDb`).
 */
export function tempDataDir(prefix = 'okr-test-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Creates a throw-away data dir + sqlite DB + Repo for one test. */
export function createTestDb(prefix = 'okr-test-'): TestDb {
  const dataDir = tempDataDir(prefix);
  const handle = openDatabase(testConfig(dataDir));
  const repo = new Repo(handle.db);
  return {
    dataDir,
    handle,
    repo,
    cleanup(): void {
      handle.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Minimal enabled ProviderRow for rotation tests. */
export function provider(id: string, patch: Partial<ProviderRow> = {}): ProviderRow {
  const now = Date.now();
  return {
    id,
    name: id,
    baseUrl: `https://${id}.example.com/v1`,
    apiKey: 'k',
    enabled: true,
    priority: 100,
    status: 'unknown',
    cooldownUntil: null,
    lastError: null,
    lastCheckedAt: null,
    lastLatencyMs: null,
    successCount: 0,
    failureCount: 0,
    createdAt: now,
    updatedAt: now,
    headers: {},
    modelAliases: {},
    maxConcurrency: 0,
    weight: 1,
    ...patch,
  };
}
