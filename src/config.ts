import { existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';

export type TrustProxySetting = boolean | string | string[];

/**
 * Code default of `TRUST_PROXY`, exported so the doc-drift checker can compare the
 * documented default with the real value instead of guessing it from the source text
 * (a changed literal used to pass `pnpm check:docs` unnoticed).
 */
export const TRUST_PROXY_DEFAULT: TrustProxySetting = false;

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
  /**
   * Value handed to Fastify's `trustProxy`. Defaults to `false`: without an
   * explicit opt-in, `request.ip` (and therefore the login brute-force guard and
   * `client_ip` logs) must not be attacker controlled.
   */
  trustProxy: TrustProxySetting;
  /** Provider probes/sync refuse loopback/link-local/private hosts unless enabled. */
  providerAllowPrivateHosts: boolean;
}

function envTrustProxy(): TrustProxySetting {
  const raw = (process.env.TRUST_PROXY ?? '').trim();
  if (raw.length === 0) return TRUST_PROXY_DEFAULT;
  const lower = raw.toLowerCase();
  if (['false', '0', 'no', 'off'].includes(lower)) return false;
  if (['true', '1', 'yes', 'on'].includes(lower)) return true;
  // A bare number (hop count) is accepted by proxy-addr through the string form.
  const list = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return list.length > 0 ? list : TRUST_PROXY_DEFAULT;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  return ['true', '1', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export interface DotEnvResult {
  /** True when `<cwd>/.env` existed and was parsed. */
  loaded: boolean;
  path: string;
  /** Parse/IO error for an existing but unusable file; `null` when absent or clean. */
  error: string | null;
}

/**
 * Loads `<cwd>/.env` before configuration is read, so the `.env.example` template the
 * README tells operators to copy actually works for `pnpm dev` and `pnpm start` (Node's
 * built-in loader, no dependency). Variables that already exist in the environment win,
 * so an explicit `PROVIDER_ALLOW_PRIVATE_HOSTS=true pnpm start` or a CI-runner variable
 * is never overridden by a stale file copy.
 */
export function loadDotEnv(cwd: string = process.cwd()): DotEnvResult {
  const path = resolve(cwd, '.env');
  if (!existsSync(path)) return { loaded: false, path, error: null };
  try {
    loadEnvFile(path);
    return { loaded: true, path, error: null };
  } catch (error) {
    return { loaded: false, path, error: error instanceof Error ? error.message : String(error) };
  }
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
    trustProxy: envTrustProxy(),
    providerAllowPrivateHosts: envBool('PROVIDER_ALLOW_PRIVATE_HOSTS', false),
  };
}
