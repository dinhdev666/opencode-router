/**
 * Shared guardrails for the enforcement checkers' negative self-tests.
 *
 * Both checkers must reject bad fixtures, prove an inverted expectation fails, reject an
 * unknown `--self-test-invert` name, and refuse to pass when the registered fixture list
 * is empty, truncated or missing names. The fixture bodies stay in each checker; only
 * these registration/expectation/reporting mechanics live here.
 */

export interface SelfTestCase {
  name: string;
}

export function isSelfTestInvocation(argv: readonly string[] = process.argv): boolean {
  return argv.includes('--self-test') || argv.includes('--self-test-invert');
}

export function invertCaseFromArgv(argv: readonly string[] = process.argv): string | undefined {
  const index = argv.indexOf('--self-test-invert');
  return index >= 0 ? (argv[index + 1] ?? '') : undefined;
}

/** Why a fixture list is unable to fail the checker (empty, too small, missing names). */
export function selfTestRegistrationFailures(
  fixtures: readonly SelfTestCase[],
  policy: { minimum: number; expectedNames: readonly string[] },
): string[] {
  const failures: string[] = [];
  if (fixtures.length < policy.minimum) {
    failures.push(
      fixtures.length === 0
        ? `no fixtures were registered; the self-test would pass vacuously (expected at least ${policy.minimum})`
        : `only ${fixtures.length} fixture(s) registered; at least ${policy.minimum} are required or the self-test passes vacuously`,
    );
  }
  const missing = policy.expectedNames.filter((name) => !fixtures.some((fixture) => fixture.name === name));
  if (missing.length > 0) failures.push(`expected case(s) did not run: ${missing.join(', ')}`);
  return failures;
}

/** Returns the rejection for an unknown invert-case name, or null when the name is valid. */
export function unknownInvertFailure(fixtures: readonly SelfTestCase[], invertCase: string | undefined): string | null {
  if (invertCase === undefined || fixtures.some((fixture) => fixture.name === invertCase)) return null;
  return `unknown --self-test-invert fixture "${invertCase}"; valid fixture(s): ${fixtures
    .map((fixture) => fixture.name)
    .join(', ')}`;
}

/**
 * Compares one fixture's result with its (possibly inverted) expectation. `actualDetail`
 * is what the docs checker prints for a failed fixture; the env checker only says `drift`.
 */
export function expectationFailure(input: {
  name: string;
  expectedClean: boolean;
  clean: boolean;
  invertCase: string | undefined;
  actualDetail?: string;
}): string | null {
  if (input.clean === input.expectedClean) return null;
  const actual = input.clean ? 'no drift' : (input.actualDetail ?? 'drift');
  const suffix = input.invertCase === input.name ? ' [inverted expectation]' : '';
  return `${input.name}: expected ${input.expectedClean ? 'no drift' : 'drift'}, got ${actual}${suffix}`;
}

/** A registered fixture that never reached the loop is a silent gap, not a pass. */
export function skippedCaseFailures(fixtures: readonly SelfTestCase[], executed: ReadonlySet<string>): string[] {
  const skipped = fixtures.filter((fixture) => !executed.has(fixture.name)).map((fixture) => fixture.name);
  return skipped.length > 0 ? [`registered case(s) did not run: ${skipped.join(', ')}`] : [];
}

/** Prints the self-test result and sets the exit code on failure. */
export function reportSelfTest(label: string, result: { failures: readonly string[]; cases: number }): void {
  for (const failure of result.failures) console.error(`FAIL  ${failure}`);
  if (result.failures.length === 0) {
    console.log(`${label} self-test passed (${result.cases} fixture(s)).`);
    return;
  }
  console.error(`${label} self-test failed: ${result.failures.length} of ${result.cases} fixture(s) behaved unexpectedly.`);
  process.exitCode = 1;
}