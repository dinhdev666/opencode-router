import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * B-29: one runtime version source shared by `/health`, admin bootstrap/settings and
 * snapshots. Reads package.json from the working directory or relative to source/build.
 */
function readPackageVersion(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(process.cwd(), 'package.json'),
    resolve(here, '../package.json'),
    resolve(here, '../../package.json'),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: unknown; version?: unknown };
      if (parsed.name === 'opencode-router' && typeof parsed.version === 'string' && parsed.version.length > 0) {
        return parsed.version;
      }
    } catch {
      /* try next path */
    }
  }
  return '0.0.0';
}

export const APP_VERSION = readPackageVersion();
