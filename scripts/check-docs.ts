/**
 * Repo-wide documentation drift checker (`pnpm check:docs`).
 *
 * Derives the machine-checkable contract from the source of truth:
 * - environment variables read anywhere under `src/**` (direct `process.env.X` reads
 *   plus the `envBool('X')`/`envInt('X')` helper form);
 * - Fastify routes registered under `src/**` (`/v1/*` plus the `/admin/api` scope),
 *   including the HTTP method a doc span declares (`GET` documented where the code
 *   registers `POST` is drift, not a match);
 * - `DEFAULT_SETTINGS` keys *and values* from `src/db/repos.ts`.
 *
 * ...and diffs them against `docs/SPEC.md` + `docs/API.md`. Both directions are
 * checked: something the code exposes but the docs never mention, and an endpoint the
 * docs promise that no route implements. `.env.example` is compared with the config env
 * vars, and the defaults documented in `docs/SPEC.md` (env table and setting list) are
 * compared with the code defaults (see `check-env-example.ts`).
 *
 * The checker is intentionally strict: it exits 1 on any drift so CI fails while the
 * docs are out of date. Fixes belong in the docs, never in this file.
 *
 * Usage:
 *   pnpm check:docs
 *   tsx scripts/check-docs.ts --self-test
 *   tsx scripts/check-docs.ts --self-test-invert <fixture name>   # must fail
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkEnvExampleParity, loadEnvExample } from './check-env-example.js';

const ROOT = resolve(process.cwd());
export const DOC_FILES = ['docs/SPEC.md', 'docs/API.md'];
const CONFIG_FILE = 'src/config.ts';
const REPO_FILE = 'src/db/repos.ts';
const SOURCE_DIR = 'src';
const ENV_EXAMPLE_FILE = '.env.example';
/** Admin routes are registered relatively inside a `/admin/api`-prefixed scope. */
const ADMIN_PREFIX = '/admin/api';
/** Doc paths that name a whole area rather than an endpoint. */
const AREA_PATHS = new Set(['/v1', '/v1/', '/admin/api', '/admin/api/']);
/** Fastify HTTP methods accepted in a route registration. */
const ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ALL', 'HEAD', 'OPTIONS']);
/**
 * `.env.example` entries that are runtime variables, not `loadConfig()` inputs.
 * Defined here (not in `check-env-example.ts`) so `pnpm check:docs` and
 * `pnpm check:env-example` cannot disagree about the allow-list.
 */
export const RUNTIME_ONLY_ENV_KEYS = new Set(['NODE_ENV']);
/**
 * `docs/SPEC.md` must document at least this many env defaults or the table parser broke.
 * Exported so both documented entry points (`check:docs`, `check:env-example`) share it.
 */
export const MIN_DOCUMENTED_DEFAULTS = 4;
/** Name of the `src/config.ts` constant holding the `TRUST_PROXY` code default. */
const TRUST_PROXY_DEFAULT_CONSTANT = 'TRUST_PROXY_DEFAULT';
/**
 * `docs/SPEC.md` must document at least this many setting defaults or the "Settings keys
 * with defaults" list was renamed/reflowed and the comparison went blind. The real tree
 * documents twelve comparable defaults (plus `dashboard_password_hash` by name only), and
 * the self-test fixture tree mirrors that shape, so both trees satisfy the floor.
 */
export const MIN_DOCUMENTED_SETTINGS = 12;
/**
 * Receivers that register a Fastify route. A `.get('/x')` on anything else (`cache`,
 * `map`, …) is a method call, not an endpoint — treating it as one would invent routes.
 */
const REGISTRATION_RECEIVERS = 'app|scope|server|fastify|instance|router|api|this';
/** One `receivers.<method>(` call, used to decide whether a file may declare routes. */
const REGISTRATION_CALL = new RegExp(
  `(?:${REGISTRATION_RECEIVERS})\\.(?:get|post|put|patch|delete|all|head|options|route)\\s*\\(`,
);
/** `receivers.<method>('path'` — the call shape that names a route path directly. */
const REGISTRATION_PATH = new RegExp(
  `(?:${REGISTRATION_RECEIVERS})\\.(get|post|put|patch|delete|all|head|options)\\(\\s*(['"\`])((?:\\\\.|(?!\\2).)*)\\2`,
  'g',
);
/** `receivers.route({ … })` — the options-object form whose object holds `url`/`method`. */
const REGISTRATION_OPTIONS_ROUTE = new RegExp(
  `(?:${REGISTRATION_RECEIVERS})\\.route\\(\\s*\\{([\\s\\S]*?)\\}\\s*\\)`,
  'g',
);

export interface RouteEntry {
  method: string;
  path: string;
  file: string;
}

export interface Finding {
  group: string;
  message: string;
}

