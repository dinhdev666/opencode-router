import { existsSync, mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';

export type TrustProxySetting = boolean | string | string[];

/**
 * Code default of `TRUST_PROXY`, exported so the doc-drift checker can compare the
 * documented default with the real value instead of guessing it from the source text
 * (a changed literal used to pass `pnpm check:docs` unnoticed).
 */
export const TRUST_PROXY_DEFAULT: TrustProxySetting = false;

/**
 * Upper bound on allowlisted CORS origins. A pasted list is bounded so no single
 * misconfiguration can make the gateway compare an unbounded allowlist per request.
 */
export const GATEWAY_CORS_MAX_ORIGINS = 32;
/** Password shipped by the project; warning text must compare against this literal. */
export const SHIPPED_DEFAULT_DASHBOARD_PASSWORD = '123456';

/**
 * Parses `GATEWAY_CORS_ORIGINS`: a comma-separated allowlist of **exact** origins
 * (scheme + host + optional port, no path/query/fragment, never `*`). Unset, empty or
 * comma-only means CORS is disabled. A malformed entry aborts the boot instead of
 * silently shipping a weaker allowlist; the offending value is never echoed (it is
 * only described by position), so a boot log cannot leak a pasted secret.
 */
export function parseCorsOrigins(raw: string | undefined): string[] {
  const value = (raw ?? '').trim();
  if (value.length === 0) return [];
  const origins: string[] = [];
  for (const [index, entry] of value.split(',').entries()) {
    const candidate = entry.trim();
    // An empty segment (a trailing comma, a comma run) is a formatting artefact, not a
    // malformed origin: it is skipped rather than failing the boot.
    if (candidate.length === 0) continue;
    if (!isBareHttpOrigin(candidate)) {
      throw new Error(
        `GATEWAY_CORS_ORIGINS entry ${index + 1} is not a bare http(s) origin. ` +
          'Expected exactly the serialized origin a browser sends, e.g. https://app.example.com ' +
          '(no "*", path, query, fragment, trailing slash, userinfo or whitespace).',
      );
    }
    if (!origins.includes(candidate)) origins.push(candidate);
  }
  if (origins.length > GATEWAY_CORS_MAX_ORIGINS) {
    throw new Error(
      `GATEWAY_CORS_ORIGINS lists more than ${GATEWAY_CORS_MAX_ORIGINS} distinct origins; ` +
        'split the allowlist across deployments instead of shipping one huge header check.',
    );
  }
  return origins;
}

/** True when `entry` is exactly `<scheme>://<host>[:<port>]` for http/https. */
function isBareHttpOrigin(entry: string): boolean {
  // 512 bytes comfortably covers the longest legal host plus scheme and port while
  // keeping a hostile/absurd entry out of `new URL`.
  if (entry.length > 512) return false;
  // `new URL('https://*')` parses (the WHATWG host parser accepts `*`), and a wildcard
  // origin can never be an exact match, so it is rejected explicitly.
  if (entry.includes('*')) return false;
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username.length > 0 || url.password.length > 0) return false;
  // `URL.origin` is the serialized form the browser sends (lowercased scheme/host, default
  // port dropped); requiring equality rejects a path, a query, a fragment or a trailing
  // slash, and rejects `*` (which is not parseable at all).
  return url.origin === entry;
}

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
  /**
   * Exact browser origins allowed to call `/v1/*` (CORS). Empty disables CORS entirely,
   * which is the default: no `access-control-*` header is ever emitted and a preflight
   * keeps its pre-CORS `401`/`405` answer.
   */
  gatewayCorsOrigins: string[];
  /**
   * C4: bearer token that unlocks `GET /metrics` for a Prometheus scraper. `null` (the
   * default) means the endpoint does not exist, so a fresh deployment exposes no metrics
   * until the operator opts in.
   */
  metricsToken: string | null;
}

function envTrustProxy(): TrustProxySetting {
  const raw = (process.env.TRUST_PROXY ?? '').trim();
  if (raw.length === 0) return TRUST_PROXY_DEFAULT;
  const lower = raw.toLowerCase();
  if (/^\d+$/.test(raw)) {
    throw new Error(
      `TRUST_PROXY does not accept numeric hop counts (got "${raw}"); use true, false, or a comma-separated list of trusted proxy IPs/CIDRs`,
    );
  }
  if (['false', 'no', 'off'].includes(lower)) return false;
  if (['true', 'yes', 'on'].includes(lower)) return true;
  const list = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (list.length === 0) return TRUST_PROXY_DEFAULT;
  for (const [index, entry] of list.entries()) {
    if (!isTrustedProxyEntry(entry)) {
      throw new Error(`TRUST_PROXY entry ${index + 1} must be an IP address or CIDR range`);
    }
  }
  return list.length > 0 ? list : TRUST_PROXY_DEFAULT;
}

