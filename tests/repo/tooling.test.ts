import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_BASE_REF,
  MAX_SUBJECT_LENGTH,
  COMMIT_SELF_TEST_CASE_NAMES,
  MIN_COMMIT_SELF_TEST_CASES,
  argumentProblem,
  buildFixtureRepo,
  commitRange,
  createSelfTestCases,
  defaultBaseRefAvailable,
  emptyRangeFails,
  lint,
  runSelfTest as runCommitSelfTest,
  setRepoCwd,
  validateSubject,
} from '../../scripts/checks/check-commit-messages.mjs';
import {
  DOC_FILES,
  DOC_SELF_TEST_CASE_NAMES,
  MIN_DOC_SELF_TEST_CASES,
  collectConfigDefaults,
  collectDocumentedDefaults,
  collectDocumentedEndpoints,
  collectDocumentedPaths,
  collectDocumentedSettings,
  collectEnvVarUsage,
  collectRoutes,
  collectSettingDefaults,
  collectSettingKeys,
  createDocCheckFixtures,
  methodMatches,
  normalizePath,
  pathMatches,
  runCheck,
  runSelfTest as runDocsSelfTest,
  writeFixtureTree,
} from '../../scripts/checks/check-docs.js';
import {
  ENV_SELF_TEST_CASE_NAMES,
  MIN_ENV_SELF_TEST_CASES,
  checkEnvExampleParity,
  createEnvExampleFixtures,
  loadEnvExample,
  parseEnvExample,
  runSelfTest as runEnvSelfTest,
} from '../../scripts/checks/check-env-example.js';
import {
  DEFAULT_E2E_REQUEST_TIMEOUT_MS,
  E2E_REQUEST_TIMEOUT_MS,
  e2eFetch,
  optionalPortFromEnv,
  parsePort,
  portFromEnv,
  setE2ePhase,
} from '../../scripts/lib/e2e-http.js';
import {
  DOCUMENTED_SERVER_ENV_KEYS,
  HARNESS_REPO_ROOT,
  HARNESS_WEB_DIST_DIR,
  HARNESS_PINNED_ENV,
  harnessChildEnv,
  harnessRepoPath,
  harnessTsxImport,
  sanitizeHarnessEnv,
} from '../../scripts/lib/harness.js';
import {
  E2E_PINNED_ENV,
  MIN_E2E_CHECKS,
  REQUIRED_E2E_CHECK_NAMES,
  e2eCompletenessFailures,
} from '../../scripts/e2e.js';
import {
  DEFAULT_LIVE_REQUEST_TIMEOUT_MS,
  LIVE_PINNED_ENV,
  LIVE_REQUEST_TIMEOUT_MS,
  extractSessionCookie,
} from '../../scripts/live-check.js';
import { EXPECTED, SHOTS, SHOTS_PINNED_ENV, chromeVersion, ensureChrome, isChromeVersionOutput } from '../../scripts/screenshots.js';
import { runSmokeDist } from '../../scripts/smoke-dist.js';
import {
  STAGE_KILL_GRACE_MS,
  VERIFY_STAGES,
  distFreshness,
  planStages,
  killStageTree,
  runStage,
  stageCommand,
  stageSpawnOptions,
  terminateActiveStage,
  type VerifyStage,
} from '../../scripts/verify.js';
import {
  highestStableTag,
  selectHighestStableTag,
  shouldMoveLatest,
} from '../../scripts/checks/highest-stable-tag.mjs';

/* --------------------------------------------------------------------- fixtures */

const tempRoots: string[] = [];
/** HTTP servers and mock children a test started; both are torn down after it. */
const openServers: Server[] = [];
const spawnedChildren: ChildProcess[] = [];
/** B2 stage children: detached (own process group), so cleanup must signal the whole group. */
const stageChildren: ChildProcess[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

/**
 * T10: Git on Windows can check files out with CRLF (before `.gitattributes` forced LF),
 * so every source-reading assertion runs on normalized text and a CRLF working tree can
 * never turn the suite red.
 */
function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/** Reads a repository file with CRLF/CR folded to LF. */
function readRepoFile(rel: string): string {
  return normalizeEol(readFileSync(join(process.cwd(), rel), 'utf8'));
}

/** `server.listen(0)` and resolves the ephemeral port it bound. */
function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : 0);
    });
  });
}

/** A currently free loopback port (reserve, release, hand it to a child process). */
async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Polls until `file` holds non-empty text and returns it (B2 fixture handshake). */
async function waitForFileContent(file: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const text = readFileSync(file, 'utf8').trim();
      if (text.length > 0) return text;
    } catch {
      // Not written yet.
    }
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 25));
  }
}

/** True when something accepts a TCP connection on `port`. */
function portOpen(port: number): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const done = (open: boolean): void => {
      socket.destroy();
      resolveProbe(open);
    };
    socket.setTimeout(1_000);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** Polls until the port is open/closed (B2: no lingering listener after the kill). */
async function waitForPort(port: number, open: boolean, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await portOpen(port)) === open) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 25));
  }
}

/** Polls until the pid no longer exists (B2: the grandchild is really reaped). */
async function waitForProcessGone(pid: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    if (!alive) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 25));
  }
}

/**
 * B2 fixtures: `parent` spawns `grandchild`, which holds `port`; both ignore `SIGTERM`
 * in `ignore-sigterm` mode, while `leader-exits` mode lets the parent exit on `SIGTERM`
 * and only the grandchild ignores it (B-25). The parent writes the grandchild pid to
 * `readyFile`.
 */
function writeStageTreeFixture(root: string): { parent: string; ready: string } {
  const parent = join(root, 'stage-parent.mjs');
  writeFixtureFile(
    root,
    'stage-parent.mjs',
    `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const [, , port, mode, readyFile] = process.argv;
if (mode === 'ignore-sigterm') process.on('SIGTERM', () => undefined);
const grandchild = spawn(process.execPath, [new URL('./stage-grandchild.mjs', import.meta.url).pathname, port, mode], { stdio: 'inherit' });
writeFileSync(readyFile, String(grandchild.pid));
grandchild.on('exit', () => process.exit(0));
`,
  );
  writeFixtureFile(
    root,
    'stage-grandchild.mjs',
    `import { createServer } from 'node:http';
const [, , port, mode] = process.argv;
if (mode === 'ignore-sigterm' || mode === 'leader-exits') process.on('SIGTERM', () => undefined);
createServer((_request, response) => response.end('ok')).listen(Number(port), '127.0.0.1');
`,
  );
  return { parent, ready: join(root, 'stage.pid') };
}

