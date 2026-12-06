/**
 * Repo-wide documentation drift checker (`pnpm check:docs`).
 *
 * Derives the machine-checkable contract from the source of truth:
 * - environment variables read anywhere under `src/**` (direct `process.env.X` reads
 *   plus the `envBool('X')`/`envInt('X')` helper form);
 * - Fastify routes registered under `src/**` (`/v1/*` plus the `/admin/api` scope);
 * - `DEFAULT_SETTINGS` keys from `src/db/repos.ts`.
 *
 * ...and diffs them against `docs/SPEC.md` + `docs/API.md`. Both directions are
 * checked: something the code exposes but the docs never mention, and a path the docs
 * promise that no route implements. `.env.example` is compared with the config env
 * vars, and the defaults documented in `docs/SPEC.md` are compared with the code
 * defaults (see `check-env-example.ts`).
 *
 * The checker is intentionally strict: it exits 1 on any drift so CI fails while the
 * docs are out of date. Fixes belong in the docs, never in this file.
 *
 * Usage:
 *   pnpm check:docs
 *   tsx scripts/check-docs.ts --self-test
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
/** `.env.example` entries that are runtime variables, not `loadConfig()` inputs. */
const ENV_EXAMPLE_RUNTIME_KEYS = new Set(['NODE_ENV']);
/** `docs/SPEC.md` must document at least this many env defaults or the table parser broke. */
const MIN_DOCUMENTED_DEFAULTS = 4;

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

