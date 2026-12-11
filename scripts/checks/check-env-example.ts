/**
 * `.env.example` ↔ configuration parity checker.
 *
 * `.env.example` is the copy-paste template for a deployment; `src/config.ts` is the
 * code that actually reads the environment. A variable can drift in either direction:
 *
 * 1. the code reads a var the template never mentions (a deployer cannot discover it);
 * 2. the template ships a key no `loadConfig()` call reads (dead configuration);
 * 3. `docs/SPEC.md` documents a default that contradicts the code default (the docs
 *    promise behaviour the server does not have);
 * 4. `docs/SPEC.md` lost the documented default row of a var that still has a code
 *    default (a deleted row used to pass whenever the name was mentioned in prose).
 *
 * `pnpm check:docs` embeds these checks, and `pnpm check:env-example` runs them alone.
 * Fix the template or the docs — never this checker.
 *
 * Usage:
 *   pnpm check:env-example
 *   tsx scripts/checks/check-env-example.ts --self-test
 *   tsx scripts/checks/check-env-example.ts --self-test-invert <fixture name>   # must fail
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DOC_FILES,
  // T16: the runtime-only allow-list and the documented-default floor live in
  // `check-docs.ts` only, so `pnpm check:docs` and `pnpm check:env-example` (which
  // `check:docs` embeds) can no longer disagree about them.
  MIN_DOCUMENTED_DEFAULTS,
  RUNTIME_ONLY_ENV_KEYS,
  collectConfigDefaults,
  collectDocumentedDefaults,
  collectEnvVarUsage,
} from './check-docs.js';

const ROOT = resolve(process.cwd());
export const ENV_EXAMPLE_FILE = '.env.example';

export interface EnvExample {
  keys: Map<string, string>;
  error: string | null;
}

export interface EnvParityOptions {
  /** Reads the code default for a var, or `undefined` when it has no literal default. */
  configDefault: (name: string) => string | number | boolean | undefined;
  /** Defaults documented in `docs/SPEC.md`, keyed by env var name. */
  documentedDefaults: Map<string, string>;
  requireDocumentedDefaults?: number;
  allowExtraKeys?: Set<string>;
}

export interface EnvParityResult {
  findings: Array<{ group: string; message: string }>;
  compared: number;
}

/**
 * Parses the `KEY=value` lines of a `.env.example` file. Commented-out assignments
 * (`# DASHBOARD_PASSWORD=123456`) still *document* the key, so they count: the template
 * ships several vars unset on purpose while telling the deployer they exist.
 */
