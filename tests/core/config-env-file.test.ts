import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { TRUST_PROXY_DEFAULT, loadConfig, loadDotEnv } from '../../src/config.js';

/**
 * Regression coverage for the `.env` bootstrap: the README/`.env.example` workflow only
 * works when the server loads the file, and the loaded values must never shadow variables
 * that are already in the environment (a CI runner or an explicit
 * `PROVIDER_ALLOW_PRIVATE_HOSTS=true pnpm start` has to win).
 */

const createdDirs: string[] = [];
const touchedEnv = new Set<string>();

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'okr-env-file-'));
  createdDirs.push(dir);
  return dir;
}

function setEnv(name: string, value: string | undefined): void {
  touchedEnv.add(name);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const name of touchedEnv) delete process.env[name];
  touchedEnv.clear();
  while (createdDirs.length > 0) rmSync(createdDirs.pop()!, { recursive: true, force: true });
});

describe('loadDotEnv', () => {
  it('reports a missing file without touching the environment', () => {
    const dir = tempDir();
    setEnv('OKR_DOTENV_MISSING', undefined);

    const result = loadDotEnv(dir);

    expect(result).toEqual({ loaded: false, path: join(dir, '.env'), error: null });
    expect(process.env.OKR_DOTENV_MISSING).toBeUndefined();
  });

  it('loads .env assignments into process.env', () => {
    const dir = tempDir();
    setEnv('OKR_DOTENV_FROM_FILE', undefined);
    writeFileSync(join(dir, '.env'), 'OKR_DOTENV_FROM_FILE=file-value\n', 'utf8');

    const result = loadDotEnv(dir);

    expect(result.loaded).toBe(true);
    expect(result.error).toBeNull();
    expect(process.env.OKR_DOTENV_FROM_FILE).toBe('file-value');
  });

  it('never overrides a variable that already exists in the environment', () => {
    const dir = tempDir();
    setEnv('OKR_DOTENV_PRECEDENCE', 'from-shell');
    writeFileSync(join(dir, '.env'), 'OKR_DOTENV_PRECEDENCE=from-file\n', 'utf8');

    loadDotEnv(dir);

    expect(process.env.OKR_DOTENV_PRECEDENCE).toBe('from-shell');
  });

  it('reports an unusable file instead of throwing', () => {
    const dir = tempDir();
    // A directory named `.env` makes the loader fail; the server must still boot.
    mkdirSync(join(dir, '.env'));

    const result = loadDotEnv(dir);

    expect(result.loaded).toBe(false);
    expect(result.error).not.toBeNull();
  });

  it('makes PROVIDER_ALLOW_PRIVATE_HOSTS from .env reach loadConfig', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    setEnv('PROVIDER_ALLOW_PRIVATE_HOSTS', undefined);
    writeFileSync(join(dir, '.env'), 'PROVIDER_ALLOW_PRIVATE_HOSTS=true\n', 'utf8');

    expect(loadDotEnv(dir).loaded).toBe(true);
    expect(loadConfig().providerAllowPrivateHosts).toBe(true);
  });
});

describe('TRUST_PROXY default (T15)', () => {
  it('is the exported constant: false unless explicitly opted in', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    setEnv('TRUST_PROXY', undefined);

    // The doc checker reads TRUST_PROXY_DEFAULT, so it must be the real fallback.
    expect(TRUST_PROXY_DEFAULT).toBe(false);
    expect(loadConfig().trustProxy).toBe(false);
  });

  it('accepts the documented opt-in forms', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);

    setEnv('TRUST_PROXY', 'true');
    expect(loadConfig().trustProxy).toBe(true);

    setEnv('TRUST_PROXY', '10.0.0.0/8, 127.0.0.1');
    expect(loadConfig().trustProxy).toEqual(['10.0.0.0/8', '127.0.0.1']);
  });

  it('rejects numeric hop counts and malformed proxy entries instead of misinterpreting them', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    for (const value of ['1', '2', '127.0.0.1/999', 'not-an-ip']) {
      setEnv('TRUST_PROXY', value);
      expect(() => loadConfig(), value).toThrow(/TRUST_PROXY/);
    }
  });
});

describe('bootstrap password, secret and public URL validation (B-07)', () => {
  it('treats empty or whitespace DASHBOARD_PASSWORD as unset and trims a custom value', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    setEnv('DASHBOARD_PASSWORD', '   ');
    expect(loadConfig().defaultDashboardPassword).toBe('123456');
    setEnv('DASHBOARD_PASSWORD', '  custom-secret  ');
    expect(loadConfig().defaultDashboardPassword).toBe('custom-secret');
  });

  it('trims ROUTER_SECRET and treats whitespace-only as unset', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    setEnv('ROUTER_SECRET', '   ');
    expect(loadConfig().secret).toBe('');
    setEnv('ROUTER_SECRET', '  env-secret  ');
    expect(loadConfig().secret).toBe('env-secret');
  });

  it('validates PUBLIC_URL and normalizes empty to null', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    setEnv('PUBLIC_URL', '   ');
    expect(loadConfig().publicUrl).toBeNull();
    setEnv('PUBLIC_URL', 'https://router.example.com');
    expect(loadConfig().publicUrl).toBe('https://router.example.com');
    setEnv('PUBLIC_URL', 'ftp://router.example.com');
    expect(() => loadConfig()).toThrow(/PUBLIC_URL/);
  });
});

describe('strict integer env parsing (P12(3))', () => {
  it('rejects partial numeric strings instead of silently truncating them', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    setEnv('BODY_LIMIT', '128MB');
    expect(() => loadConfig()).toThrow(/BODY_LIMIT must be a plain integer/);

    setEnv('BODY_LIMIT', '134217728');
    setEnv('SESSION_TTL_MS', '7d');
    expect(() => loadConfig()).toThrow(/SESSION_TTL_MS must be a plain integer/);

    setEnv('SESSION_TTL_MS', '604800000');
    setEnv('PORT', '20125abc');
    expect(() => loadConfig()).toThrow(/PORT must be a plain integer/);
  });

  it('accepts plain integers (trimmed) and keeps the code fallbacks', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    setEnv('BODY_LIMIT', ' 2048 ');
    setEnv('SESSION_TTL_MS', '60000');
    setEnv('PORT', '0');
    const config = loadConfig();
    expect(config.bodyLimit).toBe(2048);
    expect(config.sessionTtlMs).toBe(60_000);
    expect(config.port).toBe(0);

    // Unset and empty values are the documented fallbacks, not a parse error.
    setEnv('BODY_LIMIT', undefined);
    setEnv('SESSION_TTL_MS', '');
    setEnv('PORT', '');
    const defaults = loadConfig();
    expect(defaults.bodyLimit).toBe(128 * 1024 * 1024);
    expect(defaults.sessionTtlMs).toBe(7 * 24 * 60 * 60 * 1000);
    expect(defaults.port).toBe(20125);
  });

  it('rejects a value outside the safe integer range', () => {
    const dir = tempDir();
    setEnv('DATA_DIR', dir);
    setEnv('BODY_LIMIT', '99999999999999999999');
    expect(() => loadConfig()).toThrow(/outside the safe integer range/);
  });
});