function isTrustedProxyEntry(entry: string): boolean {
  const [address, prefix, extra] = entry.split('/');
  if (!address || extra !== undefined) return false;
  const family = isIP(address);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d+$/.test(prefix)) return false;
  const bits = Number(prefix);
  return bits >= 0 && bits <= (family === 4 ? 32 : 128);
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  return ['true', '1', 'yes', 'on'].includes(raw.trim().toLowerCase());
}

function envDashboardPassword(): string {
  const raw = (process.env.DASHBOARD_PASSWORD ?? '123456').trim();
  return raw.length > 0 ? raw : '123456';
}

function envPublicUrl(): string | null {
  const raw = (process.env.PUBLIC_URL ?? '').trim();
  if (raw.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('PUBLIC_URL must be an absolute http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('PUBLIC_URL must be an absolute http(s) URL');
  }
  return raw;
}

/**
 * P12(3): strict integer env parse. `Number.parseInt('128MB')` silently yields `128`, so a
 * unit suffix used to configure a value thousands of times smaller than the operator
 * intended (`BODY_LIMIT=128MB` → 128 bytes, `SESSION_TTL_MS=7d` → 7 ms). Only the documented
 * `/^-?\d+$/` shape is accepted; anything else aborts the boot (same fail-fast policy as
 * `GATEWAY_CORS_ORIGINS`) instead of being silently truncated. These variables are plain
 * byte/millisecond integers, so there is no unit suffix to document.
 */
function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const text = raw.trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error(
      `${name} must be a plain integer (bytes or milliseconds, no unit suffix), got "${text}". ` +
        'For example BODY_LIMIT=134217728 for 128 MiB and SESSION_TTL_MS=604800000 for 7 days.',
    );
  }
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} is outside the safe integer range: "${text}"`);
  }
  return parsed;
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
  const rawMetricsToken = (process.env.METRICS_TOKEN ?? '').trim();
  if (rawMetricsToken.length > 0 && rawMetricsToken.length < 16) {
    throw new Error('METRICS_TOKEN must be at least 16 characters when set');
  }
  return {
    host: process.env.HOST ?? '0.0.0.0',
    port: envInt('PORT', 20125),
    dataDir,
    dbPath: resolve(dataDir, 'opencode-router.db'),
    logLevel: process.env.LOG_LEVEL ?? 'info',
    // Base64 media and file payloads can be large.
    bodyLimit: envInt('BODY_LIMIT', 128 * 1024 * 1024),
    defaultDashboardPassword: envDashboardPassword(),
    secret: (process.env.ROUTER_SECRET ?? '').trim(),
    sessionTtlMs: envInt('SESSION_TTL_MS', 7 * 24 * 60 * 60 * 1000),
    // Works both for `tsx src/index.ts` (dev) and `node dist/src/index.js` (built): the
    // dashboard always lives in <repo>/web/dist and both entrypoints are launched from
    // the repository root. WEB_DIST_DIR overrides for custom deployments.
    webDistDir: process.env.WEB_DIST_DIR
      ? resolve(process.env.WEB_DIST_DIR)
      : resolve(process.cwd(), 'web/dist'),
    publicUrl: envPublicUrl(),
    trustProxy: envTrustProxy(),
    providerAllowPrivateHosts: envBool('PROVIDER_ALLOW_PRIVATE_HOSTS', false),
    // Parsed eagerly so a malformed allowlist aborts the boot (fail fast) instead of
    // being discovered per request. Never `*`: the allowlist is exact-match only.
    gatewayCorsOrigins: parseCorsOrigins(process.env.GATEWAY_CORS_ORIGINS),
    // C4: an empty/whitespace value is treated as unset (endpoint disabled) so a template
    // copied verbatim does not accidentally expose metrics with an empty token.
    metricsToken: rawMetricsToken.length > 0 ? rawMetricsToken : null,
  };
}