export function parseEnvExample(text: string): Map<string, string> {
  const keys = new Map<string, string>();
  text.split('\n').forEach((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    const body = trimmed.startsWith('#') ? trimmed.replace(/^#+\s*/, '') : trimmed;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/.exec(body);
    if (!match) return;
    if (!keys.has(match[1]!)) keys.set(match[1]!, match[2]!.trim());
  });
  return keys;
}

export function loadEnvExample(root = ROOT): EnvExample {
  try {
    return { keys: parseEnvExample(readFileSync(join(root, ENV_EXAMPLE_FILE), 'utf8')), error: null };
  } catch (error) {
    return { keys: new Map(), error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Compares the template, the code and the documented defaults. Only vars with a literal
 * code default are compared value-by-value: the template intentionally ships *safer*
 * values than the code defaults in places (see `HOST`), so template values are never
 * required to equal the code default.
 */
export function checkEnvExampleParity(
  envExample: EnvExample,
  envVars: Iterable<string>,
  options: EnvParityOptions,
): EnvParityResult {
  const findings: EnvParityResult['findings'] = [];
  if (envExample.error !== null) {
    return { findings: [{ group: 'env example', message: `${ENV_EXAMPLE_FILE} could not be parsed: ${envExample.error}` }], compared: 0 };
  }

  const allowExtra = options.allowExtraKeys ?? RUNTIME_ONLY_ENV_KEYS;
  const codeVars = [...envVars].sort();
  for (const name of codeVars) {
    if (!envExample.keys.has(name)) {
      findings.push({ group: 'env example', message: `${name} is read by the server but missing from ${ENV_EXAMPLE_FILE}` });
    }
  }
  for (const name of envExample.keys.keys()) {
    if (!codeVars.includes(name) && !allowExtra.has(name)) {
      findings.push({ group: 'env example', message: `${name} is set in ${ENV_EXAMPLE_FILE} but no src/**/*.ts reads it` });
    }
  }

  let compared = 0;
  for (const [name, documented] of options.documentedDefaults) {
    const codeDefault = options.configDefault(name);
    if (codeDefault === undefined || codeDefault === '') continue;
    compared += 1;
    if (String(codeDefault) !== documented) {
      findings.push({
        group: 'documented defaults',
        message: `${name} is documented with default "${documented}" but the code default is "${String(codeDefault)}"`,
      });
    }
  }
  // The comparison above only covers rows that still exist; a deleted row must fail too,
  // so every env var with a comparable literal default needs a documented one.
  for (const name of codeVars) {
    const codeDefault = options.configDefault(name);
    if (codeDefault === undefined || codeDefault === '') continue;
    if (!options.documentedDefaults.has(name)) {
      findings.push({
        group: 'documented defaults',
        message: `${name} has code default "${String(codeDefault)}" but docs/SPEC.md documents no default for it`,
      });
    }
  }
  const required = options.requireDocumentedDefaults ?? MIN_DOCUMENTED_DEFAULTS;
  if (compared < required) {
    findings.push({
      group: 'documented defaults',
      message: `only ${compared} env default(s) could be compared with docs/SPEC.md (expected at least ${required}); the documented-default table may have been renamed or reflowed`,
    });
  }

  return { findings, compared };
}

/* ---------------------------------------------------------------------- self-test */

const FIXTURE_ENV_EXAMPLE = `FIXTURE_FLAG=false
FIXTURE_PORT=1234
FIXTURE_SECRET=
NODE_ENV=production
`;
const FIXTURE_DEFAULTS = new Map([
  ['FIXTURE_FLAG', 'false'],
  ['FIXTURE_PORT', '1234'],
]);
const FIXTURE_CODE_DEFAULTS: Record<string, string | number | boolean> = {
  FIXTURE_FLAG: false,
  FIXTURE_PORT: 1234,
};
const FIXTURE_CODE_VARS = ['FIXTURE_FLAG', 'FIXTURE_PORT', 'FIXTURE_SECRET'];

interface EnvFixture {
  name: string;
  expectClean: boolean;
  mutate: (files: Record<string, string>, defaults: Map<string, string>) => void;
}

/** Cases `--self-test` runs; mutations are applied to the in-memory fixture. */
export function createEnvExampleFixtures(): EnvFixture[] {
  return [
    { name: 'consistent template', expectClean: true, mutate: () => {} },
    {
      name: 'env var missing from the template',
      expectClean: false,
      mutate: (files) => {
        files[ENV_EXAMPLE_FILE] = files[ENV_EXAMPLE_FILE]!.replace('FIXTURE_FLAG=false\n', '');
      },
    },
    {
      name: 'template key no code reads',
      expectClean: false,
      mutate: (files) => {
        files[ENV_EXAMPLE_FILE] = files[ENV_EXAMPLE_FILE]!.replace('FIXTURE_SECRET=\n', 'FIXTURE_SECRET=\nNOT_READ_BY_CODE=1\n');
      },
    },
    {
      name: 'documented default contradicts the code',
      expectClean: false,
      mutate: (_files, defaults) => {
        defaults.set('FIXTURE_PORT', '4321');
      },
    },
    {
      name: 'documented default row missing for a code default',
      expectClean: false,
      mutate: (_files, defaults) => {
        defaults.delete('FIXTURE_PORT');
      },
    },
    {
      name: 'commented-out key still counts as documented',
      expectClean: true,
      mutate: (files) => {
        files[ENV_EXAMPLE_FILE] = files[ENV_EXAMPLE_FILE]!.replace('FIXTURE_SECRET=\n', '# FIXTURE_SECRET=\n');
      },
    },
    {
      name: 'stale key no code reads',
      expectClean: false,
      mutate: (files) => {
        files[ENV_EXAMPLE_FILE] = files[ENV_EXAMPLE_FILE]!.replace('FIXTURE_SECRET=\n', 'FIXTURE_SECRET=\nSTALE_KEY=1\n');
      },
    },
  ];
}

export interface EnvSelfTestOptions {
  /** Replaces one fixture with a deliberately wrong one (unit-test seam). */
  mutateFixture?: (fixture: EnvFixture) => EnvFixture;
  /** Flips one case's expectation, proving the self-test itself can fail. */
  invertCase?: string;
  /** B1: replaces the fixture builder so an empty or truncated list can be asserted. */
  createFixtures?: () => EnvFixture[];
}

/**
 * B1: every fixture name `--self-test` is expected to run. `runSelfTest` fails when one of
 * these is missing, so an emptied or truncated `createEnvExampleFixtures()` can no longer
 * report "passed (0 fixture(s))" and green-light CI with no enforcement left.
 */
export const ENV_SELF_TEST_CASE_NAMES: readonly string[] = [
  'consistent template',
  'env var missing from the template',
  'template key no code reads',
  'documented default contradicts the code',
  'documented default row missing for a code default',
  'commented-out key still counts as documented',
  'stale key no code reads',
];

/**
 * B1: hard floor for the fixture count. Deliberately a literal pinned by the docs, not
 * `ENV_SELF_TEST_CASE_NAMES.length`: a floor derived from the list it guards drops with it,
 * so deleting a fixture *and* its name used to leave the self-test passing vacuously.
 */
export const MIN_ENV_SELF_TEST_CASES = 7;

/** B1: why a fixture list is unable to fail the checker (empty, too small, missing names). */
export function envSelfTestRegistrationFailures(fixtures: readonly { name: string }[]): string[] {
  const failures: string[] = [];
  if (fixtures.length < MIN_ENV_SELF_TEST_CASES) {
    failures.push(
      fixtures.length === 0
        ? `no fixtures were registered; the self-test would pass vacuously (expected at least ${MIN_ENV_SELF_TEST_CASES})`
        : `only ${fixtures.length} fixture(s) registered; at least ${MIN_ENV_SELF_TEST_CASES} are required or the self-test passes vacuously`,
    );
  }
  const missing = ENV_SELF_TEST_CASE_NAMES.filter((name) => !fixtures.some((fixture) => fixture.name === name));
  if (missing.length > 0) failures.push(`expected case(s) did not run: ${missing.join(', ')}`);
  return failures;
}

/**
 * Runs every fixture through the checker and returns the unexpected behaviours.
 *
 * `invertCase`/`mutateFixture` are the seams the unit tests (and
 * `--self-test-invert`) use to prove this self-test is able to fail: without them a
 * checker that hard-coded `clean = true` would still report success.
 */
export function runSelfTest(options: EnvSelfTestOptions = {}): { failures: string[]; cases: number } {
  const failures: string[] = [];
  const fixtures = (options.createFixtures ?? createEnvExampleFixtures)();
  // B1: an empty or truncated fixture list used to exit 0 while enforcing nothing.
  failures.push(...envSelfTestRegistrationFailures(fixtures));
  // T5: an unknown case name used to invert nothing and still exit 0.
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
    const applied = options.mutateFixture ? options.mutateFixture(fixture) : fixture;
    const files: Record<string, string> = { [ENV_EXAMPLE_FILE]: FIXTURE_ENV_EXAMPLE };
    const defaults = new Map(FIXTURE_DEFAULTS);
    applied.mutate(files, defaults);
    let clean = false;
    try {
      const envExample = { keys: parseEnvExample(files[ENV_EXAMPLE_FILE]!), error: null as string | null };
      const { findings } = checkEnvExampleParity(envExample, FIXTURE_CODE_VARS, {
        configDefault: (name) => FIXTURE_CODE_DEFAULTS[name],
        documentedDefaults: defaults,
        requireDocumentedDefaults: 2,
      });
      clean = findings.length === 0;
    } catch (error) {
      clean = false;
      if (applied.expectClean) failures.push(`${applied.name}: threw ${error instanceof Error ? error.message : String(error)}`);
    }
    const inverted = options.invertCase === applied.name;
    const expectedClean = inverted ? !applied.expectClean : applied.expectClean;
    if (clean !== expectedClean) {
      failures.push(
        `${applied.name}: expected ${expectedClean ? 'no drift' : 'drift'}, got ${clean ? 'no drift' : 'drift'}${inverted ? ' [inverted expectation]' : ''}`,
      );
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
      console.log(`check-env-example self-test passed (${cases} fixture(s)).`);
      return;
    }
    console.error(`check-env-example self-test failed: ${failures.length} of ${cases} fixture(s) behaved unexpectedly.`);
    process.exitCode = 1;
    return;
  }

  const envExample = loadEnvExample(ROOT);
  const docText = DOC_FILES.map((file) => readFileSync(join(ROOT, file), 'utf8')).join('\n');
  // Hoisted (T24): a full recursive `src/**` scan per lookup plus a second scan only to
  // print the count re-read the tree three times per run.
  const usage = collectEnvVarUsage(ROOT);
  const configDefaults = collectConfigDefaults(ROOT);
  const { findings, compared } = checkEnvExampleParity(envExample, usage.keys(), {
    configDefault: (name) => configDefaults.get(name),
    documentedDefaults: collectDocumentedDefaults(docText),
    requireDocumentedDefaults: MIN_DOCUMENTED_DEFAULTS,
  });
  console.log(`${ENV_EXAMPLE_FILE} ↔ config parity check\n`);
  console.log(
    `Checked ${envExample.keys.size} template key(s), ${usage.size} env var(s) and ${compared} documented default(s).\n`,
  );
  if (findings.length === 0) {
    console.log('No drift found.');
    return;
  }
  for (const finding of findings) console.log(`  - ${finding.message}`);
  console.error(`\n${findings.length} env parity drift item(s) found.`);
  process.exitCode = 1;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