/** Resolves once the child prints output matching `pattern`. */function waitForOutput(child: ChildProcess, pattern: RegExp, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; saw: ${seen}`)), timeoutMs);
    const onData = (chunk: Buffer): void => {
      seen += chunk.toString();
      if (!pattern.test(seen)) return;
      clearTimeout(timer);
      resolve();
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`child exited with ${code}; saw: ${seen}`));
    });
  });
}

function waitForExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => child.on('exit', (code) => resolve(code)));
}

/** Writes a complete, self-consistent repo fixture tree (see `writeFixtureTree`). */
function makeRepoFixture(): string {
  const root = makeRoot('okr-tooling-');
  writeFixtureTree(root);
  return root;
}

function writeFixtureFile(root: string, rel: string, content: string): void {
  const file = join(root, rel);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

function readFixtureFile(root: string, rel: string): string {
  return normalizeEol(readFileSync(join(root, rel), 'utf8'));
}

/** Replaces the first occurrence of `from` in a fixture file (fails loudly if absent). */
function patchFixtureFile(root: string, rel: string, from: string, to: string): void {
  const text = readFixtureFile(root, rel);
  expect(text).toContain(from);
  writeFixtureFile(root, rel, text.replace(from, to));
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const server of openServers.splice(0)) {
    server.closeAllConnections?.();
    server.close();
  }
  for (const child of spawnedChildren.splice(0)) {
    if (child.exitCode === null) child.kill();
  }
  for (const child of stageChildren.splice(0)) {
    if (child.exitCode === null) killStageTree(child, 'SIGKILL');
  }
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/* --------------------------------------------------------- commit-message rules */

describe('commit-message validator', () => {
  const accepted: Array<[subject: string, body?: string, why?: string]> = [
    ['feat: add provider rotation', undefined, 'plain feat'],
    ['fix(gateway): fail over on timeout', undefined, 'scoped fix'],
    ['chore(repo): drop duplicated config'],
    ['docs(spec.md): document env vars', undefined, 'scope may contain dots'],
    ['feat(ci): cache pnpm store'],
    ['feat: änderung der routen', undefined, 'Unicode lowercase letter is accepted'],
    ['feat!: remove legacy endpoint', 'BREAKING CHANGE: the legacy endpoint is gone'],
    ['fixup! feat: add provider rotation', undefined, 'fixup chain'],
    ['squash! feat: add provider rotation', undefined, 'squash chain'],
    ['amend! feat: add provider rotation', undefined, 'amend chain'],
    ['Revert "feat: add provider rotation"', undefined, 'git revert output'],
    ['Initial commit'],
  ];

  it.each(accepted)('accepts %j', (subject, body) => {
    // T2: tooling prefixes are only skipped for commit records — these cases model
    // `git log` output, which is the only caller allowed to pass this option.
    expect(validateSubject(subject, body, { allowToolingPrefixes: true })).toEqual([]);
  });

  const rejected: Array<[subject: string, body: string | undefined, expected: string]> = [
    ['feat: Add provider rotation', undefined, 'description should start with a lowercase letter'],
    ['feat: Änderung der routen', undefined, 'description should start with a lowercase letter'],
    ['feat: 修正 bug', undefined, 'description should start with a lowercase letter'],
    ['feat: ✨ add sparkle', undefined, 'description should start with a lowercase letter'],
    ['feat: add provider rotation.', undefined, 'description should not end with a period'],
    ['feature: add provider rotation', undefined, 'does not match'],
    ['feat(Gateway): add provider rotation', undefined, 'does not match'],
    ['feat: ', undefined, 'does not match'],
    ['Merge branch \'main\' into feat/rotation', undefined, 'does not match'],
    // T2: the tooling ignore-list must never cover a PR title, because the squash merge
    // writes the title to `main` verbatim.
    ['fixup! feat: add provider rotation', undefined, 'does not match'],
    ['squash! feat: add provider rotation', undefined, 'does not match'],
    ['amend! feat: add provider rotation', undefined, 'does not match'],
    ['Revert "feat: add provider rotation"', undefined, 'does not match'],
    ['Initial commit', undefined, 'does not match'],
    ['feat!: remove legacy endpoint', 'no footer here', 'breaking change "!" requires a "BREAKING CHANGE:" footer'],
    [
      `feat: ${'a'.repeat(MAX_SUBJECT_LENGTH)}`,
      undefined,
      `subject is ${MAX_SUBJECT_LENGTH + 6} chars (max ${MAX_SUBJECT_LENGTH})`,
    ],
  ];

  it.each(rejected)('rejects %j', (subject, body, expected) => {
    const problems = validateSubject(subject, body);
    expect(problems.join('\n')).toContain(expected);
  });

  it('B-28: a breaking subject requires the footer even when no body is supplied', () => {
    // The old gap: a PR title was validated with `body === undefined`, so a breaking title
    // passed PR CI and the push-to-main lint of the squash commit failed after merge.
    expect(validateSubject('feat!: remove legacy endpoint').join('\n')).toContain('BREAKING CHANGE');
    expect(validateSubject('feat!: remove legacy endpoint', '')).not.toEqual([]);
    expect(validateSubject('feat!: remove legacy endpoint', 'BREAKING CHANGE: the endpoint is gone')).toEqual([]);
    expect(validateSubject('feat!: remove legacy endpoint', 'BREAKING-CHANGE: the endpoint is gone')).toEqual([]);
  });

  it('treats an empty subject as invalid', () => {
    expect(validateSubject('')).toEqual(['empty subject']);
  });

  it('T2: skips a tooling prefix for commits but never for a PR title', () => {
    const subject = 'fixup! feat: add provider rotation';
    expect(validateSubject(subject, undefined, { allowToolingPrefixes: true })).toEqual([]);
    for (const title of [subject, 'squash! nope', 'amend! nope', 'Revert "feat: x"', 'Initial commit']) {
      expect(validateSubject(title)).not.toEqual([]);
    }
  });

  it('B-28: the CLI reads PR_BODY and rejects a breaking PR title without the footer', () => {
    const repo = buildFixtureRepo();
    try {
      const script = join(process.cwd(), 'scripts/checks/check-commit-messages.mjs');
      const run = (env: Record<string, string>) =>
        spawnSync(process.execPath, [script, repo.root, repo.good], {
          cwd: repo.dir,
          encoding: 'utf8',
          env: { ...process.env, ...env },
        });
      const missing = run({ PR_TITLE: 'feat!: drop legacy surface', PR_BODY: '' });
      expect(missing.status).not.toBe(0);
      expect(missing.stderr).toContain('PR title');
      expect(missing.stderr).toContain('BREAKING CHANGE');

      const provided = run({
        PR_TITLE: 'feat!: drop legacy surface',
        PR_BODY: 'BREAKING CHANGE: the legacy surface is gone',
      });
      expect(provided.status).toBe(0);
      expect(provided.stdout).toContain('PR title');

      // BREAKING-CHANGE is the accepted hyphenated spelling of the footer token.
      const hyphenated = run({
        PR_TITLE: 'feat!: drop legacy surface',
        PR_BODY: 'Some context.\n\nBREAKING-CHANGE: the legacy surface is gone',
      });
      expect(hyphenated.status).toBe(0);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });
});

describe('commit-message range and --single handling', () => {
  it('builds the explicit base..head range', () => {
    expect(commitRange('origin/main', 'HEAD')).toBe('origin/main..HEAD');
  });

  it('falls back to origin/main..HEAD when no range was supplied', () => {
    expect(commitRange(undefined, undefined)).toBe('origin/main..HEAD');
    expect(commitRange('origin/main', undefined)).toBe('origin/main..HEAD');
  });

  it('refuses to pass an explicitly supplied but empty range', () => {
    expect(emptyRangeFails('origin/main', 'HEAD')).toBe(true);
    expect(emptyRangeFails(undefined, undefined)).toBe(false);
    expect(emptyRangeFails('origin/main', '')).toBe(false);
  });

  it('D-01: fails to lint an unknown sha instead of passing an empty check', () => {
    expect(() => lint({ single: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' })).toThrow(/could not be read/);
  });

  it('D-01: an explicit range is never silently accepted as empty', () => {
    // `lint` must fail (not return zero failures) when git finds nothing in a supplied
    // range; the self-test below drives that against a real throw-away repository.
    expect(emptyRangeFails('HEAD', 'HEAD')).toBe(true);
  });

  it('D-01: --single runs against a real commit in the repository', () => {
    // The current HEAD is a real commit; linting it must not throw and must report the
    // commit count, proving the CLI path used by CI's all-zero fallback works end to end.
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const result = lint({ single: head });
    expect(result.linted).toBe(1);
  });

  it('T8: a lone positional revision is rejected instead of silently discarded', () => {
    expect(argumentProblem({ base: 'origin/main' })).toContain('base and head must be provided together');
    expect(argumentProblem({ head: 'HEAD' })).toContain('base and head must be provided together');
    expect(argumentProblem({ base: 'origin/main', head: 'HEAD' })).toBeNull();
    expect(argumentProblem({})).toBeNull();
  });

  it('T8: positional revisions cannot be combined with --single', () => {
    expect(argumentProblem({ single: 'abc123', base: 'origin/main' })).toContain('--single');
    expect(argumentProblem({ single: 'abc123', head: 'HEAD' })).toContain('--single');
    expect(argumentProblem({ single: 'abc123' })).toBeNull();
  });

  it('T8: the default base ref is origin/main and is probed, not assumed', () => {
    expect(DEFAULT_BASE_REF).toBe('origin/main');
    // `HEAD` always resolves; `origin/main` need not exist (a fresh fork, a CI checkout
    // without the base ref), which is exactly the case the CLI turns into an explicit SKIP.
    expect(typeof defaultBaseRefAvailable()).toBe('boolean');
  });
});

describe('Defect 5: --single resolves the exact commit (no merge ancestor substitution)', () => {
  let fixture: ReturnType<typeof buildFixtureRepo> | null = null;

  /** Builds the fixture repo and points the linter at it for the current test. */
  function useFixture(): ReturnType<typeof buildFixtureRepo> {
    const repo = buildFixtureRepo();
    fixture = repo;
    setRepoCwd(repo.dir);
    return repo;
  }

  afterEach(() => {
    setRepoCwd(process.cwd());
    if (fixture) {
      rmSync(fixture.dir, { recursive: true, force: true });
      fixture = null;
    }
  });

  it('--single on a merge sha fails with the merge message', () => {
    const repo = useFixture();
    // `git log -1 --no-merges <merge>` would silently resolve to one of the merge's
    // ancestors and lint that unrelated commit; the exact-object check must refuse.
    expect(() => lint({ single: repo.merge })).toThrow(/is a merge commit/);
    expect(() => lint({ single: repo.merge })).toThrow(/lint the squashed\/branch commit instead/);
  });

  it('--single on a normal sha still lints exactly that commit (subject failures detected)', () => {
    const repo = useFixture();
    const result = lint({ single: repo.bad });
    expect(result.linted).toBe(1);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]?.problems.join('\n')).toContain('does not match');

    const goodResult = lint({ single: repo.good });
    expect(goodResult.linted).toBe(1);
    expect(goodResult.failures).toEqual([]);
  });

  it('--single on an unknown sha still fails with "could not be read"', () => {
    useFixture();
    expect(() => lint({ single: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' })).toThrow(/could not be read/);
  });

  it('T8: defaultBaseRefAvailable is false in a checkout without origin/main', () => {
    useFixture();
    // The throw-away repository has no remote, so the no-argument default range has
    // nothing to compare against: that is the case the CLI turns into an explicit SKIP.
    expect(defaultBaseRefAvailable()).toBe(false);
  });

  it('an explicitly supplied base+head pair with zero commits still fails', () => {
    const repo = useFixture();
    // The no-argument default range stays a local convenience (empty = nothing to
    // validate), but an explicit pair must never pass an empty check.
    expect(() => lint({ base: repo.good, head: repo.good })).toThrow(/No commits found/);
    expect(emptyRangeFails(repo.good, repo.good)).toBe(true);
  });
});

describe('D-01/D-14: commit-linter self-test', () => {
  it('passes on a healthy checker', () => {
    expect(runCommitSelfTest()).toBe(0);
  });

  it('covers --single, empty ranges, bad types, periods, footers and PR titles', () => {
    // `buildFixtureRepo` is exported, but the self-test is the contract here. Assert both
    // that it passes and that it exercised every required defect class.
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    try {
      expect(runCommitSelfTest()).toBe(0);
    } finally {
      log.mockRestore();
    }
    const okLines = lines.filter((line) => line.startsWith('ok  '));
    expect(okLines.length).toBeGreaterThanOrEqual(9);
    for (const expected of [
      'good commit via --single',
      'bad type via --single',
      'unknown sha via --single',
      'trailing period',
      'missing BREAKING CHANGE footer',
      'empty explicit range',
      'bad PR title',
    ]) {
      expect(okLines.some((line) => line.includes(expected))).toBe(true);
    }
  });

  it('exits non-zero when one expectation is deliberately inverted', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(runCommitSelfTest({ invertCase: 'bad type via --single' })).toBe(1);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('T5: an unknown inverted case name fails with the list of valid names', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    try {
      expect(runCommitSelfTest({ invertCase: 'no-such-case-name' })).toBe(1);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    expect(errors.join('\n')).toContain('unknown --self-test-invert case');
    expect(errors.join('\n')).toContain('bad type via --single');
  });

  it('fixture cases include both expectations, so the self-test can fail', () => {
    // `createSelfTestCases` needs real sha values; the self-test builds them. What matters
    // here is that the case set is not all-positive (a self-test that cannot fail).
    const lines: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });
    try {
      expect(runCommitSelfTest()).toBe(0);
    } finally {
      log.mockRestore();
    }
    expect(lines.some((line) => line.includes('rejected:'))).toBe(true);
    expect(lines.some((line) => line.includes('accepted 1 commit(s)'))).toBe(true);
    expect(typeof createSelfTestCases).toBe('function');
  });

  it('B1: an empty case list fails instead of passing vacuously', () => {
    const errors: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(runCommitSelfTest({ createCases: () => [] })).toBe(1);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    // The old runner printed "passed (0 case(s))" and exited 0 for exactly this input.
    expect(errors.join('\n')).toContain('no self-test cases were registered');
    expect(errors.join('\n')).toContain('pass vacuously');
  });

  it('B1: a truncated case list fails with the names that did not run', () => {
    const errors: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(
        runCommitSelfTest({
          createCases: (repo) => createSelfTestCases(repo).filter((testCase) => testCase.name !== 'bad type via --single'),
        }),
      ).toBe(1);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    expect(errors.join('\n')).toContain('expected case(s) did not run');
    expect(errors.join('\n')).toContain('bad type via --single');
  });

  it('B1: the floor is independent of the case-name array', () => {
    const errors: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // Simulates deleting a case *and* its name: every registered name is unknown, so only
      // the literal floor can reject the list (the old floor was the array length).
      const short = Array.from({ length: MIN_COMMIT_SELF_TEST_CASES - 1 }, (_, index) => ({
        name: `renamed-case-${index}`,
        expectFailure: false,
      }));
      expect(runCommitSelfTest({ createCases: () => short })).toBe(1);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
    expect(errors.join('\n')).toContain(`at least ${MIN_COMMIT_SELF_TEST_CASES}`);
    expect(errors.join('\n')).toContain('passes vacuously');
  });

  it('B1: the declared required case names are all registered', () => {
    // Pinned literal (not `COMMIT_SELF_TEST_CASE_NAMES.length`): a floor derived from the
    // list it guards drops with it, so deleting a case and its name used to pass vacuously.
    expect(MIN_COMMIT_SELF_TEST_CASES).toBe(13);
    const repo = buildFixtureRepo();
    try {
      const names = createSelfTestCases(repo).map((testCase) => testCase.name);
      expect(names.length).toBeGreaterThanOrEqual(MIN_COMMIT_SELF_TEST_CASES);
      for (const name of COMMIT_SELF_TEST_CASE_NAMES) expect(names).toContain(name);
    } finally {
      rmSync(repo.dir, { recursive: true, force: true });
    }
  });
});

/* ------------------------------------------------------------- check-docs internals */

describe('check-docs path normalization', () => {
  it('normalizes params and wildcards so code and docs compare equal', () => {
    expect(normalizePath('/v1/models/:id')).toBe('/v1/models/:p');
    expect(normalizePath('/v1/models/*')).toBe('/v1/models/:p');
    expect(normalizePath('/v1/models*')).toBe('/v1/models/:p');
    expect(normalizePath('/admin/api/providers/:id/test')).toBe('/admin/api/providers/:p/test');
    expect(normalizePath('/admin/api/logs?limit=10')).toBe('/admin/api/logs');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('/dashboard/')).toBe('/dashboard');
  });

  it('matches documented param routes against registered families', () => {
    const documented = new Set(['/v1/models/:p']);
    expect(pathMatches('/v1/models', documented)).toBe(true);
    expect(pathMatches('/v1/keys', documented)).toBe(false);
  });
});

describe('D-03: check-docs collectors', () => {
  it('finds env vars read anywhere under src/**, including the envBool/envInt helper form', () => {
    const root = makeRepoFixture();
    writeFixtureFile(
      root,
      'src/util/extra.ts',
      "export const depth = envInt('EXTRA_DEPTH', 2);\nexport const mode = process.env.EXTRA_MODE ?? 'x';\nexport const quoted = envBool(\"EXTRA_QUOTED\", false);\n",
    );
    const usage = collectEnvVarUsage(root);
    expect([...usage.keys()]).toEqual([
      'EXTRA_DEPTH',
      'EXTRA_MODE',
      'EXTRA_QUOTED',
      'FIXTURE_FLAG',
      'FIXTURE_LOG_LEVEL',
      'FIXTURE_PORT',
      'FIXTURE_RETRIES',
      'FIXTURE_SECRET',
      'FIXTURE_WRAPPED',
      'NODE_ENV',
      'TRUST_PROXY',
    ]);
    // Findings must point at the file that reads the var, not at src/config.ts always.
    expect(usage.get('EXTRA_MODE')).toBe('src/util/extra.ts:2');
  });

  it('accepts single-quoted, double-quoted and backtick route paths', () => {
    const root = makeRepoFixture();
    writeFixtureFile(
      root,
      'src/routes.ts',
      [
        "app.get('/one', () => {});",
        'app.post("/two", () => {});',
        'app.put(`/three`, () => {});',
        'app.delete(/regex/, () => {});',
        "app.get(notAString, () => {});",
      ].join('\n'),
    );
    const paths = collectRoutes(root).map((route) => `${route.method} ${route.path}`);
    expect(paths).toContain('GET /one');
    expect(paths).toContain('POST /two');
    expect(paths).toContain('PUT /three');
    expect(paths.some((path) => path.includes('regex'))).toBe(false);
  });

  it('accepts an explicit method option instead of guessing POST', () => {
    const root = makeRepoFixture();
    writeFixtureFile(
      root,
      'src/explicit.ts',
      "app.route({ method: 'PATCH', url: '/thing' });\napp.route({ method: ['GET', 'HEAD'], url: '/things' });\n",
    );
    const paths = collectRoutes(root).map((route) => `${route.method} ${route.path}`);
    expect(paths).toContain('PATCH /thing');
    // An array of methods registers one entry per method, not a guessed POST.
    expect(paths).toContain('GET /things');
    expect(paths).toContain('HEAD /things');
    expect(paths).not.toContain('POST /things');
  });

  it('collects DEFAULT_SETTINGS keys and config defaults', () => {
    const root = makeRepoFixture();
    expect(collectSettingKeys(root)).toContain('fixture_setting');
    const defaults = collectConfigDefaults(root);
    expect(defaults.get('FIXTURE_PORT')).toBe(1234);
    expect(defaults.get('FIXTURE_FLAG')).toBe(false);
    expect(defaults.get('FIXTURE_LOG_LEVEL')).toBe('info');
    // The real config: numeric helper defaults and expression defaults are extracted.
    const real = collectConfigDefaults(process.cwd());
    expect(real.get('PORT')).toBe(20125);
    expect(real.get('BODY_LIMIT')).toBe(134217728);
    expect(real.get('SESSION_TTL_MS')).toBe(604800000);
    expect(real.get('TRUST_PROXY')).toBe(false);
    expect(real.get('HOST')).toBe('0.0.0.0');
  });

  it('unwraps a default wrapped in a call so DATA_DIR is compared, not silently skipped', () => {
    // `resolve(process.env.DATA_DIR ?? './data')` makes the captured token `'./data')`, which
    // the literal parser used to reject: DATA_DIR then had *no* comparable default, so its
    // documented value was never checked.
    const fixture = makeRepoFixture();
    expect(collectConfigDefaults(fixture).get('FIXTURE_WRAPPED')).toBe('./wrapped');
    expect(collectConfigDefaults(process.cwd()).get('DATA_DIR')).toBe('./data');
    // The documented `./data` row and the code default agree, so the real tree stays clean.
    expect(collectDocumentedDefaults(readRepoFile('docs/SPEC.md')).get('DATA_DIR')).toBe('./data');
    // ...and a contradicting documented value is now real drift.
    const drifted = makeRepoFixture();
    patchFixtureFile(drifted, 'docs/SPEC.md', '`FIXTURE_WRAPPED` | `./wrapped`', '`FIXTURE_WRAPPED` | `./other`');
    const findings = runCheck(drifted).findings.filter((finding) => finding.group === 'documented defaults');
    expect(findings.some((finding) => finding.message.includes('FIXTURE_WRAPPED'))).toBe(true);
  });

  it('P4: the real DATA_DIR default is compared with the docs (a code-side change is caught)', () => {
    // The fixture above proves the parser unwraps a call; this proves the consequence on the
    // real `src/config.ts`: before the fix `DATA_DIR` had no comparable default at all, so the
    // documented `./data` row was never compared and a code default change went unnoticed.
    const root = makeRepoFixture();
    for (const rel of ['src', 'docs', '.env.example']) {
      cpSync(join(process.cwd(), rel), join(root, rel), { recursive: true });
    }
    expect(collectConfigDefaults(root).get('DATA_DIR')).toBe('./data');
    expect(runCheck(root).findings.filter((finding) => finding.group === 'documented defaults')).toEqual([]);
    patchFixtureFile(root, 'src/config.ts', "process.env.DATA_DIR ?? './data'", "process.env.DATA_DIR ?? './elsewhere'");
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'documented defaults');
    expect(
      findings.some((finding) => finding.message.includes('DATA_DIR') && finding.message.includes('"./elsewhere"')),
    ).toBe(true);
  });

  it('T15: reads TRUST_PROXY from the exported constant, so a flipped default fails', () => {
    const root = makeRepoFixture();
    expect(collectConfigDefaults(root).get('TRUST_PROXY')).toBe(false);
    // The checker used to infer `false` from a `/return false;/` heuristic, which kept
    // reporting the documented default even after the code default changed.
    patchFixtureFile(root, 'src/config.ts', 'export const TRUST_PROXY_DEFAULT = false;', 'export const TRUST_PROXY_DEFAULT = true;');
    const findings = runCheck(root).findings;
    expect(
      findings.some(
        (finding) => finding.message.includes('TRUST_PROXY') && finding.message.includes('documented with default "false"'),
      ),
    ).toBe(true);
  });

  it('collects documented defaults from the SPEC env table', () => {
    const root = makeRepoFixture();
    const docText = DOC_FILES.map((rel) => readFixtureFile(root, rel)).join('\n');
    expect([...collectDocumentedDefaults(docText)]).toContainEqual(['FIXTURE_PORT', '1234']);
    // Placeholder paths are not comparable defaults.
    const real = collectDocumentedDefaults(readRepoFile('docs/SPEC.md'));
    expect(real.get('PORT')).toBe('20125');
    expect(real.has('ROUTER_SECRET')).toBe(false);
  });

  it('collects documented paths and skips undocumented wildcard families', () => {
    const paths = collectDocumentedPaths(['`GET /v1/models`', '`/admin/api/logs*`', '`POST /v1/messages`']);
    expect(paths).toEqual(['/v1/messages', '/v1/models']);
    // A method-declared wildcard names a real registered route, so it is kept.
    expect(collectDocumentedPaths(['`ALL /v1/*`'])).toEqual(['/v1/*']);
  });
});

describe('T3: documented endpoints keep their HTTP method', () => {
  it('records the method of every method-prefixed span', () => {
    expect(collectDocumentedEndpoints(['`GET /v1/models`', '`POST /admin/api/models/bulk {action}`'])).toEqual([
      { method: 'POST', path: '/admin/api/models/bulk' },
      { method: 'GET', path: '/v1/models' },
    ]);
  });

  it('keeps a method-less span (and an ALL wildcard) method-agnostic', () => {
    expect(collectDocumentedEndpoints(['`/admin/api/logs`', '`ALL /v1/*`'])).toEqual([
      { method: null, path: '/admin/api/logs' },
      { method: 'ALL', path: '/v1/*' },
    ]);
    expect(methodMatches(null, 'POST')).toBe(true);
    expect(methodMatches('ALL', 'DELETE')).toBe(true);
    expect(methodMatches('GET', 'POST')).toBe(false);
    expect(methodMatches('POST', 'POST')).toBe(true);
  });
});

describe('T4: only registration receivers declare routes', () => {
  it('ignores a route-shaped call on a non-registration receiver', () => {
    const root = makeRepoFixture();
    writeFixtureFile(root, 'src/cache.ts', 'export const cache = new Map<string, string>();\nexport const ghost = cache.get("/v1/ghost");\n');
    const paths = collectRoutes(root).map((route) => `${route.method} ${route.path}`);
    expect(paths).not.toContain('GET /v1/ghost');
    expect(paths).toContain('GET /fixture/get');
  });

  it('keeps the url: passthrough fallback inside a file that registers routes', () => {
    const root = makeRepoFixture();
    writeFixtureFile(
      root,
      'src/table.ts',
      [
        "export const ROUTES = [{ url: '/v1/table' }];",
        'export function register(app: { post: (url: string, handler: () => void) => void }): void {',
        '  for (const route of ROUTES) app.post(route.url, () => {});',
        '}',
        '',
      ].join('\n'),
    );
    const paths = collectRoutes(root).map((route) => `${route.method} ${route.path}`);
    expect(paths).toContain('POST /v1/table');
  });

  it('does not invent a POST route from a url: literal without a registration', () => {
    const root = makeRepoFixture();
    writeFixtureFile(root, 'src/client.ts', "export const call = { url: '/v1/not-a-route' };\n");
    const paths = collectRoutes(root).map((route) => `${route.method} ${route.path}`);
    expect(paths).not.toContain('POST /v1/not-a-route');
  });

  it('fails loudly when the scanner finds no route at all', () => {
    const root = makeRepoFixture();
    writeFixtureFile(root, 'src/admin/routes.ts', 'export const nothingRegistered = 1;\n');
    expect(() => collectRoutes(root)).toThrow(/route scanner is broken/);
  });

  it('still collects the real tree (scanner floor)', () => {
    expect(collectRoutes(process.cwd()).length).toBeGreaterThanOrEqual(20);
  });
});

describe('D-04: check-docs drift comparison', () => {
  it('passes a clean fixture tree', () => {
    expect(runCheck(makeRepoFixture()).findings).toEqual([]);
  });

  it('flags an undocumented env var read anywhere under src/**', () => {
    const root = makeRepoFixture();
    patchFixtureFile(
      root,
      'src/config.ts',
      "const fixtureFlag = process.env.FIXTURE_FLAG;",
      'const fixtureFlag = process.env.FIXTURE_FLAG;\nconst undocumented = process.env.UNDOCUMENTED_FLAG;',
    );
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'env vars');
    expect(findings.map((finding) => finding.message)).toContainEqual(
      expect.stringContaining('UNDOCUMENTED_FLAG is read by src/config.ts'),
    );
  });

  it('flags an undocumented route', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'src/admin/routes.ts', 'scope.get("/fixture/get");', 'scope.get("/fixture/undocumented");');
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'routes');
    expect(findings.some((finding) => finding.message.includes('GET /fixture/undocumented'))).toBe(true);
  });

  it('flags a documented route no code implements', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'docs/API.md', '# Fixture API\n', '# Fixture API\n\n`GET /v1/fixture/ghost`\n');
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'routes');
    expect(findings.some((finding) => finding.message.includes('/v1/fixture/ghost is documented'))).toBe(true);
  });

  it('flags an undocumented setting key', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'src/db/repos.ts', "fixture_setting: '1',", "fixture_setting: '1',\n  new_setting: '2',");
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'settings');
    expect(findings.some((finding) => finding.message.includes('new_setting'))).toBe(true);
  });

  it('matches admin routes against their /admin/api documented form', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'docs/API.md', '# Fixture API\n', '# Fixture API\n\n`GET /admin/api/fixture/get`\n');
    expect(runCheck(root).findings.filter((finding) => finding.group === 'routes')).toEqual([]);
  });
});

describe('T3: check-docs route findings compare the method', () => {
  const routeFindings = (root: string): string[] =>
    runCheck(root)
      .findings.filter((finding) => finding.group === 'routes')
      .map((finding) => finding.message);

  it('flags a documented GET where the code registers POST', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'src/admin/routes.ts', 'scope.get("/fixture/get");', 'scope.post("/fixture/get");');
    patchFixtureFile(root, 'docs/SPEC.md', 'Routes: `GET /fixture/get`.', 'Routes: `GET /admin/api/fixture/get`.');
    const messages = routeFindings(root);
    expect(messages.some((message) => message.includes('POST /fixture/get'))).toBe(true);
    // The reverse direction is method-aware too: the documented GET has no implementation.
    expect(messages.some((message) => message.includes('/admin/api/fixture/get is documented'))).toBe(true);
  });

  it('stays clean when the code and the docs agree on the method', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'src/admin/routes.ts', 'scope.get("/fixture/get");', 'scope.post("/fixture/get");');
    patchFixtureFile(root, 'docs/SPEC.md', 'Routes: `GET /fixture/get`.', 'Routes: `POST /fixture/get`.');
    expect(routeFindings(root)).toEqual([]);
  });

  it('still matches a method-less documented path', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'docs/SPEC.md', 'Routes: `GET /fixture/get`.', 'Routes: `/fixture/get`.');
    expect(routeFindings(root)).toEqual([]);
  });

  it('keeps a method-declared wildcard matched', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'docs/SPEC.md', 'Routes: `GET /fixture/get`.', 'Routes: `ALL /fixture/*`.');
    patchFixtureFile(root, 'src/admin/routes.ts', 'scope.get("/fixture/get");', 'scope.all("/fixture/*");');
    expect(routeFindings(root)).toEqual([]);
  });
});

describe('T5: DEFAULT_SETTINGS values are compared with the docs', () => {
  it('parses the documented setting defaults from the SPEC list', () => {
    const documented = collectDocumentedSettings(readRepoFile('docs/SPEC.md'));
    expect(documented.get('max_retries')).toBe('3');
    expect(documented.get('rotation_strategy')).toBe('round-robin');
    // The machine-generated hash is documented without a value, so it has no pair.
    expect(documented.has('dashboard_password_hash')).toBe(false);
  });

  it('parses the code defaults and flags a contradicting documented value', () => {
    expect(collectSettingDefaults(process.cwd()).get('max_retries')).toBe('3');
    const root = makeRepoFixture();
    patchFixtureFile(root, 'docs/SPEC.md', '`fixture_setting` (`1`)', '`fixture_setting` (`2`)');
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'settings');
    expect(
      findings.some((finding) => finding.message.includes('fixture_setting') && finding.message.includes('"2"')),
    ).toBe(true);
  });

  it('trips the minimum-count guard when the settings sentence is removed', () => {
    const root = makeRepoFixture();
    // The list spans wrapped lines; removing the whole block is the "renamed/reflowed" case.
    patchFixtureFile(
      root,
      'docs/SPEC.md',
      'Settings keys with defaults: `fixture_hash`, `fixture_setting` (`1`)',
      'Settings keys removed: `fixture_hash`, `fixture_setting` (`1`)',
    );
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'settings');
    expect(findings.some((finding) => finding.message.includes('setting default(s) could be parsed'))).toBe(true);
  });

  it('requires a documented default for every setting with a literal code default', () => {
    const root = makeRepoFixture();
    // The key name is still documented elsewhere, but its `(value)` pair is gone: the old
    // per-key loop only compared pairs that still existed, so this used to pass.
    patchFixtureFile(root, 'docs/SPEC.md', '`fixture_setting` (`1`)', '`fixture_setting`');
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'settings');
    expect(findings.some((finding) => finding.message.includes('fixture_setting has code default "1"'))).toBe(true);
  });

  it('fails when a whole documented setting default is deleted', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'docs/SPEC.md', '`fixture_setting_12` (`12`).', '.');
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'settings');
    expect(findings.some((finding) => finding.message.includes('setting default(s) could be parsed'))).toBe(true);
    expect(findings.some((finding) => finding.message.includes('fixture_setting_12 has code default "12"'))).toBe(true);
  });

  it('keeps an empty literal default out of the per-key rule', () => {
    const clean = makeRepoFixture();
    // `fixture_hash: ''` mirrors `dashboard_password_hash`: documented by name, no comparable
    // default, so the per-key rule must stay quiet.
    expect(runCheck(clean).findings.filter((finding) => finding.group === 'settings')).toEqual([]);
    const changed = makeRepoFixture();
    patchFixtureFile(changed, 'src/db/repos.ts', "fixture_hash: ''", "fixture_hash: 'abc'");
    const findings = runCheck(changed).findings.filter((finding) => finding.group === 'settings');
    expect(findings.some((finding) => finding.message.includes('fixture_hash has code default "abc"'))).toBe(true);
  });

  it('flags a documented setting that is not a DEFAULT_SETTINGS key', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'docs/SPEC.md', '`fixture_setting` (`1`)', '`ghost_setting` (`1`)');
    const findings = runCheck(root).findings.filter((finding) => finding.group === 'settings');
    expect(findings.some((finding) => finding.message.includes('ghost_setting'))).toBe(true);
  });
});

describe('T6: a deleted documented env-default row fails', () => {
  it('flags a single deleted row from the SPEC env table', () => {
    const root = makeRepoFixture();
    patchFixtureFile(root, 'docs/SPEC.md', '| `FIXTURE_RETRIES` | `3` | Fixture retry budget |\n', '');
    const findings = runCheck(root).findings;
    expect(findings.some((finding) => finding.message.includes('FIXTURE_RETRIES'))).toBe(true);
  });

  it('keeps failing when the whole table is deleted', () => {
    const root = makeRepoFixture();
    const file = join(root, 'docs/SPEC.md');
    const kept = readFixtureFile(root, 'docs/SPEC.md')
      .split('\n')
      .filter((line) => !line.startsWith('|'))
      .join('\n');
    writeFileSync(file, kept, 'utf8');
    expect(runCheck(root).findings.length).toBeGreaterThan(0);
  });

  it('compares a literal path default but still skips placeholders', () => {
    const real = collectDocumentedDefaults(readRepoFile('docs/SPEC.md'));
    expect(real.get('DATA_DIR')).toBe('./data');
    expect(real.has('ROUTER_SECRET')).toBe(false);
    expect(real.has('WEB_DIST_DIR')).toBe(false);
  });

  it('requires the documented default even when the name is mentioned in prose', () => {
    const { findings } = checkEnvExampleParity(
      { keys: parseEnvExample('FIXTURE_PORT=1234\nFIXTURE_FLAG=false\n'), error: null },
      ['FIXTURE_PORT', 'FIXTURE_FLAG'],
      {
        configDefault: (name) => ({ FIXTURE_PORT: 1234, FIXTURE_FLAG: false })[name as 'FIXTURE_PORT'],
        // FIXTURE_PORT is "documented" by its name elsewhere in the docs, but its row is gone.
        documentedDefaults: new Map([['FIXTURE_FLAG', 'false']]),
        requireDocumentedDefaults: 1,
      },
    );
    expect(findings.some((finding) => finding.message.includes('FIXTURE_PORT has code default'))).toBe(true);
  });
});

describe('D-14: check-docs self-test', () => {
  it('passes and covers every defect class', () => {
    const { failures, cases } = runDocsSelfTest();
    expect(failures).toEqual([]);
    expect(cases).toBeGreaterThanOrEqual(9);
  });

  it('fails when a fixture is deliberately mutated to a wrong expectation', () => {
    const { failures } = runDocsSelfTest({
      mutateFixture: (fixture) => (fixture.name === 'clean fixture tree' ? { ...fixture, expectClean: false } : fixture),
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('clean fixture tree');
  });

  it('fails when one expectation is deliberately inverted (self-test can fail)', () => {
    const { failures } = runDocsSelfTest({ invertCase: 'undocumented env var' });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('undocumented env var');
    expect(failures[0]).toContain('[inverted expectation]');
  });

  it('T5: an unknown inverted fixture name fails with the list of valid names', () => {
    const { failures } = runDocsSelfTest({ invertCase: 'no-such-fixture' });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('unknown --self-test-invert fixture');
    expect(failures[0]).toContain('clean fixture tree');
  });

  it('T15: the fixture set includes the flipped TRUST_PROXY default', () => {
    const names = createDocCheckFixtures().map((fixture) => fixture.name);
    expect(names).toContain('TRUST_PROXY code default flipped');
  });

  it('P4: the fixture set includes a default wrapped in a call', () => {
    // `resolve(process.env.DATA_DIR ?? './data')`: the captured token keeps a trailing `)`,
    // so this fixture is the one that proves the literal parser unwraps it instead of
    // silently dropping the default (and with it the documented-value comparison).
    const names = createDocCheckFixtures().map((fixture) => fixture.name);
    expect(names).toContain('wrapped default contradicts the code');
  });

  it('B1: an empty fixture list fails instead of passing vacuously', () => {
    const { failures, cases } = runDocsSelfTest({ createFixtures: () => [] });
    expect(cases).toBe(0);
    // The old runner printed "passed (0 fixture(s))" and exited 0 for exactly this input.
    expect(failures.join('\n')).toContain('no fixtures were registered');
    expect(failures.join('\n')).toContain('pass vacuously');
  });

  it('B1: a truncated fixture list fails with the names that did not run', () => {
    const { failures } = runDocsSelfTest({
      createFixtures: () => createDocCheckFixtures().filter((fixture) => fixture.name !== 'TRUST_PROXY code default flipped'),
    });
    expect(failures.join('\n')).toContain('expected case(s) did not run');
    expect(failures.join('\n')).toContain('TRUST_PROXY code default flipped');
  });

  it('B1: the floor is independent of the case-name array', () => {
    // Simulates deleting a fixture *and* its name: every remaining name is unknown, so only
    // the literal floor can fail the list. The old `names.length` floor dropped with the
    // deleted name and reported success.
    const short = Array.from({ length: MIN_DOC_SELF_TEST_CASES - 1 }, (_, index) => ({
      name: `renamed-fixture-${index}`,
      expectClean: true,
    }));
    const { failures } = runDocsSelfTest({ createFixtures: () => short });
    expect(failures.join('\n')).toContain(`at least ${MIN_DOC_SELF_TEST_CASES}`);
    expect(failures.join('\n')).toContain('passes vacuously');
  });

  it('B1: the declared required fixture names are all registered', () => {
    // Pinned literal (not `DOC_SELF_TEST_CASE_NAMES.length`): a floor derived from the list
    // it guards drops with it, so deleting a fixture and its name used to pass vacuously.
    expect(MIN_DOC_SELF_TEST_CASES).toBe(20);
    const names = createDocCheckFixtures().map((fixture) => fixture.name);
    expect(names.length).toBeGreaterThanOrEqual(MIN_DOC_SELF_TEST_CASES);
    for (const name of DOC_SELF_TEST_CASE_NAMES) expect(names).toContain(name);
  });
});

/* ------------------------------------------------------------ .env.example parity */

