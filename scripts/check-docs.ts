/**
 * Repo-wide documentation drift checker (`pnpm check:docs`).
 *
 * Derives the machine-checkable contract from the source of truth:
 * - environment variables read by `src/config.ts`;
 * - Fastify routes registered under `src/**` (`/v1/*` plus the `/admin/api` scope);
 * - `DEFAULT_SETTINGS` keys from `src/db/repos.ts`.
 *
 * ...and diffs them against `docs/SPEC.md` + `docs/API.md`. Both directions are
 * checked: something the code exposes but the docs never mention, and a path the docs
 * promise that no route implements.
 *
 * The checker is intentionally strict: it exits 1 on any drift so CI fails while the
 * docs are out of date. Fixes belong in the docs (T-10), never in this file.
 *
 * Usage: pnpm check:docs
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(process.cwd());
export const DOC_FILES = ['docs/SPEC.md', 'docs/API.md'];
const CONFIG_FILE = 'src/config.ts';
const REPO_FILE = 'src/db/repos.ts';
const SOURCE_DIR = 'src';
/** Admin routes are registered relatively inside a `/admin/api`-prefixed scope. */
const ADMIN_PREFIX = '/admin/api';
/** Doc paths that name a whole area rather than an endpoint. */
const AREA_PATHS = new Set(['/v1', '/v1/', '/admin/api', '/admin/api/']);

export interface RouteEntry {
  method: string;
  path: string;
  file: string;
}

/* ------------------------------------------------------------------ source scan */

function listSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSourceFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

/** Reads the env var names `src/config.ts` consumes (direct reads plus `envBool`/`envInt`). */
export function collectEnvVars(root = ROOT): string[] {
  const text = readFileSync(join(root, CONFIG_FILE), 'utf8');
  const names = new Set<string>();
  for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) names.add(match[1]!);
  for (const match of text.matchAll(/env(?:Bool|Int)\('([A-Z][A-Z0-9_]*)'/g)) names.add(match[1]!);
  return [...names].sort();
}

/** Reads the keys of the `DEFAULT_SETTINGS` record in `src/db/repos.ts`. */
export function collectSettingKeys(root = ROOT): string[] {
  const text = readFileSync(join(root, REPO_FILE), 'utf8');
  const start = text.indexOf('export const DEFAULT_SETTINGS');
  if (start < 0) throw new Error(`DEFAULT_SETTINGS not found in ${REPO_FILE}`);
  const end = text.indexOf('\n};', start);
  if (end < 0) throw new Error(`DEFAULT_SETTINGS block is not terminated in ${REPO_FILE}`);
  const block = text.slice(start, end);
  const keys = new Set<string>();
  for (const match of block.matchAll(/^\s{2}([a-z][a-z0-9_]*):/gm)) keys.add(match[1]!);
  return [...keys].sort();
}

/** Every `app/scope.<method>('<path>')` registration plus the passthrough route table. */
export function collectRoutes(root = ROOT): RouteEntry[] {
  const entries = new Map<string, RouteEntry>();
  const add = (method: string, path: string, file: string): void => {
    if (!path.startsWith('/')) return;
    const key = `${method} ${path}`;
    if (!entries.has(key)) entries.set(key, { method, path, file });
  };

  for (const file of listSourceFiles(join(root, SOURCE_DIR))) {
    const rel = relative(root, file).split(sep).join('/');
    const prefix = rel.startsWith('src/admin/') ? ADMIN_PREFIX : '';
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\.(get|post|put|patch|delete|all|head|options)\(\s*'([^']+)'/g)) {
      add(match[1]!.toUpperCase(), prefix + match[2]!, rel);
    }
    for (const match of text.matchAll(/url:\s*'([^']+)'/g)) add('POST', match[1]!, rel);
  }

  return [...entries.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/* ---------------------------------------------------------------- doc extraction */

/** Normalizes route params and wildcards so `/v1/models/:id` === `/v1/models/*`. */
export function normalizePath(raw: string): string {
  let path = raw.trim();
  path = path.replace(/\?.*$/, '');
  path = path.replace(/\{[^}]*\}/g, ':p');
  path = path.replace(/:[A-Za-z0-9_-]+/g, ':p');
  // `.../models*` and `.../models/*` both name the same param route.
  path = path.replace(/\/?\*+/g, '/:p');
  path = path.replace(/\/+$/, '');
  return path.length > 0 ? path : '/';
}

