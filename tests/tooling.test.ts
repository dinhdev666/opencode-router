import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SUBJECT_LENGTH,
  commitRange,
  emptyRangeFails,
  validateSubject,
} from '../scripts/check-commit-messages.mjs';
import { normalizePath } from '../scripts/check-docs.js';
import { ensureChrome } from '../scripts/screenshots.js';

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

describe('commit-message range handling', () => {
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
});

describe('doc checker path normalization', () => {
  it('normalizes params and wildcards so code and docs compare equal', () => {
    expect(normalizePath('/v1/models/:id')).toBe('/v1/models/:p');
    expect(normalizePath('/v1/models/*')).toBe('/v1/models/:p');
    expect(normalizePath('/v1/models*')).toBe('/v1/models/:p');
    expect(normalizePath('/admin/api/providers/:id/test')).toBe('/admin/api/providers/:p/test');
    expect(normalizePath('/admin/api/logs?limit=10')).toBe('/admin/api/logs');
    expect(normalizePath('/')).toBe('/');
    expect(normalizePath('/dashboard/')).toBe('/dashboard');
  });
});

describe('screenshots harness Chrome guard', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('skips a missing Chrome without --strict (exit 0 stays possible)', async () => {
    vi.stubEnv('CHROME_PATH', '');
    await expect(ensureChrome('/nonexistent/chrome-binary', false)).resolves.toBe('skip');
  });

  it('fails a missing Chrome with --strict', async () => {
    vi.stubEnv('CHROME_PATH', '');
    await expect(ensureChrome('/nonexistent/chrome-binary', true)).rejects.toThrow(/--strict/);
  });

  it('accepts an existing binary', async () => {
    vi.stubEnv('CHROME_PATH', '');
    await expect(ensureChrome(process.execPath, false)).resolves.toBe('ok');
  });
});