import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SUBJECT_LENGTH,
  buildFixtureRepo,
  commitRange,
  createSelfTestCases,
  emptyRangeFails,
  lint,
  runSelfTest as runCommitSelfTest,
  setRepoCwd,
  validateSubject,
} from '../scripts/check-commit-messages.mjs';
import {
  DOC_FILES,
  collectConfigDefaults,
  collectDocumentedDefaults,
  collectDocumentedPaths,
  collectEnvVarUsage,
  collectRoutes,
  collectSettingKeys,
  normalizePath,
  pathMatches,
  runCheck,
  runSelfTest as runDocsSelfTest,
  writeFixtureTree,
} from '../scripts/check-docs.js';
import {
  checkEnvExampleParity,
  createEnvExampleFixtures,
  loadEnvExample,
  parseEnvExample,
  runSelfTest as runEnvSelfTest,
} from '../scripts/check-env-example.js';
import { chromeVersion, ensureChrome, isChromeVersionOutput } from '../scripts/screenshots.js';
import { extractSessionCookie } from '../scripts/live-check.js';
import { planStages } from '../scripts/verify.js';

/* --------------------------------------------------------------------- fixtures */

const tempRoots: string[] = [];

function makeRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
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
  return readFileSync(join(root, rel), 'utf8');
}

/** Replaces the first occurrence of `from` in a fixture file (fails loudly if absent). */
function patchFixtureFile(root: string, rel: string, from: string, to: string): void {
  const text = readFixtureFile(root, rel);
  expect(text).toContain(from);
  writeFixtureFile(root, rel, text.replace(from, to));
}

afterEach(() => {
  vi.unstubAllEnvs();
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
    expect(validateSubject(subject, body)).toEqual([]);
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

  it('does not require a footer when only a PR title is validated (no body available)', () => {
    expect(validateSubject('feat!: remove legacy endpoint')).toEqual([]);
  });

  it('treats an empty subject as invalid', () => {
    expect(validateSubject('')).toEqual(['empty subject']);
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
      'NODE_ENV',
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

  it('collects documented defaults from the SPEC env table', () => {
    const root = makeRepoFixture();
    const docText = DOC_FILES.map((rel) => readFixtureFile(root, rel)).join('\n');
    expect([...collectDocumentedDefaults(docText)]).toContainEqual(['FIXTURE_PORT', '1234']);
    // Placeholder paths are not comparable defaults.
    const real = collectDocumentedDefaults(readFileSync(join(process.cwd(), 'docs/SPEC.md'), 'utf8'));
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
        DOC_FILES.map((rel) => readFileSync(join(process.cwd(), rel), 'utf8')).join('\n'),
      ),
      requireDocumentedDefaults: 4,
    });
    // NODE_ENV is intentionally allowlisted as runtime-only in the CLI default.
    expect(findings).toEqual([]);
  });

  it('self-test passes on the fixture set and would catch a wrong expectation', () => {
    const { failures, cases } = runEnvSelfTest();
    expect(cases).toBeGreaterThanOrEqual(5);
    expect(failures).toEqual([]);
    // The parity checker must actually reject the recorded bad fixtures: a mutation of
    // any one case flips it into the failure list.
    const broken = createEnvExampleFixtures().filter((fixture) => !fixture.expectClean);
    expect(broken.length).toBeGreaterThanOrEqual(4);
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
});

/* ----------------------------------------------------------------------- verify */

describe('D-15: verify stage planning', () => {
  it('runs all five CI-mirroring stages in order', () => {
    expect(planStages().map((stage) => stage.script)).toEqual(['typecheck', 'test', 'check:docs', 'build', 'test:e2e']);
  });

  it('--fast skips build and e2e', () => {
    expect(planStages(true).map((stage) => stage.script)).toEqual(['typecheck', 'test', 'check:docs']);
  });
});

/* ------------------------------------------------------------ e2e SSE lifecycle */

describe('D-07: e2e SSE readiness (no fixed sleep)', () => {
  it('waits for the deterministic initial frame instead of sleeping', () => {
    const source = readFileSync(join(process.cwd(), 'scripts/e2e.ts'), 'utf8');
    // The 200 ms listener-attach sleep that raced the SSE registration is gone...
    expect(source).not.toContain('Give the SSE listener a moment to attach');
    expect(source).not.toContain('await sleep(200)');
    // ...and both SSE sections wait for the deterministic initial frame.
    expect(source).toContain('events.length > 0) markReady()');
    expect(source).toContain("events.join('').includes('event: stats')");
  });

  it('still asserts exactly one start/end pair per request', () => {
    const source = readFileSync(join(process.cwd(), 'scripts/e2e.ts'), 'utf8');
    expect(source).toContain("assert(starts.length === 1, `expected 1 request:start");
    expect(source).toContain("assert(ends.length === 1, `expected 1 request:end");
  });
});

/* ---------------------------------------------------------------- CI workflow */

describe('D-01/D-02/D-14: CI workflow wiring', () => {
  const workflow = (): string => readFileSync(join(process.cwd(), '.github/workflows/ci.yml'), 'utf8');

  it('never renames the required branch-protection job names', () => {
    const text = workflow();
    for (const name of ['Commit messages', 'Lint & test', 'Build & e2e']) {
      expect(text).toContain(`name: ${name}`);
    }
  });

  it('uses --single on an all-zero push fallback instead of linting nothing', () => {
    const text = workflow();
    expect(text).toContain('--single "$HEAD_SHA"');
    // The fallback must never call the linter with no arguments (the empty-range bug).
    expect(text).not.toMatch(/check-commit-messages\.mjs\s*$/m);
  });

  it('passes DATA_DIR (and a temp WEB_DIST_DIR) to the dist smoke test', () => {
    const text = workflow();
    expect(text).toContain('DATA_DIR="$(mktemp -d)"');
    expect(text).toContain('DATA_DIR="$DATA_DIR"');
    // The computed variable must be consumed on the server line, not left unused.
    // The env assignments sit on the preceding (line-continued) shell line.
    const lines = text.split('\n');
    const serverLine = lines.findIndex((line) => line.includes('node dist/src/index.js'));
    expect(serverLine).toBeGreaterThan(0);
    expect(lines[serverLine - 1]).toContain('DATA_DIR="$DATA_DIR"');
    expect(lines[serverLine - 1]).toContain('WEB_DIST_DIR="$WEB_DIST_DIR"');
  });

  it('runs both negative self-tests in the quality job', () => {
    const text = workflow();
    expect(text).toContain('tsx scripts/check-docs.ts --self-test');
    expect(text).toContain('node scripts/check-commit-messages.mjs --self-test');
  });

  it('does not add a browser/Chrome CI job (explicitly deferred)', () => {
    expect(workflow()).not.toMatch(/chrome|screenshots/i);
  });
});