describe('D-05: .env.example parity', () => {
  const baseOptions = {
    configDefault: (name: string) => ({ FIXTURE_PORT: 1234, FIXTURE_FLAG: false })[name as 'FIXTURE_PORT'],
    documentedDefaults: new Map([
      ['FIXTURE_PORT', '1234'],
      ['FIXTURE_FLAG', 'false'],
    ]),
    requireDocumentedDefaults: 2,
  };
  const codeVars = ['FIXTURE_PORT', 'FIXTURE_FLAG'];

  it('accepts a consistent template', () => {
    const keys = parseEnvExample('FIXTURE_PORT=1234\nFIXTURE_FLAG=false\n');
    expect(checkEnvExampleParity({ keys, error: null }, codeVars, baseOptions).findings).toEqual([]);
  });

  it('counts a commented-out assignment as documentation', () => {
    const keys = parseEnvExample('# FIXTURE_FLAG=false\nFIXTURE_PORT=1234\n');
    expect([...keys.keys()]).toEqual(['FIXTURE_FLAG', 'FIXTURE_PORT']);
    expect(checkEnvExampleParity({ keys, error: null }, codeVars, baseOptions).findings).toEqual([]);
  });

  it('fails when an env var is missing from the template', () => {
    const keys = parseEnvExample('FIXTURE_PORT=1234\n');
    const { findings } = checkEnvExampleParity({ keys, error: null }, codeVars, baseOptions);
    expect(findings.map((finding) => finding.message)).toContainEqual(
      expect.stringContaining('FIXTURE_FLAG is read by the server but missing'),
    );
  });

  it('fails on a template key no source file reads', () => {
    const keys = parseEnvExample('FIXTURE_PORT=1234\nFIXTURE_FLAG=false\nSTALE_KEY=1\n');
    const { findings } = checkEnvExampleParity({ keys, error: null }, codeVars, baseOptions);
    expect(findings.some((finding) => finding.message.includes('STALE_KEY'))).toBe(true);
  });

  it('allows runtime-only keys such as NODE_ENV', () => {
    const keys = parseEnvExample('FIXTURE_PORT=1234\nFIXTURE_FLAG=false\nNODE_ENV=production\n');
    const { findings } = checkEnvExampleParity({ keys, error: null }, codeVars, baseOptions);
    expect(findings).toEqual([]);
  });

  it('fails when a documented default contradicts the code', () => {
    const keys = parseEnvExample('FIXTURE_PORT=1234\nFIXTURE_FLAG=false\n');
    const { findings, compared } = checkEnvExampleParity({ keys, error: null }, codeVars, {
      ...baseOptions,
      documentedDefaults: new Map([
        ['FIXTURE_PORT', '4321'],
        ['FIXTURE_FLAG', 'false'],
      ]),
    });
    expect(compared).toBe(2);
    expect(findings.some((finding) => finding.message.includes('documented with default "4321"'))).toBe(true);
  });

  it('fails when the documented-default table cannot be parsed at all', () => {
    const keys = parseEnvExample('FIXTURE_PORT=1234\nFIXTURE_FLAG=false\n');
    const { findings } = checkEnvExampleParity({ keys, error: null }, codeVars, {
      ...baseOptions,
      documentedDefaults: new Map(),
    });
    expect(findings.some((finding) => finding.message.includes('could be compared with docs/SPEC.md'))).toBe(true);
  });

  it('reports an unreadable template', () => {
    const { findings } = checkEnvExampleParity({ keys: new Map(), error: 'boom' }, codeVars, baseOptions);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('could not be parsed');
  });

  it('passes the real repository (env example ↔ config ↔ SPEC defaults)', () => {
    const envExample = loadEnvExample(process.cwd());
    expect(envExample.error).toBeNull();
    const { findings } = checkEnvExampleParity(envExample, collectEnvVarUsage(process.cwd()).keys(), {
      configDefault: (name) => collectConfigDefaults(process.cwd()).get(name),
      documentedDefaults: collectDocumentedDefaults(
        DOC_FILES.map((rel) => readRepoFile(rel)).join('\n'),
      ),
      requireDocumentedDefaults: 4,
    });
    // NODE_ENV is intentionally allowlisted as runtime-only in the CLI default.
    expect(findings).toEqual([]);
  });

  it('self-test passes on the fixture set and catches a wrong expectation', () => {
    const { failures, cases } = runEnvSelfTest();
    expect(cases).toBeGreaterThanOrEqual(5);
    expect(failures).toEqual([]);
    // The parity checker must actually reject the recorded bad fixtures: a mutation of
    // any one case flips it into the failure list.
    const broken = createEnvExampleFixtures().filter((fixture) => !fixture.expectClean);
    expect(broken.length).toBeGreaterThanOrEqual(4);
  });

  it('T4: an inverted expectation makes the env self-test fail', () => {
    const { failures } = runEnvSelfTest({ invertCase: 'documented default contradicts the code' });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('documented default contradicts the code');
    expect(failures[0]).toContain('[inverted expectation]');
  });

  it('T4: mutateFixture can force a failure, proving the seam detects a broken checker', () => {
    const { failures } = runEnvSelfTest({
      mutateFixture: (fixture) => (fixture.name === 'consistent template' ? { ...fixture, expectClean: false } : fixture),
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('consistent template');
  });

  it('T5: an unknown inverted case name fails with the list of valid names', () => {
    const { failures } = runEnvSelfTest({ invertCase: 'no-such-case-name' });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('unknown --self-test-invert fixture');
    expect(failures[0]).toContain('consistent template');
  });

  it('B1: an empty fixture list fails instead of passing vacuously', () => {
    const { failures, cases } = runEnvSelfTest({ createFixtures: () => [] });
    expect(cases).toBe(0);
    // The old runner printed "passed (0 fixture(s))" and exited 0 for exactly this input.
    expect(failures.join('\n')).toContain('no fixtures were registered');
    expect(failures.join('\n')).toContain('pass vacuously');
  });

  it('B1: a truncated fixture list fails with the names that did not run', () => {
    const { failures } = runEnvSelfTest({
      createFixtures: () => createEnvExampleFixtures().filter((fixture) => fixture.name !== 'stale key no code reads'),
    });
    expect(failures.join('\n')).toContain('expected case(s) did not run');
    expect(failures.join('\n')).toContain('stale key no code reads');
  });

  it('B1: the floor is independent of the case-name array', () => {
    // Deleting a fixture and its name used to lower the `names.length` floor with it; only a
    // pinned literal rejects a list where every registered name is unknown.
    const short = Array.from({ length: MIN_ENV_SELF_TEST_CASES - 1 }, (_, index) => ({
      name: `renamed-fixture-${index}`,
      expectClean: true,
      mutate: () => undefined,
    }));
    const { failures } = runEnvSelfTest({ createFixtures: () => short });
    expect(failures.join('\n')).toContain(`at least ${MIN_ENV_SELF_TEST_CASES}`);
    expect(failures.join('\n')).toContain('passes vacuously');
  });

  it('B1: the declared required fixture names are all registered', () => {
    // Pinned literal (not `ENV_SELF_TEST_CASE_NAMES.length`), for the same reason as the
    // check-docs and commit-linter floors.
    expect(MIN_ENV_SELF_TEST_CASES).toBe(7);
    const names = createEnvExampleFixtures().map((fixture) => fixture.name);
    expect(names.length).toBeGreaterThanOrEqual(MIN_ENV_SELF_TEST_CASES);
    for (const name of ENV_SELF_TEST_CASE_NAMES) expect(names).toContain(name);
  });
});

/* ----------------------------------------------------------------- screenshots */

describe('D-06: screenshots Chrome guard', () => {
  function chromeStub(output: string): string {
    const root = makeRoot('okr-chrome-');
    const file = join(root, 'chrome-stub');
    writeFileSync(file, `#!/bin/sh\necho "${output}"\n`, { mode: 0o755 });
    return file;
  }

  it('recognizes browser version output only', () => {
    expect(isChromeVersionOutput('Google Chrome 141.0.7390.54')).toBe(true);
    expect(isChromeVersionOutput('Chromium 141.0.7390.54')).toBe(true);
    expect(isChromeVersionOutput('v26.13.1')).toBe(false);
    expect(isChromeVersionOutput('')).toBe(false);
  });

  it('skips a missing Chrome without --strict (exit 0 stays possible)', async () => {
    vi.stubEnv('CHROME_PATH', '');
    await expect(ensureChrome('/nonexistent/chrome-binary', false)).resolves.toBe('skip');
  });

  it('fails a missing Chrome with --strict', async () => {
    vi.stubEnv('CHROME_PATH', '');
    await expect(ensureChrome('/nonexistent/chrome-binary', true)).rejects.toThrow(/--strict/);
  });

  it('rejects a directory and a non-executable file', async () => {
    vi.stubEnv('CHROME_PATH', '');
    const dir = makeRoot('okr-dir-');
    await expect(ensureChrome(dir, false)).resolves.toBe('skip');
    const root = makeRoot('okr-noexec-');
    const file = join(root, 'chrome');
    writeFileSync(file, '#!/bin/sh\necho x\n', { mode: 0o644 });
    await expect(ensureChrome(file, false)).resolves.toBe('skip');
  });

  it('rejects an executable that is not a browser (the Node binary)', async () => {
    vi.stubEnv('CHROME_PATH', '');
    await expect(ensureChrome(process.execPath, false)).resolves.toBe('skip');
    await expect(ensureChrome(process.execPath, true)).rejects.toThrow(/not a Chromium browser/);
  });

  it('accepts a stub executable that reports a browser version', async () => {
    vi.stubEnv('CHROME_PATH', '');
    const stub = chromeStub('Google Chrome 141.0.7390.54');
    if (process.platform === 'win32') return; // the stub is a POSIX shell script
    await expect(ensureChrome(stub, true)).resolves.toBe('ok');
    expect(chromeVersion(stub)).toContain('Chrome');
  });

  it('trusts an explicit CHROME_PATH as documented', async () => {
    vi.stubEnv('CHROME_PATH', '/custom/chrome');
    await expect(ensureChrome('/nonexistent/chrome-binary', true)).resolves.toBe('ok');
  });

  it('T22: every captured shot asserts expected content', () => {
    for (const shot of SHOTS) {
      // `overview-light` used to be captured with no EXPECTED entry, so a broken
      // light-mode render was reported as fine.
      expect(EXPECTED[shot.name], `missing EXPECTED entry for ${shot.name}`).toBeDefined();
      expect(EXPECTED[shot.name]!.length).toBeGreaterThan(0);
    }
    expect(EXPECTED['overview-light']).toEqual(['Overview', 'Requests']);
  });
});

/* -------------------------------------------------------------------- live-check */

describe('D-13: live-check session cookie extraction', () => {
  it('returns the cookie pair from a Set-Cookie header', () => {
    const response = new Response('{}', { headers: { 'set-cookie': 'okr_session=abc123; HttpOnly; Path=/' } });
    expect(extractSessionCookie(response)).toBe('okr_session=abc123');
  });

  it('fails with an actionable error instead of a TypeError when Set-Cookie is absent', () => {
    const response = new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    let message = '';
    try {
      extractSessionCookie(response, 'login');
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('login → 200');
    expect(message).toContain('without a Set-Cookie header');
    expect(message).toContain('content-type');
  });

  it('redacts a malformed cookie value', () => {
    const response = new Response('{}', { headers: { 'set-cookie': 'garbage' } });
    expect(() => extractSessionCookie(response)).toThrow(/malformed Set-Cookie/);
  });

  it('T19: the live check carries a per-request deadline', () => {
    expect(DEFAULT_LIVE_REQUEST_TIMEOUT_MS).toBe(60_000);
    expect(Number.isInteger(LIVE_REQUEST_TIMEOUT_MS)).toBe(true);
    expect(LIVE_REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
    // Every live call must go through the deadline wrapper, not a bare `fetch(`.
    const source = readRepoFile('scripts/live-check.ts');
    expect(source).toContain('AbortSignal.timeout(LIVE_REQUEST_TIMEOUT_MS)');
    expect(source).not.toMatch(/return fetch\(/);
  });

  it('T19: importing the module does not start the live harness', () => {
    // `tests/repo/tooling.test.ts` imports `extractSessionCookie`; the harness must only run
    // as a direct CLI invocation (it otherwise spawns a server and hits the network).
    expect(readRepoFile('scripts/live-check.ts')).toContain('const isDirectRun =');
  });
});

/* ------------------------------------------------------------- e2e deadline (T7) */

describe('T7: e2e HTTP calls carry a per-request deadline', () => {
  it('defaults to 30 s and exposes the active override as a positive number', () => {
    expect(DEFAULT_E2E_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(Number.isInteger(E2E_REQUEST_TIMEOUT_MS)).toBe(true);
    expect(E2E_REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('fails with the phase, method and URL when the server never responds', async () => {
    const server = createServer(() => {
      /* accept the request and never answer it */
    });
    openServers.push(server);
    const port = await listen(server);
    setE2ePhase('wedged server check');
    try {
      await expect(
        e2eFetch(`http://127.0.0.1:${port}/hang`, { method: 'POST' }, { timeoutMs: 60 }),
      ).rejects.toThrow(new RegExp(`wedged server check: POST http://127\\.0\\.0\\.1:${port}/hang — no response within 60ms`));
    } finally {
      setE2ePhase('setup');
    }
  });

  it('rethrows a caller-owned abort instead of reporting a timeout', async () => {
    const server = createServer(() => {
      /* never answer */
    });
    openServers.push(server);
    const port = await listen(server);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    let message = '';
    try {
      await e2eFetch(`http://127.0.0.1:${port}/abort`, { signal: controller.signal }, { timeoutMs: 5_000 });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    // The caller aborted (stream teardown), so the deadline must not claim the failure.
    expect(message).not.toContain('no response within');
    expect(message.toLowerCase()).toContain('abort');
  });

  it('returns a live response unchanged', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"ok":true}');
    });
    openServers.push(server);
    const port = await listen(server);
    const response = await e2eFetch(`http://127.0.0.1:${port}/ok`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');
  });
});

/* ------------------------------------------------- T17 port override validation */

describe('T17: validated E2E_*_PORT overrides', () => {
  it('falls back when the knob is unset or blank', () => {
    vi.stubEnv('OKR_TEST_PORT', '');
    expect(portFromEnv('OKR_TEST_PORT', 20197)).toBe(20197);
    expect(optionalPortFromEnv('OKR_TEST_PORT')).toBeNull();
  });

  it('accepts a valid port value', () => {
    vi.stubEnv('OKR_TEST_PORT', ' 2345 ');
    expect(portFromEnv('OKR_TEST_PORT', 1)).toBe(2345);
    expect(optionalPortFromEnv('OKR_TEST_PORT')).toBe(2345);
  });

  it('rejects a non-numeric, fractional or out-of-range override with the knob name', () => {
    for (const bad of ['abc', '12.5', '0', '70000', '-1']) {
      vi.stubEnv('OKR_TEST_PORT', bad);
      expect(() => portFromEnv('OKR_TEST_PORT', 1)).toThrow(`OKR_TEST_PORT must be a port number, got "${bad}"`);
      // The optional variant must not silently ignore a typo either.
      expect(() => optionalPortFromEnv('OKR_TEST_PORT')).toThrow(/must be a port number/);
    }
  });

  it('keeps the E2E_*_PORT knobs discoverable through the validated helper', () => {
    const source = readRepoFile('scripts/e2e.ts');
    for (const knob of ['E2E_PORT', 'E2E_MOCK_A_PORT', 'E2E_MOCK_B_PORT', 'E2E_ALT_PORT']) {
      expect(source).toContain(`'${knob}'`);
    }
    expect(source).not.toMatch(/Number\(process\.env\.E2E_/);
  });
});

/* --------------------------------------- I-05 build/test tooling consistency */

describe('I-05: build-only tsconfig and validated harness ports', () => {
  it('builds only src/** with tsconfig.build.json, shared by local scripts and Docker', () => {
    const build = JSON.parse(readRepoFile('tsconfig.build.json')) as { extends?: string; include?: string[] };
    expect(build.extends).toBe('./tsconfig.json');
    expect(build.include).toEqual(['src/**/*.ts']);
    // No tests/scripts: `dist/` carries the server only, so local, CI and Docker artifacts match.
    expect(build.include).not.toContain('scripts/**/*.ts');

    const pkg = JSON.parse(readRepoFile('package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts.build).toContain('tsc -p tsconfig.build.json');
    expect(pkg.scripts['build:server']).toContain('tsc -p tsconfig.build.json');
    expect(pkg.scripts.build).not.toContain('tsc -p tsconfig.json');
    expect(pkg.scripts['build:server']).not.toContain('tsc -p tsconfig.json');
    // The emitted tree is cleaned first so stale dist/scripts from an old build cannot linger.
    expect(pkg.scripts.build).toContain('clean:dist');
    expect(pkg.scripts['build:server']).toContain('clean:dist');

    // Scripts stay type-checked, by tsconfig.test.json (which includes scripts/**).
    const testConfig = readRepoFile('tsconfig.test.json');
    expect(testConfig).toContain('scripts/**/*.ts');
    expect(testConfig).toContain('scripts/**/*.mjs');

    const dockerfile = readRepoFile('Dockerfile');
    expect(dockerfile).toContain('COPY tsconfig.json tsconfig.build.json ./');
    expect(dockerfile).toMatch(/^RUN pnpm build$/m);
    expect(dockerfile).not.toMatch(/^COPY .*\bscripts\b/m);
  });

  it('B-24: pnpm test:e2e builds the dashboard first (self-contained on a clean checkout)', () => {
    const pkg = JSON.parse(readRepoFile('package.json')) as { scripts: Record<string, string> };
    // pnpm runs `pretest:e2e` before `test:e2e`; the e2e dashboard checks need web/dist.
    expect(pkg.scripts['pretest:e2e']).toBe('pnpm run build:web');
    expect(pkg.scripts['test:e2e']).toBe('tsx scripts/e2e.ts');
  });

  it('parses ports from env knobs and CLI flags with the same validated parser', () => {
    expect(parsePort('--port', undefined, 20193)).toBe(20193);
    expect(parsePort('--port', '  ', 20193)).toBe(20193);
    expect(parsePort('--port', ' 2345 ', 1)).toBe(2345);
    for (const bad of ['abc', '12.5', '0', '70000', '-1', '1e3']) {
      expect(() => parsePort('--port', bad, 1)).toThrow(`--port must be a port number, got "${bad}"`);
    }

    const live = readRepoFile('scripts/live-check.ts');
    expect(live).toContain("portFromEnv('LIVE_PORT', 20194)");
    expect(live).not.toContain('Number(process.env.LIVE_PORT');

    const mock = readRepoFile('scripts/mock-upstream.ts');
    expect(mock).toContain("portFromEnv('MOCK_PORT', 20196)");
    expect(mock).not.toContain('Number(process.env.MOCK_PORT');

    const shots = readRepoFile('scripts/screenshots.ts');
    for (const flag of ['--port', '--mockPort', '--cdpPort']) {
      expect(shots).toContain(`parsePort('${flag}'`);
    }
    expect(shots).not.toMatch(/Number\(arg\('(?:port|mockPort|cdpPort)'/);
  });

  it('rejects invalid harness port knobs at startup, naming the variable or flag', async () => {
    const run = async (args: string[], env: NodeJS.ProcessEnv = process.env) => {
      const child = spawn(process.execPath, args, { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
      spawnedChildren.push(child);
      const output: string[] = [];
      child.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
      child.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
      const code = await waitForExit(child);
      return { code, output: output.join('') };
    };
    const mock = await run(['--import', 'tsx', 'scripts/mock-upstream.ts'], { ...process.env, MOCK_PORT: 'abc' });
    expect(mock.code).not.toBe(0);
    expect(mock.output).toContain('MOCK_PORT must be a port number, got "abc"');

    const live = await run(['--import', 'tsx', 'scripts/live-check.ts'], { ...process.env, LIVE_PORT: '12.5' });
    expect(live.code).not.toBe(0);
    expect(live.output).toContain('LIVE_PORT must be a port number, got "12.5"');

    const shots = await run(['--import', 'tsx', 'scripts/screenshots.ts', '--port', 'abc']);
    expect(shots.code).not.toBe(0);
    expect(shots.output).toContain('--port must be a port number, got "abc"');
  }, 30_000);

  it('proves dist freshness from mtimes so the fast gate never boots a stale build', () => {
    const root = makeRoot('okr-freshness-');
    expect(distFreshness(root).status).toBe('missing');

    writeFixtureFile(root, 'src/index.ts', 'export {};\n');
    writeFixtureFile(root, 'src/util/helper.ts', 'export {};\n');
    writeFixtureFile(root, 'dist/src/index.js', '// built\n');
    writeFixtureFile(root, 'package.json', '{}\n');
    writeFixtureFile(root, 'tsconfig.build.json', '{}\n');
    const built = new Date('2026-01-01T00:00:00Z');
    const sourceTime = new Date('2026-01-01T00:00:00Z');
    for (const rel of ['src/index.ts', 'src/util/helper.ts', 'package.json', 'tsconfig.build.json', 'dist/src/index.js']) {
      utimesSync(join(root, rel), rel.startsWith('dist/') ? built : sourceTime, rel.startsWith('dist/') ? built : sourceTime);
    }
    expect(distFreshness(root).status).toBe('fresh');

    // A source edit after the build makes the existing dist stale.
    const edited = new Date('2026-01-01T00:00:05Z');
    utimesSync(join(root, 'src/util/helper.ts'), edited, edited);
    const stale = distFreshness(root);
    expect(stale.status).toBe('stale');
    expect(stale.reason).toContain('src/util/helper.ts');
    expect(stale.reason).toContain('pnpm build');
    expect(stale.newestSource).toBe('src/util/helper.ts');

    // Touching a build input (package.json / tsconfig.build.json) invalidates it too.
    utimesSync(join(root, 'src/util/helper.ts'), sourceTime, sourceTime);
    const configEdited = new Date('2026-01-01T00:00:06Z');
    utimesSync(join(root, 'tsconfig.build.json'), configEdited, configEdited);
    expect(distFreshness(root).status).toBe('stale');
    expect(distFreshness(root).newestSource).toBe('tsconfig.build.json');

    // The verify gate consults it for smoke in --fast.
    const verifySource = readRepoFile('scripts/verify.ts');
    expect(verifySource).toContain('if (fast && stage.script === \'smoke\')');
    expect(verifySource).toContain('distFreshness()');
  });
});

/* ----------------------------------------- B-27 highest-stable-tag selector */

describe('B-27: highest stable tag merged into main', () => {
  it('picks the highest numeric stable tag and ignores pre-releases, malformed and non-tag input', () => {
    expect(selectHighestStableTag([])).toBeNull();
    expect(selectHighestStableTag(['', 'main', 'v1.0', 'v01.2.3', 'v1.2.3.4', 'v1.2.3+build.1'])).toBeNull();
    // Numeric, not lexicographic: v1.10.0 > v1.9.0, v2.0.0 > v1.99.99.
    expect(selectHighestStableTag(['v1.9.0', 'v1.10.0', 'v1.2.0', 'v2.0.0', 'v1.99.99'])).toBe('v2.0.0');
    expect(selectHighestStableTag(['v1.9.0', 'v1.10.0', 'v1.2.0'])).toBe('v1.10.0');
    // Pre-releases never win, even when their core version is highest.
    expect(selectHighestStableTag(['v1.10.0', 'v2.0.0-rc.1', 'v1.11.0-beta.2'])).toBe('v1.10.0');
    expect(selectHighestStableTag(['v2.0.0-rc.1'])).toBeNull();
  });

  it('only moves latest when the published version is still the newest stable tag', () => {
    expect(shouldMoveLatest('1.10.0', 'v1.10.0')).toBe(true);
    expect(shouldMoveLatest('1.10.0', 'v1.11.0')).toBe(false);
    expect(shouldMoveLatest('1.10.0', '')).toBe(false);
    expect(shouldMoveLatest('', 'v1.10.0')).toBe(false);
  });

  it('only counts tags merged into origin/main', () => {
    const root = makeRoot('okr-tags-');
    const git = (args: string[]): void => {
      execFileSync('git', args, {
        cwd: root,
        stdio: 'ignore',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'opencode-router self-test',
          GIT_AUTHOR_EMAIL: 'self-test@localhost',
          GIT_COMMITTER_NAME: 'opencode-router self-test',
          GIT_COMMITTER_EMAIL: 'self-test@localhost',
        },
      });
    };
    git(['init', '-q', '-b', 'main']);
    git(['commit', '-q', '--allow-empty', '-m', 'chore: root']);
    git(['tag', 'v1.9.0']);
    git(['commit', '-q', '--allow-empty', '-m', 'feat: next']);
    git(['tag', 'v1.10.0']);
    git(['tag', 'v1.11.0-rc.1']);
    git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    // A higher stable tag on an unmerged branch must not freeze latest on the older tag.
    git(['checkout', '-q', '-b', 'unmerged']);
    git(['commit', '-q', '--allow-empty', '-m', 'feat: unmerged']);
    git(['tag', 'v9.0.0']);
    expect(highestStableTag(root)).toBe('v1.10.0');
  });
});

/* ---------------------------------------------------------- mock upstream (T8) */

describe('T8: mock upstream reports a busy port', () => {
  it(
    'exits non-zero with an actionable message when MOCK_PORT is taken',
    async () => {
      const port = await freePort();
      const env = { ...process.env, MOCK_PORT: String(port), MOCK_NAME: 'mock' };
      const args = ['--import', 'tsx', 'scripts/mock-upstream.ts'];
      const first = spawn(process.execPath, args, { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
      spawnedChildren.push(first);
      await waitForOutput(first, /listening on/);

      const second = spawn(process.execPath, args, { cwd: process.cwd(), env, stdio: ['ignore', 'pipe', 'pipe'] });
      spawnedChildren.push(second);
      const output: string[] = [];
      second.stdout?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
      second.stderr?.on('data', (chunk: Buffer) => output.push(chunk.toString()));
      const code = await waitForExit(second);

      expect(code).not.toBe(0);
      expect(output.join('')).toContain(`port ${port} is in use`);
      expect(output.join('')).toContain('MOCK_PORT');
    },
    30_000,
  );
});

describe('T18: mock upstream credential-failure diagnostics are bounded', () => {
  it('caps the list and clears it on /__control {reset:true}', () => {
    const source = readRepoFile('scripts/mock-upstream.ts');
    expect(source).toContain('AUTH_FAILURE_LIMIT');
    expect(source).toMatch(/authFailures\.length > AUTH_FAILURE_LIMIT\) authFailures\.shift\(\)/);
    expect(source).toContain('authFailures.length = 0;');
    // Rejections go through the bounded recorder; the single push lives inside it.
    expect(source).toContain('recordAuthFailure(`missing/invalid key on ${path}`)');
    expect([...source.matchAll(/authFailures\.push\(/g)]).toHaveLength(1);
  });
});

/* ----------------------------------------------------------------------- verify */

describe('T1: verify can start pnpm on Windows', () => {
  it('never spawns a bare pnpm command on win32', () => {
    const plan = stageCommand('typecheck', 'win32', 'C:\\Windows\\System32\\cmd.exe');
    // `spawn('pnpm', …)` is ENOENT on Windows and `pnpm.cmd` throws EINVAL: go via cmd.exe.
    expect(plan.command).not.toBe('pnpm');
    expect(plan.command).toContain('cmd');
    expect(plan.args).toEqual(['/d', '/s', '/c', 'pnpm', 'run', 'typecheck']);
  });

  it('falls back to cmd.exe when ComSpec is unavailable', () => {
    expect(stageCommand('test', 'win32', '').command).toBe('cmd.exe');
  });

  it('spawns pnpm directly on POSIX', () => {
    const plan = stageCommand('test', 'linux');
    expect(plan.command).toBe('pnpm');
    expect(plan.args).toEqual(['run', 'test']);
  });
});

describe('T2/D-15: verify stage planning', () => {
  it('runs every CI-mirroring stage in order', () => {
    expect(planStages().map((stage) => stage.script)).toEqual([
      'typecheck',
      'test',
      'check:docs',
      'check:env-example',
      'self-test:docs',
      'self-test:commits',
      'lint:commits',
      'build',
      'smoke',
      'test:e2e',
    ]);
  });

  it('--fast skips build and e2e but keeps the checker self-tests, commit lint and smoke', () => {
    expect(planStages(true).map((stage) => stage.script)).toEqual([
      'typecheck',
      'test',
      'check:docs',
      'check:env-example',
      'self-test:docs',
      'self-test:commits',
      'lint:commits',
      'smoke',
    ]);
  });

  it('runs both negative self-test stages before build', () => {
    const scripts = planStages().map((stage) => stage.script);
    for (const stage of ['self-test:docs', 'self-test:commits']) {
      expect(scripts).toContain(stage);
      expect(scripts.indexOf(stage)).toBeLessThan(scripts.indexOf('build'));
    }
  });

  it('T1/I-05: smoke stays in the --fast plan after build, but only fresh dist is booted', () => {
    const full = planStages().map((stage) => stage.script);
    const fast = planStages(true).map((stage) => stage.script);
    expect(full.indexOf('smoke')).toBeGreaterThan(full.indexOf('build'));
    expect(full.indexOf('smoke')).toBeLessThan(full.indexOf('test:e2e'));
    // It stays in the fast loop (it prints SKIP without dist/ and verify.ts skips a stale
    // dist explicitly) so a fresh local build is exercised before CI.
    expect(fast).toContain('smoke');
    expect(VERIFY_STAGES.filter((stage) => stage.script === 'smoke').every((stage) => !stage.slow)).toBe(true);
  });

  it('T21: every stage has a positive budget so a wedged stage cannot hang the gate', () => {
    for (const stage of VERIFY_STAGES) {
      expect(stage.timeoutMs).toBeGreaterThan(0);
    }
    expect(STAGE_KILL_GRACE_MS).toBeGreaterThan(0);
  });
});

describe('B2: verify signals the whole stage process group', () => {
  /** A stage that is never planned; `runStage` only uses its label and budget here. */
  const fixtureStage: VerifyStage = { script: 'fixture-stage', label: 'fixture stage', slow: true, timeoutMs: 60_000 };

  it('spawns each stage as its own process-group leader on POSIX', () => {
    // `detached` → `setsid`: without it `process.kill(-pid, …)` would target the gate's
    // own group (or nothing), which is exactly how e2e children used to survive Ctrl-C.
    expect(stageSpawnOptions('linux').detached).toBe(true);
    expect(stageSpawnOptions('darwin').detached).toBe(true);
    expect(stageSpawnOptions('linux').stdio).toBe('inherit');
    // Windows has no process groups; `killStageTree` walks the tree with taskkill instead.
    expect(stageSpawnOptions('win32').detached).toBe(false);
  });

  it('SIGTERM to the running stage group reaps the grandchild and frees the port', async () => {
    if (process.platform === 'win32') return; // POSIX process groups only
    const port = await freePort();
    const root = makeRoot('okr-verify-stage-');
    const { parent, ready } = writeStageTreeFixture(root);
    const run = runStage(fixtureStage, {
      command: { command: process.execPath, args: [parent, String(port), 'graceful', ready] },
      graceMs: 2_000,
      onSpawn: (child) => stageChildren.push(child),
    });
    const grandchildPid = Number(await waitForFileContent(ready));
    expect(await waitForPort(port, true)).toBe(true);
    // This is the exact `SIGINT`/`SIGTERM` forwarding path a Ctrl-C takes.
    expect(terminateActiveStage('SIGTERM')).toBe(true);
    const result = await run;
    expect(result.status).toBe('failed');
    // `runStage` resolves only after the group is gone, so the assertions below must hold.
    expect(await waitForProcessGone(grandchildPid)).toBe(true);
    expect(await waitForPort(port, false)).toBe(true);
  });

  it('escalates to SIGKILL when the stage tree ignores SIGTERM', async () => {
    if (process.platform === 'win32') return; // POSIX process groups only
    const port = await freePort();
    const root = makeRoot('okr-verify-stage-');
    const { parent, ready } = writeStageTreeFixture(root);
    const errors: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    try {
      const run = runStage(fixtureStage, {
        command: { command: process.execPath, args: [parent, String(port), 'ignore-sigterm', ready] },
        graceMs: 300,
        treeGoneTimeoutMs: 15_000,
        onSpawn: (child) => stageChildren.push(child),
      });
      const grandchildPid = Number(await waitForFileContent(ready));
      expect(await waitForPort(port, true)).toBe(true);
      expect(terminateActiveStage('SIGTERM')).toBe(true);
      const result = await run;
      expect(result.status).toBe('failed');
      expect(errors.join('\n')).toContain('SIGKILL');
      expect(await waitForProcessGone(grandchildPid)).toBe(true);
      expect(await waitForPort(port, false)).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it('B-25: keeps escalating after the leader exits when a grandchild ignores SIGTERM and holds the port', async () => {
    if (process.platform === 'win32') return; // POSIX process groups only
    const port = await freePort();
    const root = makeRoot('okr-verify-stage-');
    const { parent, ready } = writeStageTreeFixture(root);
    const errors: string[] = [];
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
    try {
      const run = runStage(fixtureStage, {
        // `leader-exits`: the parent (pnpm) obeys SIGTERM and exits, the grandchild ignores
        // it and keeps the port. The old settle() cleared the escalation timer on leader
        // exit, so SIGKILL was never delivered and runStage resolved with the port held.
        command: { command: process.execPath, args: [parent, String(port), 'leader-exits', ready] },
        graceMs: 300,
        treeGoneTimeoutMs: 15_000,
        onSpawn: (child) => stageChildren.push(child),
      });
      const grandchildPid = Number(await waitForFileContent(ready));
      expect(await waitForPort(port, true)).toBe(true);
      expect(terminateActiveStage('SIGTERM')).toBe(true);
      const result = await run;
      expect(result.status).toBe('failed');
      expect(errors.join('\n')).toContain('SIGKILL');
      // Assertions hold immediately after `run` resolves: the escalation was delivered
      // before resolution, not merely later by the afterEach cleanup.
      expect(await waitForProcessGone(grandchildPid)).toBe(true);
      expect(await portOpen(port)).toBe(false);
      expect(await waitForPort(port, false)).toBe(true);
    } finally {
      error.mockRestore();
    }
  });

  it('returns false when no stage is running', () => {
    expect(terminateActiveStage('SIGTERM')).toBe(false);
  });
});

/* ------------------------------------------------------------ dist boot smoke (T1) */

describe('T1: dist boot smoke', () => {
  it('skips explicitly when there is no build instead of passing silently', async () => {
    const root = makeRoot('okr-smoke-');
    const result = await runSmokeDist({ root });
    expect(result.status).toBe('skipped');
    expect(result.detail).toContain(join('dist', 'src', 'index.js'));
    expect(result.detail).toContain('pnpm build');
  });
});

/* ------------------------------------------------------------ e2e SSE lifecycle */

describe('D-07: e2e SSE readiness (no fixed sleep)', () => {
  it('waits for the deterministic initial frame instead of sleeping', () => {
    const source = readRepoFile('scripts/e2e.ts');
    // The 200 ms listener-attach sleep that raced the SSE registration is gone...
    expect(source).not.toContain('Give the SSE listener a moment to attach');
    expect(source).not.toContain('await sleep(200)');
    // ...and both SSE sections wait for the deterministic initial frame.
    expect(source).toContain('events.length > 0) markReady()');
    expect(source).toContain("events.join('').includes('event: stats')");
  });

  it('still asserts exactly one start/end pair per request', () => {
    const source = readRepoFile('scripts/e2e.ts');
    expect(source).toContain("assert(starts.length === 1, `expected 1 request:start");
    expect(source).toContain("assert(ends.length === 1, `expected 1 request:end");
  });
});

/* ------------------------------------------ T7/T9 e2e coverage guards (source-level) */

describe('T7/T9: e2e coverage for the redirect contract and the per-session revoke', () => {
  it('asserts the 3xx → 502 upstream_redirect contract through the mock control endpoint', () => {
    const source = readRepoFile('scripts/e2e.ts');
    expect(source).toContain('upstream_redirect');
    expect(source).toContain('alwaysStatus: 302');
    expect(source).toContain('cooldownUntil');
  });

  it('asserts the per-session revoke error codes and its audit row', () => {
    const source = readRepoFile('scripts/e2e.ts');
    expect(source).toContain('cannot_revoke_current');
    expect(source).toContain('session_not_found');
    expect(source).toContain('settings.session.revoke');
  });
});

/* ------------------------------------------- P2 hermetic e2e/live/screenshots env */

describe('P2: the harnesses pin a deterministic child environment', () => {
  it('pins the documented password, trust-proxy flag and signing secret', () => {
    // `src/index.ts` loads `<cwd>/.env` unconditionally, so an inherited value (or the
    // contributor's `.env` copy) could otherwise change the password the harness types,
    // make `request.ip` attacker-controlled, or make `rotate-secret` answer
    // `409 secret_from_env`.
    expect(E2E_PINNED_ENV).toEqual({
      DASHBOARD_PASSWORD: '123456',
      TRUST_PROXY: 'false',
      ROUTER_SECRET: '',
    });
    expect(LIVE_PINNED_ENV).toEqual(E2E_PINNED_ENV);
    expect(SHOTS_PINNED_ENV).toEqual(E2E_PINNED_ENV);
  });

  it('B-24: sanitizes every documented server env key before pinning or overriding it', () => {
    expect([...DOCUMENTED_SERVER_ENV_KEYS].sort()).toEqual([
      'BODY_LIMIT',
      'DASHBOARD_PASSWORD',
      'DATA_DIR',
      'GATEWAY_CORS_ORIGINS',
      'HOST',
      'LOG_LEVEL',
      'METRICS_TOKEN',
      'NODE_ENV',
      'PORT',
      'PROVIDER_ALLOW_PRIVATE_HOSTS',
      'PUBLIC_URL',
      'ROUTER_SECRET',
      'SESSION_TTL_MS',
      'TRUST_PROXY',
      'WEB_DIST_DIR',
    ]);
    // Hostile inherited values (an exported BODY_LIMIT=128MB or SESSION_TTL_MS=7d also
    // aborts the server boot; PUBLIC_URL flips Secure cookies) must not reach a harness child.
    const hostile: NodeJS.ProcessEnv = {
      ...process.env,
      BODY_LIMIT: '128MB',
      DASHBOARD_PASSWORD: 'hijacked',
      DATA_DIR: '/repo/data',
      GATEWAY_CORS_ORIGINS: 'https://hostile.example',
      HOST: '0.0.0.0',
      LOG_LEVEL: 'trace',
      METRICS_TOKEN: 'leaked-token',
      NODE_ENV: 'production',
      PORT: 'not-a-port',
      PROVIDER_ALLOW_PRIVATE_HOSTS: 'true',
      PUBLIC_URL: 'https://hostile.example',
      ROUTER_SECRET: 'leaked-secret',
      SESSION_TTL_MS: '7d',
      TRUST_PROXY: 'true',
      WEB_DIST_DIR: '/tmp/hostile-web',
      OKR_UNRELATED_INHERITED_VAR: 'kept',
    };
    const sanitized = sanitizeHarnessEnv(hostile);
    for (const key of DOCUMENTED_SERVER_ENV_KEYS) expect(sanitized[key]).toBeUndefined();
    expect(sanitized.OKR_UNRELATED_INHERITED_VAR).toBe('kept');

    const env = harnessChildEnv(
      { PORT: '23456', GATEWAY_CORS_ORIGINS: 'https://app.example', DATA_DIR: '/tmp/run' },
      hostile,
    );
    // Pinned values win over the sanitized base; deliberate per-spawn overrides win last.
    expect(env.DASHBOARD_PASSWORD).toBe('123456');
    expect(env.TRUST_PROXY).toBe('false');
    expect(env.ROUTER_SECRET).toBe('');
    expect(env.PORT).toBe('23456');
    expect(env.DATA_DIR).toBe('/tmp/run');
    expect(env.GATEWAY_CORS_ORIGINS).toBe('https://app.example');
    // Everything the harness did not deliberately set stays unset.
    for (const key of ['PUBLIC_URL', 'SESSION_TTL_MS', 'BODY_LIMIT', 'WEB_DIST_DIR', 'METRICS_TOKEN', 'NODE_ENV']) {
      expect(env[key]).toBeUndefined();
    }
  });

  it('B-24: spawns the e2e server from the throw-away data dir with sanitized env and absolute paths', () => {
    const source = readRepoFile('scripts/e2e.ts');
    expect(source).toContain('harnessChildEnv(');
    // The repository `.env` is read from `cwd`, so the server must not run from the repo.
    expect(source).toContain('cwd: dataDir');
    expect(source).toContain("harnessRepoPath('src/index.ts')");
    expect(source).toContain('harnessTsxImport()');
    expect(source).toContain('WEB_DIST_DIR: HARNESS_WEB_DIST_DIR');
    // Relative argv/`--import tsx` resolution breaks from an isolated cwd.
    expect(source).not.toContain("'--import', 'tsx', 'src/index.ts'");
    for (const script of ['src/index.ts', 'scripts/mock-upstream.ts']) {
      expect(source).toContain(`harnessRepoPath('${script}')`);
    }
    expect(harnessRepoPath('src/index.ts')).toBe(join(HARNESS_REPO_ROOT, 'src', 'index.ts'));
    expect(harnessTsxImport()).toMatch(/^file:\/\/.*tsx.*loader\.mjs$/);
    expect(HARNESS_WEB_DIST_DIR).toBe(join(HARNESS_REPO_ROOT, 'web', 'dist'));
  });

  it('B-24: applies the same isolation in the live check, screenshot harness and dist smoke', () => {
    const live = readRepoFile('scripts/live-check.ts');
    expect(live).toContain('harnessChildEnv(');
    expect(live).toContain("harnessRepoPath('src/index.ts')");
    expect(live).toContain('cwd: dataDir');
    expect(live).toContain('WEB_DIST_DIR: HARNESS_WEB_DIST_DIR');

    // Every child of the screenshot harness is spawned through `startProcess`, so the
    // sanitized+pinned environment is applied once, in that helper.
    const shots = readRepoFile('scripts/screenshots.ts');
    expect(shots).toContain('harnessChildEnv(env)');
    expect(shots).toContain("harnessRepoPath('src/index.ts')");
    expect(shots).toContain("harnessRepoPath('scripts/mock-upstream.ts')");
    expect(shots).toContain('{ cwd: dataDir }');
    const helperAt = shots.indexOf('function startProcess(');
    expect(helperAt).toBeGreaterThanOrEqual(0);
    expect(shots.slice(helperAt, shots.indexOf('stdio:', helperAt))).toContain('harnessChildEnv(env)');

    const smoke = readRepoFile('scripts/smoke-dist.ts');
    expect(smoke).toContain('harnessChildEnv(');
    expect(smoke).toContain('cwd: dataDir');
    expect(smoke).toContain("WEB_DIST_DIR: join(root, 'web', 'dist')");
  });

  it('does not start the e2e harness when the unit suite imports it', () => {
    // The module is imported above for its constants; an import-time `main()` would boot
    // servers and mocks on the fixed e2e ports from inside the unit suite.
    expect(readRepoFile('scripts/e2e.ts')).toContain('const isDirectRun =');
  });
});

/* ------------------------------------------------ P3 e2e check-count floor (pure) */

describe('P3: e2e completeness floor and required check names', () => {
  it('pins a literal floor and stable required check names', () => {
    // Pinned literal, never `results.length`: a floor derived from the run it guards drops
    // with it, which is how `0/0 checks passed` used to exit 0.
    expect(MIN_E2E_CHECKS).toBe(137);
    expect(REQUIRED_E2E_CHECK_NAMES).toEqual([
      'exactly one log row',
      'round-robin distributes',
      'CORS preflight',
      'embeddings surface',
    ]);
  });

  it('accepts a complete, all-passing run', () => {
    const names = REQUIRED_E2E_CHECK_NAMES.map((required) => `${required} (fixture)`);
    expect(e2eCompletenessFailures(names, { total: MIN_E2E_CHECKS, failed: 0 })).toEqual([]);
  });

  it('fails when the run registered fewer checks than the floor', () => {
    const failures = e2eCompletenessFailures(REQUIRED_E2E_CHECK_NAMES, {
      total: MIN_E2E_CHECKS - 1,
      failed: 0,
    });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(`at least ${MIN_E2E_CHECKS}`);
    expect(failures[0]).toContain(`${MIN_E2E_CHECKS - 1} e2e check(s) ran`);
  });

  it('fails when nothing ran instead of reporting a vacuous pass', () => {
    const failures = e2eCompletenessFailures([], { total: 0, failed: 0 });
    // The old summary printed `0/0 checks passed` and exited 0; the empty run must name
    // both the vacuous pass and the missing required checks.
    expect(failures.some((failure) => failure.includes('passed vacuously'))).toBe(true);
    for (const required of REQUIRED_E2E_CHECK_NAMES) {
      expect(failures.join('\n')).toContain(required);
    }
  });

  it('fails and names the required checks that did not run', () => {
    const names = ['CORS preflight', 'embeddings surface'];
    const failures = e2eCompletenessFailures(names, { total: MIN_E2E_CHECKS, failed: 0 });
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('required e2e check(s) did not run');
    expect(failures[0]).toContain('exactly one log row');
    expect(failures[0]).toContain('round-robin distributes');
    expect(failures[0]).not.toContain('CORS preflight');
  });

  it('reports real failures separately from completeness', () => {
    const names = REQUIRED_E2E_CHECK_NAMES.map((required) => `${required} (fixture)`);
    const failures = e2eCompletenessFailures(names, { total: MIN_E2E_CHECKS, failed: 2 });
    expect(failures).toEqual(['2 e2e check(s) failed']);
  });

  it('keeps the floor under the real suite and the summary wired to it', () => {
    const source = readRepoFile('scripts/e2e.ts');
    const registered = [...source.matchAll(/await check\('([^']*)'/g)].map((match) => match[1]!);
    expect(registered.length).toBeGreaterThanOrEqual(MIN_E2E_CHECKS);
    expect(new Set(registered).size).toBe(registered.length);
    expect(source).toContain('e2eCompletenessFailures(');
    // Every required substring must actually occur in a registered check name, otherwise the
    // guard would fail every run (or, worse, be quietly satisfied by a comment).
    for (const required of REQUIRED_E2E_CHECK_NAMES) {
      expect(registered.filter((name) => name.includes(required)), `no e2e check matches "${required}"`).not.toEqual([]);
    }
  });
});

/* ---------------------------------------------------------------- CI workflow */

describe('D-01/D-02/D-14: CI workflow wiring', () => {
  const workflow = (): string => readRepoFile('.github/workflows/ci.yml');

  /**
   * The text of one top-level job. A job body is indented four spaces, so a line with
   * exactly two spaces and a trailing colon starts the next job.
   */
  function jobBlock(text: string, job: string): string {
    const marker = `\n  ${job}:\n`;
    const start = text.indexOf(marker);
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = text.slice(start + marker.length);
    const next = /\n  [a-z][a-z0-9-]*:\n/.exec(rest);
    return next === null ? rest : rest.slice(0, next.index);
  }

  it('never renames the required branch-protection job names', () => {
    const text = workflow();
    for (const name of ['Commit messages', 'Lint & test', 'Windows checks', 'Build & e2e']) {
      expect(text).toContain(`name: ${name}`);
    }
  });

  it('uses --single on an all-zero push fallback instead of linting nothing', () => {
    const text = workflow();
    expect(text).toContain('--single "$HEAD_SHA"');
    // The fallback must never call the linter with no arguments (the empty-range bug).
    expect(text).not.toMatch(/check-commit-messages\.mjs\s*$/m);
  });

  it('B-28: passes the PR body to the commit linter alongside the title', () => {
    const commitJob = jobBlock(workflow(), 'commit-messages');
    // A breaking PR title (`feat!: …`) must be checked against the PR body, because the
    // squash merge writes title + body to `main` verbatim.
    expect(commitJob).toContain('PR_TITLE: ${{ github.event.pull_request.title }}');
    expect(commitJob).toContain('PR_BODY: ${{ github.event.pull_request.body }}');
  });

  it('T1: the dist smoke test lives in scripts/smoke-dist.ts, not inline YAML', () => {
    const source = readRepoFile('scripts/smoke-dist.ts');
    expect(source).toContain("'dist', 'src', 'index.js'");
    expect(source).toContain('DATA_DIR');
    expect(source).toContain('WEB_DIST_DIR');
    expect(source).toContain("'SIGTERM'");
    // The old inline shell (with its own DATA_DIR/curl/kill choreography) is gone.
    expect(workflow()).not.toContain('node dist/src/index.js');
    expect(workflow()).not.toContain('DATA_DIR="$(mktemp -d)"');
  });

  it('T13: the CI gate commands are the verify invocations, not a second stage list', () => {
    const text = workflow();
    const quality = jobBlock(text, 'quality');
    const build = jobBlock(text, 'build-and-e2e');
    expect(quality).toContain('pnpm verify --fast');
    expect(build).toContain('pnpm verify');
    // Adding a stage to `scripts/verify.ts` must be enough: CI must not re-list one.
    for (const stage of VERIFY_STAGES) {
      expect(quality).not.toContain(`pnpm ${stage.script}`);
      expect(build).not.toContain(`pnpm ${stage.script}`);
    }
  });

  it('T3: the required quality job stays a single context on the 22.13 floor with a Node 24 leg', () => {
    const text = workflow();
    const quality = jobBlock(text, 'quality');
    // Branch protection requires the literal "Lint & test" context, so the quality job must
    // not become a matrix (a matrix reports as "Lint & test (<version>)").
    expect(quality).toContain('name: Lint & test');
    expect(quality).not.toContain('strategy:');
    expect(quality).toContain("node-version: '22.13'");
    // The second runtime is a separate, non-required job.
    const node24 = jobBlock(text, 'node-versions');
    expect(node24).toContain('name: Node 24 checks');
    expect(node24).toContain("node-version: '24'");
    expect(text).toContain("NODE_VERSION: '22'");
    expect(jobBlock(text, 'windows')).toContain('node-version: ${{ env.NODE_VERSION }}');
  });

  it('runs both negative self-tests through the verify gate', () => {
    // The self-tests are verify stages, so `pnpm verify --fast` proves them in CI.
    const scripts = planStages(true).map((stage) => stage.script);
    expect(scripts).toContain('self-test:docs');
    expect(scripts).toContain('self-test:commits');
    expect(jobBlock(workflow(), 'quality')).toContain('pnpm verify --fast');
  });

  it('keeps the optional browser UI smoke job behind manual dispatch', () => {
    const ui = jobBlock(workflow(), 'ui-smoke');
    expect(ui).toContain("if: github.event_name == 'workflow_dispatch'");
    expect(ui).toContain('scripts/screenshots.ts --strict');
    expect(ui).toContain('CHROME_PATH: /usr/bin/google-chrome');
  });

  it('T11/T6: runs the host-sensitive gate on windows-latest', () => {
    const job = jobBlock(workflow(), 'windows');
    expect(job).toContain('runs-on: windows-latest');
    for (const command of [
      'pnpm install --frozen-lockfile',
      'pnpm exec tsx scripts/verify.ts --fast',
      'pnpm build',
    ]) {
      expect(job).toContain(command);
    }
  });

  it('T14: the artifact upload cannot mask a build failure and keeps the verify log', () => {
    const build = jobBlock(workflow(), 'build-and-e2e');
    // The success path requires the build output; the failure path only warns, so the real
    // build error is never replaced by an upload failure. (`failure()` is not available in
    // a `with:` expression, so this is two conditional steps rather than one expression.)
    expect(build).toContain('if-no-files-found: error');
    expect(build).toContain('if-no-files-found: warn');
    expect(build).toContain('if: success()');
    expect(build).toContain('if: failure()');
    expect(build).toContain('verify.log');
    expect(build).toContain('set -o pipefail');
    expect(build).toContain('if: always()');
  });

  it('T12: dependabot covers npm and actions with Conventional Commit prefixes', () => {
    const text = readRepoFile('.github/dependabot.yml');
    expect(text).toContain('package-ecosystem: npm');
    expect(text).toContain('package-ecosystem: github-actions');
    // Every dependabot PR title is linted by the required `Commit messages` check.
    expect(text).toContain("prefix: 'chore(deps)'");
    expect(text).toContain('groups:');
  });

  it('T23: private security reporting and issue templates exist', () => {
    const security = readRepoFile('SECURITY.md');
    expect(security).toContain('Report a vulnerability');
    expect(security).toContain('Supported versions');
    expect(readRepoFile('.github/ISSUE_TEMPLATE/bug_report.yml')).toContain('name: Bug report');
    expect(readRepoFile('.github/ISSUE_TEMPLATE/feature_request.yml')).toContain('name: Feature request');
    // Public issue entry points must point at the private channel, not invite reports.
    expect(readRepoFile('.github/ISSUE_TEMPLATE/config.yml')).toContain('security/advisories/new');
  });
});

/* ---------------------------------------------------- AGENTS.md knob table (T9) */

/**
 * Names that only occur inside fixture *source text* in `scripts/checks/check-docs.ts`
 * (`process.env.FIXTURE_*`, the injected `UNDOCUMENTED_FLAG`), not real reads. A new
 * fixture env var must be listed here; parsing TypeScript to tell the two apart has
 * more failure modes than it removes.
 */
const FIXTURE_SOURCE_ENV_NAMES = new Set([
  'FIXTURE_FLAG',
  'FIXTURE_LOG_LEVEL',
  'FIXTURE_PORT',
  'FIXTURE_RETRIES',
  'FIXTURE_SECRET',
  'FIXTURE_WRAPPED',
  'NODE_ENV',
  'TRUST_PROXY',
  'UNDOCUMENTED_FLAG',
]);

/** Every `.ts`/`.mjs` file under `scripts/**`. */
function scriptFiles(dir = join(process.cwd(), 'scripts')): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...scriptFiles(full));
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.mjs'))) files.push(full);
  }
  return files;
}

/** Drops block and line comments so a documented example is not read as a real knob. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');
}

/** Every `process.env.NAME` read under `scripts/**`, fixture source text excluded. */
function collectScriptEnvNames(): Set<string> {
  const names = new Set<string>();
  for (const file of scriptFiles()) {
    const code = stripComments(readFileSync(file, 'utf8'));
    // `[A-Z][A-Z0-9_]*` with a boundary: `process.env.ComSpec` is a shell path, not a knob.
    for (const match of code.matchAll(/process\.env\.([A-Z][A-Z0-9_]*)(?![A-Za-z0-9_])/g)) names.add(match[1]!);
    // T17: the validated helpers take the knob name as a literal (`portFromEnv('E2E_PORT', …)`),
    // so the raw `process.env.NAME` form no longer appears in `scripts/e2e.ts`.
    for (const match of code.matchAll(/(?:portFromEnv|optionalPortFromEnv)\(\s*['"]([A-Z][A-Z0-9_]*)['"]/g)) names.add(match[1]!);
  }
  for (const fixtureName of FIXTURE_SOURCE_ENV_NAMES) names.delete(fixtureName);
  return names;
}

/** Throws when `agentsText` does not list `name` in the knob table. */
function assertKnobsDocumented(agentsText: string, names: Iterable<string>): void {
  for (const name of names) {
    if (!agentsText.includes(`\`${name}\``)) {
      throw new Error(`${name} is read by scripts/** but missing from the AGENTS.md knob table`);
    }
  }
}

/**
 * P5: the build tooling reads knobs too. `web/vite.config.ts` picks the dev/preview proxy
 * target from `OKR_API_TARGET`; when the table only covered `scripts/**` nothing forced the
 * knob to be documented, so it could stay invisible to every operator and contributor.
 */
const BUILD_TOOLING_FILES = ['web/vite.config.ts'];

/** Every `process.env.NAME` read in the files that build or run the project. */
function collectBuildToolingEnvNames(): Set<string> {
  const names = new Set<string>();
  for (const rel of BUILD_TOOLING_FILES) {
    for (const match of stripComments(readRepoFile(rel)).matchAll(/process\.env\.([A-Z][A-Z0-9_]*)(?![A-Za-z0-9_])/g)) {
      names.add(match[1]!);
    }
  }
  return names;
}

describe('T9: the AGENTS.md script-knob table is complete', () => {
  it('documents PR_TITLE and every process.env read under scripts/**', () => {
    const names = new Set([...collectScriptEnvNames(), ...collectBuildToolingEnvNames()]);
    // Pinned so a scanner or comment-stripper regression cannot silently pass an empty set.
    expect([...names].sort()).toEqual([
      'CHROME_PATH',
      'E2E_ALT_PORT',
      'E2E_MOCK_A_PORT',
      'E2E_MOCK_B_PORT',
      'E2E_PORT',
      'E2E_REQUEST_TIMEOUT_MS',
      'E2E_UPSTREAM',
      'E2E_UPSTREAM_KEY',
      'LIVE_KEY',
      'LIVE_MODEL',
      'LIVE_PORT',
      'LIVE_REQUEST_TIMEOUT_MS',
      'LIVE_UPSTREAM',
      'LIVE_VISION_MODEL',
      'MOCK_KEY',
      'MOCK_NAME',
      'MOCK_PORT',
      'OKR_API_TARGET',
      'PR_BODY',
      'PR_TITLE',
    ]);
    assertKnobsDocumented(readRepoFile('AGENTS.md'), names);
  });

  it('flags an undocumented knob in a build-tooling file', () => {
    // The regression this guards: `OKR_API_TARGET` was read by the Vite config and
    // documented nowhere while the table only scanned scripts/**.
    expect(collectBuildToolingEnvNames()).toEqual(new Set(['OKR_API_TARGET']));
    expect(readRepoFile('AGENTS.md')).toContain('`OKR_API_TARGET`');
    expect(() => assertKnobsDocumented('| no knobs here |', collectBuildToolingEnvNames())).toThrow(/OKR_API_TARGET/);
  });

  it('fails when a knob row is removed from a copy of the table', () => {
    const withoutPrTitle = readRepoFile('AGENTS.md').replace(
      /^\| `scripts\/checks\/check-commit-messages\.mjs` \| `PR_TITLE`.*$/m,
      '',
    );
    expect(withoutPrTitle).not.toContain('`PR_TITLE`');
    expect(() => assertKnobsDocumented(withoutPrTitle, collectScriptEnvNames())).toThrow(/PR_TITLE/);
  });
});

/* ----------------------------------------- newline-agnostic source reads (T10) */

describe('T10: source-reading assertions are newline-agnostic', () => {
  it('folds CRLF and CR to LF', () => {
    expect(normalizeEol('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
  });

  it('finds a multi-line snippet in a CRLF copy of the source', () => {
    const normalized = readRepoFile('scripts/e2e.ts');
    const snippet = normalized.split('\n').slice(0, 3).join('\n');
    const root = makeRoot('okr-crlf-');
    writeFixtureFile(root, 'crlf-copy.ts', normalized.replace(/\n/g, '\r\n'));
    const raw = readFileSync(join(root, 'crlf-copy.ts'), 'utf8');
    // The copy really is CRLF, so a raw LF-anchored assertion would fail on it...
    expect(raw).toContain('\r\n');
    expect(raw).not.toContain(snippet);
    // ...and the normalized read every source assertion in this file uses still matches.
    expect(normalizeEol(raw)).toContain(snippet);
    expect(readRepoFile('scripts/e2e.ts')).toContain(snippet);
  });
});