/** Keys of the `DEFAULT_SETTINGS` record in `src/db/repos.ts`. */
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
    const string = /^(['"`])((?:\\.|(?!\1).)*)\1$/.exec(token);
    if (string) return string[2]!;
    if (/^-?[0-9][0-9_]*$/.test(token)) return Number(token.replaceAll('_', ''));
    if (token === 'true' || token === 'false') return token === 'true';
    // `128 * 1024 * 1024` is a literal expression, not a variable: evaluate the
    // arithmetic-only subset rather than dropping a real default.
    if (/^[-0-9_*+/()\s]+$/.test(token) && /[0-9]/.test(token) && !/[A-Za-z_$]/.test(token)) {
      try {
        const value = Number(Function(`"use strict"; return (${token.replaceAll('_', '')});`)());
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

  // `envTrustProxy()` derives a boolean from a hand-written allow/deny list, so the
  // documented `false` default cannot be read off a `??` expression.
  if (!defaults.has('TRUST_PROXY') && /return false;/.test(text)) defaults.set('TRUST_PROXY', false);

  return new Map([...defaults.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

/**
 * Every `app/scope.<method>('path')` registration plus the passthrough route table.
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
    for (const match of text.matchAll(/\.(get|post|put|patch|delete|all|head|options)\(\s*(['"`])((?:\\.|(?!\2).)*)\2/g)) {
      add(match[1]!.toUpperCase(), match[3]!, rel);
    }
    // `app.route({ method: 'PATCH', url: '/thing' })`: the path is not the first
    // argument, so the method must be read from the options object instead of being
    // guessed. The shorthand `scope.route('/path', opts)` form is already covered above.
    const optionsRoutes = [...text.matchAll(/\.route\(\s*\{([\s\S]*?)\}\s*\)/g)];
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
    for (const match of text.matchAll(/url:\s*(['"`])((?:\\.|(?!\1).)*)\1/g)) {
      const at = match.index ?? 0;
      if (optionsRoutes.some((route) => at >= (route.index ?? 0) && at < (route.index ?? 0) + route[0].length)) continue;
      add('POST', match[2]!, rel);
    }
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

/**
 * True when the docs name this registered route. `pathMatches` is tried against every
 * candidate form in both directions (documented param route vs registered family).
 */
export function routeIsDocumented(route: RouteEntry, documentedSet: Set<string>): boolean {
  return routeCandidates(route).some((candidate) => pathMatches(candidate, documentedSet));
}

/** True when a documented path names a route that actually exists. */
export function documentedPathIsImplemented(documentedPath: string, routeSet: Set<string>): boolean {
  const normalized = normalizePath(documentedPath);
  return pathMatches(normalized, routeSet) || pathMatches(normalized.replace(ADMIN_PREFIX, ''), routeSet);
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

/**
 * Reads the "documented default" column of the `docs/SPEC.md` env table. Only plain
 * literals are returned: `unset` and placeholder paths such as `<DATA_DIR>/.secret`
 * describe a runtime behaviour, not a comparable default.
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
    if (literal.length === 0 || /^<.*>$/.test(literal) || literal.includes('/')) continue;
    defaults.set(name[1]!, literal);
  }
  return new Map([...defaults.entries()].sort(([left], [right]) => left.localeCompare(right)));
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

  const routes = collectRoutes(root);
  const documented = collectDocumentedPaths(docs);
  const documentedSet = new Set(documented.map(normalizePath));
  const routeSet = new Set(routes.flatMap((route) => routeCandidates(route)));

  for (const route of routes) {
    if (!routeIsDocumented(route, documentedSet)) {
      findings.push({
        group: 'routes',
        message: `${route.method} ${route.path} (${route.file}) is registered but not documented`,
      });
    }
  }
  for (const path of documented) {
    const normalized = normalizePath(path);
    if (!normalized.startsWith('/v1/') && !normalized.startsWith(`${ADMIN_PREFIX}/`)) continue;
    if (!documentedPathIsImplemented(path, routeSet)) {
      findings.push({ group: 'routes', message: `${path} is documented but no route implements it` });
    }
  }

  const envExample = loadEnvExample(root);
  const parity = checkEnvExampleParity(envExample, envUsage.keys(), {
    configDefault: (name) => collectConfigDefaults(root).get(name),
    documentedDefaults: collectDocumentedDefaults(docText),
    requireDocumentedDefaults: MIN_DOCUMENTED_DEFAULTS,
    allowExtraKeys: ENV_EXAMPLE_RUNTIME_KEYS,
  });
  findings.push(...parity.findings);

  return {
    findings,
    checked: {
      envVars: envUsage.size,
      settingsKeys: settingKeys.length,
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
const fixtureFlag = process.env.FIXTURE_FLAG;
const fixturePort = process.env.FIXTURE_PORT;
const fixtureRetries = process.env.FIXTURE_RETRIES;
export const config = {
  flag: envBool(fixtureFlag, false),
  port: envInt(fixturePort, 1234),
  retries: envInt(fixtureRetries, 3),
  logLevel: process.env.FIXTURE_LOG_LEVEL ?? 'info',
  secret: process.env.FIXTURE_SECRET ?? '',
};
`,
  'src/server.ts': `export const production = process.env.NODE_ENV === 'production';
`,
  'src/admin/routes.ts': `export function register(scope: { get: (path: string) => void }): void {
  scope.get("/fixture/get");
}
`,
  'src/db/repos.ts': `export const DEFAULT_SETTINGS: Record<string, string> = {
  fixture_setting: '1',
};
`,
  '.env.example': `FIXTURE_FLAG=false
FIXTURE_PORT=1234
FIXTURE_RETRIES=3
FIXTURE_LOG_LEVEL=info
FIXTURE_SECRET=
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
| \`NODE_ENV\` | \`production\` | Runtime mode read by \`src/server.ts\` |

Settings keys with defaults: \`fixture_setting\` (\`1\`).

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
  ];
}

/**
 * Runs every fixture against `runCheck` and reports the ones that behaved unexpectedly.
 * `mutateFixture` is the seam the unit tests use to prove a broken checker is caught:
 * it receives each fixture and may replace it with a deliberately wrong one.
 */
export function runSelfTest(
  options: {
    mutateFixture?: (fixture: DocCheckFixture) => DocCheckFixture;
    /** Deliberately flips one case's expectation, proving the self-test can fail. */
    invertCase?: string;
  } = {},
): { failures: string[]; cases: number } {
  const failures: string[] = [];
  const fixtures = createDocCheckFixtures();
  for (const fixture of fixtures) {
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
  return { failures, cases: fixtures.length };
}

function main(): void {
  if (process.argv.includes('--self-test') || process.argv.includes('--self-test-invert')) {
    const invertIndex = process.argv.indexOf('--self-test-invert');
    const invertCase = invertIndex >= 0 ? process.argv[invertIndex + 1] : undefined;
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
    `Checked ${checked.envVars} env var(s), ${checked.settingsKeys} setting key(s), ${checked.routes} route(s) against ${checked.documentedPaths} documented path(s).\n`,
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