/**
 * Extracts endpoint-looking paths from markdown code spans. Method-prefixed spans
 * (`GET /admin/api/stats`) keep only the path; wildcard/placeholder spans are skipped.
 */
export function collectDocumentedPaths(docs: string[]): string[] {
  const paths = new Set<string>();
  for (const doc of docs) {
    for (const match of doc.matchAll(/`([^`\n]+)`/g)) {
      let token = match[1]!.trim();
      // Spans such as `POST /admin/api/models/bulk {action:'enable'}` keep only the path.
      const methodPrefixed = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)\s+(\S+)/.exec(token);
      const declaredEndpoint = methodPrefixed !== null;
      if (methodPrefixed) token = methodPrefixed[2]!;
      // A wildcard/elided path is a family, not an endpoint — unless the docs declare it
      // with an HTTP method (`ALL /v1/*`), which names a real registered route.
      if ((token.includes('*') || token.includes('…') || token.includes('...')) && !declaredEndpoint) continue;
      if (!token.startsWith('/') || /\s/.test(token)) continue;
      if (AREA_PATHS.has(token)) continue;
      paths.add(token);
    }
  }
  return [...paths].sort();
}

/** True when `path` or its documented-param/base variant is present in `candidates`. */
export function pathMatches(path: string, candidates: Set<string>): boolean {
  if (candidates.has(path)) return true;
  const base = path.replace(/\/:p$/, '');
  if (base !== path && candidates.has(base)) return true;
  if (candidates.has(`${path}/:p`)) return true;
  return false;
}

/* ------------------------------------------------------------------------ report */

interface Finding {
  group: string;
  message: string;
}

function mentions(haystack: string, needle: string): boolean {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(haystack);
}

export function runCheck(root = ROOT): { findings: Finding[]; checked: Record<string, number> } {
  const docs = DOC_FILES.map((file) => readFileSync(join(root, file), 'utf8'));
  const docText = docs.join('\n');
  const findings: Finding[] = [];

  const envVars = collectEnvVars(root);
  for (const name of envVars) {
    if (!mentions(docText, name)) findings.push({ group: 'env vars', message: `${name} is read by src/config.ts but not documented` });
  }

  const settingKeys = collectSettingKeys(root);
  for (const key of settingKeys) {
    if (!mentions(docText, key)) findings.push({ group: 'settings', message: `${key} is a DEFAULT_SETTINGS key but not documented` });
  }

  const routes = collectRoutes(root);
  const documented = collectDocumentedPaths(docs);
  const documentedSet = new Set(documented.map(normalizePath));
  const routeSet = new Set(routes.map((route) => normalizePath(route.path)));

  for (const route of routes) {
    if (!pathMatches(normalizePath(route.path), documentedSet)) {
      findings.push({
        group: 'routes',
        message: `${route.method} ${route.path} (${route.file}) is registered but not documented`,
      });
    }
  }
  for (const path of documented) {
    const normalized = normalizePath(path);
    if (!normalized.startsWith('/v1/') && !normalized.startsWith(`${ADMIN_PREFIX}/`)) continue;
    if (!pathMatches(normalized, routeSet)) {
      findings.push({ group: 'routes', message: `${path} is documented but no route implements it` });
    }
  }

  return {
    findings,
    checked: { envVars: envVars.length, settingsKeys: settingKeys.length, routes: routes.length, documentedPaths: documented.length },
  };
}

function main(): void {
  console.log(`Documentation drift check (${DOC_FILES.join(', ')})\n`);
  const { findings, checked } = runCheck(ROOT);
  console.log(
    `Checked ${checked.envVars} env var(s), ${checked.settingsKeys} setting key(s), ${checked.routes} route(s) against ${checked.documentedPaths} documented path(s).\n`,
  );

  if (findings.length === 0) {
    console.log('No drift found.');
    return;
  }

  const groups = [...new Set(findings.map((finding) => finding.group))];
  for (const group of groups) {
    const groupFindings = findings.filter((finding) => finding.group === group);
    console.log(`${group} (${groupFindings.length}):`);
    for (const finding of groupFindings) console.log(`  - ${finding.message}`);
    console.log('');
  }
  console.error(`${findings.length} documentation drift item(s) found.`);
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
