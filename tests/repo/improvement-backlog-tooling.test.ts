import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isStrictSemver } from '../../scripts/checks/strict-semver.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

function runLinter(args: string[]): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    [resolve(ROOT, 'scripts/checks/check-commit-messages.mjs'), ...args],
    { cwd: ROOT, encoding: 'utf8' },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe('BUG-01 commit linter positional PR title option injection', () => {
  it('lint a title shaped like --self-test instead of running the self-test', () => {
    const result = runLinter(['not-a-sha', 'also-not-a-sha', '--self-test']);
    expect(result.status).toBe(1);
    expect(result.output).not.toContain('commit-message self-test passed');
    expect(result.output).toMatch(/Unable to read commits|Conventional Commits check failed/);
  });
});

describe('BUG-43 strict release semver', () => {
  it('accepts stable/prerelease versions and rejects malformed identifiers', () => {
    expect(isStrictSemver('1.2.3')).toBe(true);
    expect(isStrictSemver('1.2.3-rc.1')).toBe(true);
    expect(isStrictSemver('1.2.3-rc..1')).toBe(false);
    expect(isStrictSemver('1.2.3-01')).toBe(false);
    expect(isStrictSemver('1.2.3+build')).toBe(false);
  });
});