export interface CheckResult {
  findings: Finding[];
  checked: Record<string, number>;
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

/**
 * Reads every env var name used under `src/**`: direct `process.env.X` reads anywhere
 * (not only `src/config.ts`) plus the `envBool('X')`/`envInt('X')` helper form.
 * Returns a sorted `name -> file:line` usage map so findings can point at the source.
 */
export function collectEnvVarUsage(root = ROOT): Map<string, string> {
  const usage = new Map<string, string>();
  for (const file of listSourceFiles(join(root, SOURCE_DIR))) {
    const rel = relative(root, file).split(sep).join('/');
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      for (const match of line.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)/g)) {
        if (!usage.has(match[1]!)) usage.set(match[1]!, `${rel}:${index + 1}`);
      }
      for (const match of line.matchAll(/env(?:Bool|Int)\(\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g)) {
        if (!usage.has(match[1]!)) usage.set(match[1]!, `${rel}:${index + 1}`);
      }
    });
  }
  return new Map([...usage.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

/** Env var names read anywhere under `src/**`, sorted. */
export function collectEnvVars(root = ROOT): string[] {
  return [...collectEnvVarUsage(root).keys()];
}

/** The source block of the `DEFAULT_SETTINGS` record in `src/db/repos.ts`. */
function readDefaultSettingsBlock(root: string): string {
  const text = readFileSync(join(root, REPO_FILE), 'utf8');
  const start = text.indexOf('export const DEFAULT_SETTINGS');
  if (start < 0) throw new Error(`DEFAULT_SETTINGS not found in ${REPO_FILE}`);
  const end = text.indexOf('\n};', start);
  if (end < 0) throw new Error(`DEFAULT_SETTINGS block is not terminated in ${REPO_FILE}`);
  return text.slice(start, end);
}

/** Keys of the `DEFAULT_SETTINGS` record in `src/db/repos.ts`. */
export function collectSettingKeys(root = ROOT): string[] {
  const keys = new Set<string>();
  for (const match of readDefaultSettingsBlock(root).matchAll(/^\s{2}([a-z][a-z0-9_]*):/gm)) keys.add(match[1]!);
  return [...keys].sort();
}

/**
 * The literal `name → value` pairs of `DEFAULT_SETTINGS`. Only quoted literals are
 * returned: an unquoted/computed value has no comparable documented form, so the
 * value check simply skips that key (the name check still applies).
 */
export function collectSettingDefaults(root = ROOT): Map<string, string> {
  const defaults = new Map<string, string>();
  for (const line of readDefaultSettingsBlock(root).split('\n')) {
    const match = /^\s{2}([a-z][a-z0-9_]*):\s*(['"`])((?:\\.|(?!\2).)*)\2,?\s*$/.exec(line);
    if (match) defaults.set(match[1]!, match[3]!);
  }
  return new Map([...defaults.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

/**
 * The literal defaults declared in `src/config.ts`, keyed by env var name. Handles both
 * direct reads (`process.env.LOG_LEVEL ?? 'info'`) and the `envBool`/`envInt` helpers,
 * which are called with a variable name for the env var and a literal for the default:
 * `port: envInt(envName, 20125)`.
 *
 * Vars whose default is a presence check rather than a literal (`WEB_DIST_DIR`,
 * `PUBLIC_URL`) are absent on purpose: they have no comparable default.
 */
export function collectConfigDefaults(root = ROOT): Map<string, string | boolean | number> {
  const text = readFileSync(join(root, CONFIG_FILE), 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');

  /** Env var names passed to `envBool`/`envInt`, so their literal default can be mapped. */
  const helperNames = new Set<string>();
  for (const match of text.matchAll(/env(?:Bool|Int)\(([A-Za-z_$][A-Za-z0-9_$]*)\s*,/g)) helperNames.add(match[1]!);

  const defaults = new Map<string, string | boolean | number>();
  const literal = (token: string): string | number | boolean | undefined => {
    // The `?? <token>` capture runs to the next `,`/`;`/newline, so a default wrapped in a
    // call keeps the closing delimiters (`resolve(process.env.DATA_DIR ?? './data')` →
    // `'./data')`). Unwrap trailing `)`/`]` until a token is left: without this the
    // wrapped default failed to parse and `DATA_DIR` had *no* comparable default, so its
    // documented value was silently unchecked. A trailing `)` can only belong to an
    // enclosing call/array here — the quoted-literal branch below is what matches the
    // value — so unwrapping never truncates a real literal.
    let text = token.trim();
    while (/[)\]]$/.test(text)) text = text.slice(0, -1).trimEnd();
    const string = /^(['"`])((?:\\.|(?!\1).)*)\1$/.exec(text);
    if (string) return string[2]!;
    if (/^-?[0-9][0-9_]*$/.test(text)) return Number(text.replaceAll('_', ''));
    if (text === 'true' || text === 'false') return text === 'true';
    // `128 * 1024 * 1024` is a literal expression, not a variable: evaluate the
    // arithmetic-only subset rather than dropping a real default.
    if (/^[-0-9_*+/()\s]+$/.test(text) && /[0-9]/.test(text) && !/[A-Za-z_$]/.test(text)) {
      try {
        const value = Number(Function(`"use strict"; return (${text.replaceAll('_', '')});`)());
        if (Number.isFinite(value)) return value;
      } catch {
        /* not a literal expression after all */
      }
    }
    return undefined;
  };

  // `process.env.NAME ?? <literal>`
  for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)\s*\?\?\s*([^,\n;]+)/g)) {
    const value = literal(match[2]!.trim());
    if (value !== undefined) defaults.set(match[1]!, value);
  }
  // `const X = (process.env.NAME ?? '').trim()` is a normalisation, not a default.
  for (const match of text.matchAll(/env(?:Bool|Int)\(\s*(['"`])([A-Z][A-Z0-9_]*)\1\s*,\s*([^),\n]+)\)/g)) {
    const value = literal(match[3]!.trim());
    if (value !== undefined) defaults.set(match[2]!, value);
  }
  // `envInt(envName, 20125)` where `envName = process.env.PORT` owns the literal default.
  for (const match of text.matchAll(/env(?:Bool|Int)\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*([^),\n]+)\)/g)) {
    if (!helperNames.has(match[1]!)) continue;
    const value = literal(match[2]!.trim());
    if (value === undefined) continue;
    const declared = new RegExp(`(?:const|let|var)\\s+${match[1]!}\\s*=\\s*process\\.env\\.([A-Z][A-Z0-9_]*)`).exec(text);
    if (declared) defaults.set(declared[1]!, value);
  }

  // `envTrustProxy()` derives `TRUST_PROXY` from an allow/deny list, so its default cannot
  // be read off a `??` expression. Read the exported `TRUST_PROXY_DEFAULT` constant
  // instead: the old `/return false;/` heuristic kept reporting `false` after a real
  // change of the default, so documented drift could pass unnoticed.
  if (!defaults.has('TRUST_PROXY')) {
    const declared = new RegExp(
      `(?:export\\s+)?const\\s+${TRUST_PROXY_DEFAULT_CONSTANT}(?:\\s*:[^=;\\n]+)?\\s*=\\s*([^;\\n]+)`,
    ).exec(text);
    const value = declared ? literal(declared[1]!.trim()) : undefined;
    if (value !== undefined) defaults.set('TRUST_PROXY', value);
    else if (/process\.env\.TRUST_PROXY/.test(text)) {
      // A scanner that cannot read a documented default is broken, not a clean tree.
      throw new Error(
        `TRUST_PROXY is read by ${CONFIG_FILE} but the ${TRUST_PROXY_DEFAULT_CONSTANT} default could not be parsed`,
      );
    }
  }

  return new Map([...defaults.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

/**
 * Every registered route. Only calls on a registration receiver (`app`, `scope`, …) are
 * collected: `cache.get('/v1/ghost')` is an ordinary method call and must not "implement"
 * a documented endpoint that nothing serves. The passthrough route table (`url: '…'`
 * objects in `src/gateway/proxy.ts`) is scanned as a fallback, but only inside files that
 * also contain a real registration, so an unrelated `url:` literal cannot invent a route.
 *
 * Paths are collected exactly as written: the `/admin/api` prefix comes from the
 * encapsulated scope in `src/admin/index.ts`, so it is applied at match time by
 * `routeCandidates()` rather than concatenated here.
 */
export function collectRoutes(root = ROOT): RouteEntry[] {
  const entries = new Map<string, RouteEntry>();
  const add = (method: string, path: string, file: string): void => {
    if (!path.startsWith('/')) return;
    if (!ROUTE_METHODS.has(method)) return;
    const key = `${method} ${path}`;
    if (!entries.has(key)) entries.set(key, { method, path, file });
  };

  for (const file of listSourceFiles(join(root, SOURCE_DIR))) {
    const rel = relative(root, file).split(sep).join('/');
    const text = readFileSync(file, 'utf8');
    // Quote style is not part of the contract: single, double and backtick registrations
    // are all legal Fastify code.
    for (const match of text.matchAll(REGISTRATION_PATH)) {
      add(match[1]!.toUpperCase(), match[3]!, rel);
    }
    // `app.route({ method: 'PATCH', url: '/thing' })`: the path is not the first
    // argument, so the method must be read from the options object instead of being
    // guessed. The shorthand `scope.route('/path', opts)` form is already covered above.
    const optionsRoutes = [...text.matchAll(REGISTRATION_OPTIONS_ROUTE)];
    for (const match of optionsRoutes) {
      const options = match[1] ?? '';
      const url = /url:\s*(['"`])((?:\\.|(?!\1).)*)\1/.exec(options);
      if (!url) continue;
      const methodValue = /method:\s*(\[[^\]]*\]|['"`][^'"`]*['"`])/.exec(options)?.[1] ?? '';
      const declared = [...methodValue.matchAll(/(['"`])([a-z]+)\1/gi)].map((entry) => entry[2]!.toUpperCase());
      for (const method of declared.length > 0 ? declared : ['POST']) add(method, url[2]!, rel);
    }
    // The passthrough route table registers with `{ url: '…', surface }` objects; those
    // are plain object literals, so they map to POST (the gateway's only method).
    if (!REGISTRATION_CALL.test(text)) continue;
    for (const match of text.matchAll(/url:\s*(['"`])((?:\\.|(?!\1).)*)\1/g)) {
      const at = match.index ?? 0;
      if (optionsRoutes.some((route) => at >= (route.index ?? 0) && at < (route.index ?? 0) + route[0].length)) continue;
      add('POST', match[2]!, rel);
    }
  }

  if (entries.size === 0) {
    // A scanner that finds nothing at all is broken, not a clean tree: fail loudly
    // instead of reporting zero drift for an empty route set.
    throw new Error('no route registrations found under src/**; the route scanner is broken');
  }

  return [...entries.values()].sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * The documented (absolute) forms of a registered route. Admin routes are registered
 * without the prefix, which `src/admin/index.ts` supplies via `{ prefix: '/admin/api' }`,
 * so both the bare and the prefixed path are acceptable in the docs.
 */
export function routeCandidates(route: RouteEntry): string[] {
  const normalized = normalizePath(route.path);
  const candidates = new Set([normalized]);
  if (route.file.startsWith('src/admin/')) candidates.add(normalizePath(`${ADMIN_PREFIX}${route.path}`));
  return [...candidates];
}

/** One endpoint the docs promise; `method` is `null` for a method-less path span. */
export interface DocumentedEndpoint {
  method: string | null;
  path: string;
}

/**
 * True when a documented method may name a registered route. A method-less span
 * documents the path for every method, and `ALL`/wildcard entries (`ALL /v1/*`) stand
 * for any method, so both keep matching freely.
 */
export function methodMatches(documentMethod: string | null, routeMethod: string): boolean {
  if (documentMethod === null || documentMethod === 'ALL' || routeMethod === 'ALL') return true;
  return documentMethod === routeMethod;
}

/**
 * True when the docs name this registered route with a matching method. `pathMatches` is
 * tried against every candidate form (documented param route vs registered family).
 */
export function routeIsDocumented(route: RouteEntry, documented: DocumentedEndpoint[]): boolean {
  const candidates = routeCandidates(route);
  return documented.some(
    (endpoint) =>
      methodMatches(endpoint.method, route.method) &&
      candidates.some((candidate) => pathMatches(candidate, new Set([normalizePath(endpoint.path)]))),
  );
}

/** True when a documented endpoint names a route that actually exists with that method. */
export function documentedEndpointIsImplemented(endpoint: DocumentedEndpoint, routes: RouteEntry[]): boolean {
  const normalized = normalizePath(endpoint.path);
  return routes.some(
    (route) =>
      methodMatches(endpoint.method, route.method) &&
      routeCandidates(route).some((candidate) => pathMatches(normalized, new Set([candidate]))),
  );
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
 * Extracts endpoint-looking spans from markdown code spans. A method-prefixed span
 * (`GET /admin/api/stats`) keeps both its method and its path, so a doc promising `GET`
 * while the code registers `POST` is drift instead of a silent match; wildcard/placeholder
 * spans without a method are skipped.
 */
export function collectDocumentedEndpoints(docs: string[]): DocumentedEndpoint[] {
  const endpoints = new Map<string, DocumentedEndpoint>();
  for (const doc of docs) {
    for (const match of doc.matchAll(/`([^`\n]+)`/g)) {
      let token = match[1]!.trim();
      // Spans such as `POST /admin/api/models/bulk {action:'enable'}` keep only the path.
      const methodPrefixed = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)\s+(\S+)/.exec(token);
      const declaredEndpoint = methodPrefixed !== null;
      const method = methodPrefixed ? methodPrefixed[1]! : null;
      if (methodPrefixed) token = methodPrefixed[2]!;
      // A wildcard/elided path is a family, not an endpoint — unless the docs declare it
      // with an HTTP method (`ALL /v1/*`), which names a real registered route.
      if ((token.includes('*') || token.includes('…') || token.includes('...')) && !declaredEndpoint) continue;
      if (!token.startsWith('/') || /\s/.test(token)) continue;
      if (AREA_PATHS.has(token)) continue;
      const key = `${method ?? ''} ${token}`;
      if (!endpoints.has(key)) endpoints.set(key, { method, path: token });
    }
  }
  return [...endpoints.values()].sort((left, right) => left.path.localeCompare(right.path) || (left.method ?? '').localeCompare(right.method ?? ''));
}

/** The distinct documented paths, method-agnostic (used for reporting and counting). */
export function collectDocumentedPaths(docs: string[]): string[] {
  return [...new Set(collectDocumentedEndpoints(docs).map((endpoint) => endpoint.path))].sort();
}

/** True when `path` or its documented-param/base variant is present in `candidates`. */
export function pathMatches(path: string, candidates: Set<string>): boolean {
  if (candidates.has(path)) return true;
  const base = path.replace(/\/:p$/, '');
  if (base !== path && candidates.has(base)) return true;
  if (candidates.has(`${path}/:p`)) return true;
  return false;
}

/**
 * Reads the "documented default" column of the `docs/SPEC.md` env table. Only plain
 * literals are returned: `unset` and placeholder paths such as `<DATA_DIR>/.secret`
 * describe a runtime behaviour, not a comparable default. A real literal path default
 * (`./data`) *is* comparable, which is why only angle-bracket placeholders are skipped:
 * dropping every value containing `/` would let a deleted `DATA_DIR` row pass unnoticed.
 */
export function collectDocumentedDefaults(docText: string): Map<string, string> {
  const defaults = new Map<string, string>();
  for (const line of docText.split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').map((cell) => cell.trim());
    if (cells.length < 4) continue;
    const name = /^`([A-Z][A-Z0-9_]*)`$/.exec(cells[1] ?? '');
    if (!name) continue;
    const value = /^`([^`]+)`$/.exec(cells[2] ?? '');
    if (!value) continue;
    const literal = value[1]!.trim();
    if (literal.length === 0 || /[<>]/.test(literal)) continue;
    defaults.set(name[1]!, literal);
  }
  return new Map([...defaults.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

/**
 * The documented setting defaults (`Settings keys with defaults: \`max_retries\` (\`3\`), …`).
 * A key listed without a value (the machine-generated password hash) has no comparable
 * default and is covered by the name check instead, so it is simply absent here.
 */
export function collectDocumentedSettings(docText: string): Map<string, string> {
  const settings = new Map<string, string>();
  const list = /Settings keys with defaults:([\s\S]*?)\n\s*\n/.exec(docText);
  if (!list) return settings;
  for (const match of list[1]!.matchAll(/`([a-z][a-z0-9_]*)`\s*\(\s*`([^`]+)`\s*\)/g)) {
    settings.set(match[1]!, match[2]!);
  }
  return new Map([...settings.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

/* ------------------------------------------------------------------------ report */

function mentions(haystack: string, needle: string): boolean {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`).test(haystack);
}

export function runCheck(root = ROOT): CheckResult {
  const docs = DOC_FILES.map((file) => readFileSync(join(root, file), 'utf8'));
  const docText = docs.join('\n');
  const findings: Finding[] = [];

  const envUsage = collectEnvVarUsage(root);
  for (const [name, location] of envUsage) {
    if (!mentions(docText, name)) {
      findings.push({ group: 'env vars', message: `${name} is read by ${location} but not documented` });
    }
  }

  const settingKeys = collectSettingKeys(root);
  for (const key of settingKeys) {
    if (!mentions(docText, key)) findings.push({ group: 'settings', message: `${key} is a DEFAULT_SETTINGS key but not documented` });
  }
  // The documented defaults are compared by value too: a documented `3` next to code
  // `5` used to pass because only the key name was checked.
  const settingDefaults = collectSettingDefaults(root);
  const documentedSettings = collectDocumentedSettings(docText);
  if (documentedSettings.size < MIN_DOCUMENTED_SETTINGS) {
    findings.push({
      group: 'settings',
      message: `only ${documentedSettings.size} setting default(s) could be parsed from docs/SPEC.md (expected at least ${MIN_DOCUMENTED_SETTINGS}); the "Settings keys with defaults" list may have been renamed or reflowed`,
    });
  }
  for (const [name, documentedValue] of documentedSettings) {
    if (!settingKeys.includes(name)) {
      findings.push({ group: 'settings', message: `docs/SPEC.md documents a default for "${name}" but it is not a DEFAULT_SETTINGS key` });
      continue;
    }
    const codeValue = settingDefaults.get(name);
    if (codeValue !== undefined && codeValue !== documentedValue) {
      findings.push({
        group: 'settings',
        message: `${name} is documented with default "${documentedValue}" but the code default is "${codeValue}"`,
      });
    }
  }
  // Mirror of the env checker's per-var rule: the comparison above only covers pairs that
  // still exist, so a deleted `(value)` pair used to pass as long as the key name was still
  // mentioned somewhere. Every setting with a comparable literal default needs its own pair.
  // An empty literal (`dashboard_password_hash: ''`) has no comparable default and is
  // covered by the name check instead.
  for (const [name, codeValue] of settingDefaults) {
    if (codeValue.length === 0) continue;
    if (!documentedSettings.has(name)) {
      findings.push({
        group: 'settings',
        message: `${name} has code default "${codeValue}" but docs/SPEC.md documents no default for it`,
      });
    }
  }

  const routes = collectRoutes(root);
  const documented = collectDocumentedEndpoints(docs);

  for (const route of routes) {
    if (!routeIsDocumented(route, documented)) {
      findings.push({
        group: 'routes',
        message: `${route.method} ${route.path} (${route.file}) is registered but not documented`,
      });
    }
  }
  for (const endpoint of documented) {
    const normalized = normalizePath(endpoint.path);
    if (!normalized.startsWith('/v1/') && !normalized.startsWith(`${ADMIN_PREFIX}/`)) continue;
    if (!documentedEndpointIsImplemented(endpoint, routes)) {
      findings.push({ group: 'routes', message: `${endpoint.path} is documented but no route implements it` });
    }
  }

  const envExample = loadEnvExample(root);
  // Hoisted (T24): the parity comparison asks for a config default per documented row,
  // so re-parsing `src/config.ts` per lookup re-read the file up to a dozen times.
  const configDefaults = collectConfigDefaults(root);
  const documentedDefaults = collectDocumentedDefaults(docText);
  const parity = checkEnvExampleParity(envExample, envUsage.keys(), {
    configDefault: (name) => configDefaults.get(name),
    documentedDefaults,
    requireDocumentedDefaults: MIN_DOCUMENTED_DEFAULTS,
    allowExtraKeys: RUNTIME_ONLY_ENV_KEYS,
  });
  findings.push(...parity.findings);

  return {
    findings,
    checked: {
      envVars: envUsage.size,
      settingsKeys: settingKeys.length,
      documentedSettings: documentedSettings.size,
      routes: routes.length,
      documentedPaths: documented.length,
      envExampleKeys: envExample.keys.size,
      documentedDefaults: parity.compared,
    },
  };
}

/* ---------------------------------------------------------------------- self-test */

export interface DocCheckFixture {
  name: string;
  /** `true` when a correct checker must report no drift for this tree. */
  expectClean: boolean;
  /** Extra setup run after the fixture tree is written; use it to inject one defect. */
  mutate?: (root: string) => void;
}

/** A minimal but complete tree: every env var, route and setting key is documented. */
const FIXTURE_FILES: Record<string, string> = {
  'src/config.ts': `const envBool = (name: string, fallback: boolean): boolean => fallback;
const envInt = (name: string, fallback: number): number => fallback;
const resolvePath = (value: string): string => value;
const fixtureFlag = process.env.FIXTURE_FLAG;
const fixturePort = process.env.FIXTURE_PORT;
const fixtureRetries = process.env.FIXTURE_RETRIES;
const trustProxy = (process.env.TRUST_PROXY ?? '').trim();
export const TRUST_PROXY_DEFAULT = false;
export const config = {
  flag: envBool(fixtureFlag, false),
  port: envInt(fixturePort, 1234),
  retries: envInt(fixtureRetries, 3),
  logLevel: process.env.FIXTURE_LOG_LEVEL ?? 'info',
  secret: process.env.FIXTURE_SECRET ?? '',
  // Mirrors the real DATA_DIR read: the default is wrapped in a call, so the captured
  // token is './wrapped' plus the closing paren rather than a bare quoted literal.
  wrapped: resolvePath(process.env.FIXTURE_WRAPPED ?? './wrapped'),
  trustProxy: trustProxy.length > 0 ? true : TRUST_PROXY_DEFAULT,
};
`,
  'src/server.ts': `export const production = process.env.NODE_ENV === 'production';
`,
  'src/admin/routes.ts': `export function register(scope: { get: (path: string) => void }): void {
  scope.get("/fixture/get");
}
`,
  'src/db/repos.ts': `export const DEFAULT_SETTINGS: Record<string, string> = {
  fixture_hash: '',
  fixture_setting: '1',
  fixture_setting_02: '2',
  fixture_setting_03: '3',
  fixture_setting_04: '4',
  fixture_setting_05: '5',
  fixture_setting_06: '6',
  fixture_setting_07: '7',
  fixture_setting_08: '8',
  fixture_setting_09: '9',
  fixture_setting_10: '10',
  fixture_setting_11: '11',
  fixture_setting_12: '12',
};
`,
  '.env.example': `FIXTURE_FLAG=false
FIXTURE_PORT=1234
FIXTURE_RETRIES=3
FIXTURE_LOG_LEVEL=info
FIXTURE_SECRET=
FIXTURE_WRAPPED=./wrapped
TRUST_PROXY=false
NODE_ENV=production
`,
  'docs/SPEC.md': `# Fixture contract

Environment variables (\`src/config.ts\`):

| Env | Default | Meaning |
| --- | --- | --- |
| \`FIXTURE_FLAG\` | \`false\` | Fixture boolean |
| \`FIXTURE_PORT\` | \`1234\` | Fixture port |
| \`FIXTURE_RETRIES\` | \`3\` | Fixture retry budget |
| \`FIXTURE_LOG_LEVEL\` | \`info\` | Fixture log level |
| \`FIXTURE_SECRET\` | \`\` | Fixture secret |
| \`FIXTURE_WRAPPED\` | \`./wrapped\` | Fixture default wrapped in a call |
| \`TRUST_PROXY\` | \`false\` | Fixture trust-proxy default (read from \`TRUST_PROXY_DEFAULT\`) |
| \`NODE_ENV\` | \`production\` | Runtime mode read by \`src/server.ts\` |

Settings keys with defaults: \`fixture_hash\`, \`fixture_setting\` (\`1\`), \`fixture_setting_02\` (\`2\`),
\`fixture_setting_03\` (\`3\`), \`fixture_setting_04\` (\`4\`), \`fixture_setting_05\` (\`5\`),
\`fixture_setting_06\` (\`6\`), \`fixture_setting_07\` (\`7\`), \`fixture_setting_08\` (\`8\`),
\`fixture_setting_09\` (\`9\`), \`fixture_setting_10\` (\`10\`), \`fixture_setting_11\` (\`11\`),
\`fixture_setting_12\` (\`12\`).

Routes: \`GET /fixture/get\`.
`,
  'docs/API.md': '# Fixture API\n',
};

/** Writes the fixture tree under `root`, creating parent directories as needed. */
export function writeFixtureTree(root: string, files: Record<string, string> = FIXTURE_FILES): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, 'utf8');
  }
}

/** The defect-injection cases `--self-test` and the unit tests both run. */
export function createDocCheckFixtures(): DocCheckFixture[] {
  const replace = (root: string, rel: string, from: string, to: string): void => {
    const file = join(root, rel);
    writeFileSync(file, readFileSync(file, 'utf8').replace(from, to), 'utf8');
  };
  return [
    { name: 'clean fixture tree', expectClean: true },
    {
      name: 'undocumented env var',
      expectClean: false,
      mutate: (root) => replace(root, 'src/config.ts', "process.env.FIXTURE_SECRET ?? ''", "process.env.UNDOCUMENTED_FLAG ?? ''"),
    },
    {
      name: 'undocumented double-quoted route',
      expectClean: false,
      mutate: (root) => replace(root, 'src/admin/routes.ts', 'scope.get("/fixture/get");', 'scope.get("/fixture/undocumented");'),
    },
    {
      name: 'undocumented explicit-method route',
      expectClean: false,
      mutate: (root) =>
        replace(
          root,
          'src/admin/routes.ts',
          'scope.get("/fixture/get");',
          'scope.route({ method: "DELETE", url: "/fixture/explicit" });',
        ),
    },
    {
      name: 'documented admin route without a registration',
      expectClean: false,
      mutate: (root) => replace(root, 'docs/API.md', '# Fixture API\n', '# Fixture API\n\n`GET /admin/api/fixture/ghost`\n'),
    },
    {
      name: 'documented gateway route without a registration',
      expectClean: false,
      mutate: (root) => replace(root, 'docs/API.md', '# Fixture API\n', '# Fixture API\n\n`POST /v1/fixture/ghost`\n'),
    },
    {
      name: 'undocumented setting key',
      expectClean: false,
      mutate: (root) => replace(root, 'src/db/repos.ts', "fixture_setting: '1',", "fixture_setting: '1',\n  undocumented_setting: '2',"),
    },
    {
      name: 'env var missing from .env.example',
      expectClean: false,
      mutate: (root) => replace(root, '.env.example', 'FIXTURE_FLAG=false\n', ''),
    },
    {
      name: 'stale .env.example key',
      expectClean: false,
      mutate: (root) => replace(root, '.env.example', 'FIXTURE_SECRET=\n', 'FIXTURE_SECRET=\nNOT_A_CONFIG_KEY=1\n'),
    },
    {
      name: 'documented default contradicts the code',
      expectClean: false,
      mutate: (root) => replace(root, 'docs/SPEC.md', '`FIXTURE_PORT` | `1234`', '`FIXTURE_PORT` | `4321`'),
    },
    {
      // The default is wrapped in a call (`resolve(process.env.DATA_DIR ?? './data')`), so
      // the captured token carries a trailing `)`: without unwrapping it, the literal did
      // not parse and the documented value was silently unchecked.
      name: 'wrapped default contradicts the code',
      expectClean: false,
      mutate: (root) => replace(root, 'docs/SPEC.md', '`FIXTURE_WRAPPED` | `./wrapped`', '`FIXTURE_WRAPPED` | `./other`'),
    },
    {
      name: 'documented default row removed from the env table',
      expectClean: false,
      mutate: (root) => replace(root, 'docs/SPEC.md', '| `FIXTURE_RETRIES` | `3` | Fixture retry budget |\n', ''),
    },
    {
      name: 'documented env table removed entirely',
      expectClean: false,
      mutate: (root) => {
        const file = join(root, 'docs/SPEC.md');
        const kept = readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => !line.startsWith('|'))
          .join('\n');
        writeFileSync(file, kept, 'utf8');
      },
    },
    {
      name: 'documented method contradicts the registration',
      expectClean: false,
      mutate: (root) => replace(root, 'src/admin/routes.ts', 'scope.get("/fixture/get");', 'scope.post("/fixture/get");'),
    },
    {
      name: 'method-less documented path still matches the registration',
      expectClean: true,
      mutate: (root) => replace(root, 'docs/SPEC.md', 'Routes: `GET /fixture/get`.', 'Routes: `/fixture/get`.'),
    },
    {
      name: 'non-registration receiver does not create a route',
      expectClean: true,
      mutate: (root) =>
        writeFileSync(
          join(root, 'src/cache.ts'),
          'const cache = new Map<string, string>();\nexport const ghost = cache.get("/v1/ghost");\n',
          'utf8',
        ),
    },
    {
      name: 'url literal without a registration does not create a route',
      expectClean: true,
      mutate: (root) => writeFileSync(join(root, 'src/client.ts'), 'export const call = { url: "/v1/not-a-route" };\n', 'utf8'),
    },
    {
      name: 'documented setting default contradicts the code',
      expectClean: false,
      mutate: (root) => replace(root, 'docs/SPEC.md', '`fixture_setting` (`1`)', '`fixture_setting` (`2`)'),
    },
    {
      name: 'settings defaults list removed',
      expectClean: false,
      mutate: (root) => {
        const file = join(root, 'docs/SPEC.md');
        // The list spans several wrapped lines, so it is removed as a block rather than by
        // matching one exact rendering: a re-wrapped fixture must still exercise this case.
        writeFileSync(
          file,
          readFileSync(file, 'utf8').replace(/Settings keys with defaults:[\s\S]*?\n\n/, '\n'),
          'utf8',
        );
      },
    },
    {
      // T15: the documented `TRUST_PROXY` default must come from the exported constant,
      // so flipping the code default while the docs keep `false` is real drift.
      name: 'TRUST_PROXY code default flipped',
      expectClean: false,
      mutate: (root) =>
        replace(root, 'src/config.ts', 'export const TRUST_PROXY_DEFAULT = false;', 'export const TRUST_PROXY_DEFAULT = true;'),
    },
  ];
}

/**
 * B1: every fixture name `--self-test` is expected to run. `runSelfTest` fails when one
 * of these is not registered, so a refactor that empties or truncates
 * `createDocCheckFixtures()` can no longer report "passed (0 fixture(s))" in CI.
 */
export const DOC_SELF_TEST_CASE_NAMES: readonly string[] = [
  'clean fixture tree',
  'undocumented env var',
  'undocumented double-quoted route',
  'undocumented explicit-method route',
  'documented admin route without a registration',
  'documented gateway route without a registration',
  'undocumented setting key',
  'env var missing from .env.example',
  'stale .env.example key',
  'documented default contradicts the code',
  'wrapped default contradicts the code',
  'documented default row removed from the env table',
  'documented env table removed entirely',
  'documented method contradicts the registration',
  'method-less documented path still matches the registration',
  'non-registration receiver does not create a route',
  'url literal without a registration does not create a route',
  'documented setting default contradicts the code',
  'settings defaults list removed',
  'TRUST_PROXY code default flipped',
];

/**
 * B1: hard floor for the fixture count. Deliberately a literal pinned by the docs, not
 * `DOC_SELF_TEST_CASE_NAMES.length`: a floor derived from the list it guards drops with it,
 * so deleting a fixture *and* its name used to leave the self-test passing vacuously.
 */
export const MIN_DOC_SELF_TEST_CASES = 20;

/** B1: why a fixture list is unable to fail the checker (empty, too small, missing names). */
export function docSelfTestRegistrationFailures(fixtures: readonly { name: string }[]): string[] {
  const failures: string[] = [];
  if (fixtures.length < MIN_DOC_SELF_TEST_CASES) {
    failures.push(
      fixtures.length === 0
        ? `no fixtures were registered; the self-test would pass vacuously (expected at least ${MIN_DOC_SELF_TEST_CASES})`
        : `only ${fixtures.length} fixture(s) registered; at least ${MIN_DOC_SELF_TEST_CASES} are required or the self-test passes vacuously`,
    );
  }
  const missing = DOC_SELF_TEST_CASE_NAMES.filter((name) => !fixtures.some((fixture) => fixture.name === name));
  if (missing.length > 0) failures.push(`expected case(s) did not run: ${missing.join(', ')}`);
  return failures;
}

/**
 * Runs every fixture against `runCheck` and reports the ones that behaved unexpectedly.
 * `mutateFixture` is the seam the unit tests use to prove a broken checker is caught:
 * it receives each fixture and may replace it with a deliberately wrong one.
 * `createFixtures` is the seam that proves an empty/truncated list is a hard failure (B1).
 */
export function runSelfTest(
  options: {
    mutateFixture?: (fixture: DocCheckFixture) => DocCheckFixture;
    /** Deliberately flips one case's expectation, proving the self-test can fail. */
    invertCase?: string;
    /** B1: replaces the fixture builder so an empty or truncated list can be asserted. */
    createFixtures?: () => DocCheckFixture[];
  } = {},
): { failures: string[]; cases: number } {
  const failures: string[] = [];
  const fixtures = (options.createFixtures ?? createDocCheckFixtures)();
  // B1: an empty or truncated fixture list used to exit 0 with "passed (0 fixture(s))",
  // which is exactly the silently disabled check CI is supposed to reject.
  failures.push(...docSelfTestRegistrationFailures(fixtures));
  // T5: an unknown case name used to invert nothing and still exit 0, so a typo in CI
  // (or in these docs) silently disabled the proof that the checker can fail.
  if (options.invertCase !== undefined && !fixtures.some((fixture) => fixture.name === options.invertCase)) {
    failures.push(
      `unknown --self-test-invert fixture "${options.invertCase}"; valid fixture(s): ${fixtures
        .map((fixture) => fixture.name)
        .join(', ')}`,
    );
    return { failures, cases: fixtures.length };
  }
  const executed = new Set<string>();
  for (const fixture of fixtures) {
    executed.add(fixture.name);
    const root = mkdtempSync(join(tmpdir(), 'okr-doc-check-'));
    try {
      writeFixtureTree(root);
      fixture.mutate?.(root);
      const applied = options.mutateFixture ? options.mutateFixture(fixture) : fixture;
      const { findings } = runCheck(root);
      const clean = findings.length === 0;
      const expectedClean = options.invertCase === applied.name ? !applied.expectClean : applied.expectClean;
      if (clean !== expectedClean) {
        const detail = findings.map((finding) => `${finding.group}: ${finding.message}`).join('; ');
        failures.push(
          `${applied.name}: expected ${expectedClean ? 'no drift' : 'drift'}, got ${clean ? 'no drift' : detail}${options.invertCase === applied.name ? ' [inverted expectation]' : ''}`,
        );
      }
    } catch (error) {
      failures.push(`${fixture.name}: threw ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  // B1: a registered fixture that never reaches the loop is a silent gap, not a pass.
  const skipped = fixtures.filter((fixture) => !executed.has(fixture.name)).map((fixture) => fixture.name);
  if (skipped.length > 0) failures.push(`registered case(s) did not run: ${skipped.join(', ')}`);
  return { failures, cases: fixtures.length };
}

function main(): void {
  if (process.argv.includes('--self-test') || process.argv.includes('--self-test-invert')) {
    const invertIndex = process.argv.indexOf('--self-test-invert');
    const invertCase = invertIndex >= 0 ? (process.argv[invertIndex + 1] ?? '') : undefined;
    const { failures, cases } = runSelfTest({ invertCase });
    for (const failure of failures) console.error(`FAIL  ${failure}`);
    if (failures.length === 0) {
      console.log(`check-docs self-test passed (${cases} fixture(s)).`);
      return;
    }
    console.error(`check-docs self-test failed: ${failures.length} of ${cases} fixture(s) behaved unexpectedly.`);
    process.exitCode = 1;
    return;
  }

  console.log(`Documentation drift check (${DOC_FILES.join(', ')})\n`);
  const { findings, checked } = runCheck(ROOT);
  console.log(
    `Checked ${checked.envVars} env var(s), ${checked.settingsKeys} setting key(s) (${checked.documentedSettings} documented default(s)), ${checked.routes} route(s) against ${checked.documentedPaths} documented endpoint(s).\n`,
  );
  console.log(
    `Env example: ${checked.envExampleKeys} key(s), ${checked.documentedDefaults} documented default(s) compared.\n`,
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
