import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

export interface AppConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  logLevel: string;
  bodyLimit: number;
  /** Default dashboard password used only when no password hash exists yet. */
  defaultDashboardPassword: string;
  /** Secret used to sign dashboard session cookies + hash gateway keys. */
  secret: string;
  sessionTtlMs: number;
  webDistDir: string;
  publicUrl: string | null;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(): AppConfig {
  const dataDir = resolve(process.env.DATA_DIR ?? './data');
  mkdirSync(dataDir, { recursive: true });
  return {
    host: process.env.HOST ?? '0.0.0.0',
    port: envInt('PORT', 20125),
    dataDir,
    dbPath: resolve(dataDir, 'opencode-router.db'),
    logLevel: process.env.LOG_LEVEL ?? 'info',
    // Base64 media and file payloads can be large.
    bodyLimit: envInt('BODY_LIMIT', 128 * 1024 * 1024),
    defaultDashboardPassword: process.env.DASHBOARD_PASSWORD ?? '123456',
    secret: process.env.ROUTER_SECRET ?? '',
    sessionTtlMs: envInt('SESSION_TTL_MS', 7 * 24 * 60 * 60 * 1000),
    // Works both for `tsx src/index.ts` (dev) and `node dist/src/index.js` (built): the
    // dashboard always lives in <repo>/web/dist and both entrypoints are launched from
    // the repository root. WEB_DIST_DIR overrides for custom deployments.
    webDistDir: process.env.WEB_DIST_DIR
      ? resolve(process.env.WEB_DIST_DIR)
      : resolve(process.cwd(), 'web/dist'),
    publicUrl: process.env.PUBLIC_URL ?? null,
  };
}
