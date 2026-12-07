/**
 * `pnpm verify` — one local gate that mirrors CI.
 *
 * Runs the same stages as the required GitHub checks in order and stops at the first
 * failure, so a local run and a CI run cannot drift apart silently:
 *
 *   1. typecheck        — server + dashboard + tests/scripts (`pnpm typecheck`)
 *   2. test             — unit suite (`pnpm test`)
 *   3. check:docs       — documentation, route, setting and `.env.example` drift
 *   4. check:env-example — the same parity check as a standalone entry point
 *   5. self-test:docs   — the doc/env checkers must still reject bad fixtures
 *   6. self-test:commits — the commit linter must still reject bad messages
 *   7. lint:commits     — Conventional Commits for the branch (SKIPs without origin/main)
 *   8. build            — `dist/` + `web/dist/`
 *   9. smoke            — boots `node dist/src/index.js` (SKIPs when there is no build)
 *  10. test:e2e         — end-to-end acceptance (real server + mock upstreams)
 *
 * CI calls these same stages (`pnpm verify --fast` in `Lint & test`, `pnpm verify` in
 * `Build & e2e`) instead of repeating the command list in YAML, so the two cannot drift.
 *
 * `--fast` skips `build` and `test:e2e` for a quick pre-commit loop; the `smoke` stage
 * still runs but prints SKIP while `dist/` is absent. The e2e stage binds fixed ports;
 * override them with `E2E_PORT`/`E2E_MOCK_A_PORT`/`E2E_MOCK_B_PORT` when another run is
 * using the defaults.
 *
 * Every stage has a budget mirroring the CI `timeout-minutes`; a wedged stage is killed
 * with a clear message instead of hanging the gate. `SIGINT`/`SIGTERM` are forwarded to
 * the running child so Ctrl-C does not leave stray e2e servers on the fixed ports.
 *
 * Usage:
 *   pnpm verify
 *   pnpm verify --fast
 *   tsx scripts/verify.ts --list
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface VerifyStage {
  /** npm script name, run through the package manager so it matches CI exactly. */
  script: string;
  /** Human-readable stage label used in the timing lines. */
  label: string;
  /** `true` when `--fast` skips the stage. */
  slow: boolean;
  /** Wall-clock budget; mirrors the CI job `timeout-minutes`. */
  timeoutMs: number;
}

/** Grace period between the `SIGTERM` sent on a stage timeout and a `SIGKILL`. */
export const STAGE_KILL_GRACE_MS = 5_000;

export const VERIFY_STAGES: VerifyStage[] = [
  { script: 'typecheck', label: 'typecheck', slow: false, timeoutMs: 5 * 60_000 },
  { script: 'test', label: 'unit tests', slow: false, timeoutMs: 15 * 60_000 },
  { script: 'check:docs', label: 'documentation drift', slow: false, timeoutMs: 3 * 60_000 },
  { script: 'check:env-example', label: 'env template parity', slow: false, timeoutMs: 3 * 60_000 },
  // CI's `Lint & test` job also runs the checkers' negative self-tests; running them
  // locally too means a broken checker is caught here instead of only in CI.
  { script: 'self-test:docs', label: 'checker self-tests (docs)', slow: false, timeoutMs: 3 * 60_000 },
  { script: 'self-test:commits', label: 'checker self-tests (commits)', slow: false, timeoutMs: 5 * 60_000 },
  // The commit linter itself is a required CI check (`Commit messages`); the wrapper
  // prints an explicit SKIP when the checkout has no `origin/main` ref.
  { script: 'lint:commits', label: 'commit-message lint', slow: false, timeoutMs: 3 * 60_000 },
  { script: 'build', label: 'build', slow: true, timeoutMs: 15 * 60_000 },
  // Proves the compiled entry point actually runs. Fast, so it stays in `--fast`; it
  // prints SKIP (exit 0) when `dist/` is absent, so no build is not a failure.
  { script: 'smoke', label: 'dist boot smoke', slow: false, timeoutMs: 3 * 60_000 },
  { script: 'test:e2e', label: 'end-to-end acceptance', slow: true, timeoutMs: 25 * 60_000 },
];

/** Stages a run with the given flags would execute, in order. */
export function planStages(fast = false): VerifyStage[] {
  return VERIFY_STAGES.filter((stage) => !fast || !stage.slow);
}

export interface StageResult {
  stage: VerifyStage;
  status: 'passed' | 'failed' | 'skipped';
  durationMs: number;
}

export interface StageCommand {
  command: string;
  args: string[];
}

/**
 * The command that runs one npm script the same way CI does.
 *
 * On Windows Node cannot spawn the `pnpm` shim (`spawn('pnpm', …)` → `ENOENT`),
 * `spawn('pnpm.cmd', …, { shell: false })` throws `EINVAL` on Node 22+ and `shell: true`
 * emits `DEP0190`, so the plan goes through `cmd.exe /d /s /c pnpm run …` instead.
 * `platform`/`comspec` are parameters so the unit tests can assert both plans on any host.
 */
export function stageCommand(
  script: string,
  platform: string = process.platform,
  comspec?: string,
): StageCommand {
  if (platform === 'win32') {
    const shell = comspec === undefined ? process.env.ComSpec : comspec;
    return {
      command: shell !== undefined && shell.trim().length > 0 ? shell : 'cmd.exe',
      args: ['/d', '/s', '/c', 'pnpm', 'run', script],
    };
  }
  return { command: 'pnpm', args: ['run', script] };
}

/** Child of the running stage, so `SIGINT`/`SIGTERM` can be forwarded to it (T21). */
let activeChild: ChildProcess | null = null;

function runStage(stage: VerifyStage): Promise<Omit<StageResult, 'stage'>> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const { command, args } = stageCommand(stage.script);
    const child = spawn(command, args, { stdio: 'inherit', env: process.env });
    activeChild = child;
    let settled = false;
    let timedOut = false;
    let forceTimer: NodeJS.Timeout | null = null;

    const settle = (status: 'passed' | 'failed'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceTimer !== null) clearTimeout(forceTimer);
      if (activeChild === child) activeChild = null;
      resolvePromise({ status, durationMs: Date.now() - started });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      console.error(
        `\n${stage.label}: exceeded its ${Math.round(stage.timeoutMs / 1000)}s budget; terminating \`pnpm run ${stage.script}\``,
      );
      child.kill('SIGTERM');
      forceTimer = setTimeout(() => {
        child.kill('SIGKILL');
        settle('failed');
      }, STAGE_KILL_GRACE_MS);
    }, stage.timeoutMs);

    child.on('error', (error) => {
      console.error(`\n${stage.label}: could not start pnpm — ${error.message}`);
      settle('failed');
    });
    child.on('exit', (code, signal) => {
      if (signal !== null) console.error(`\n${stage.label}: terminated by ${signal}`);
      settle(code === 0 && !timedOut ? 'passed' : 'failed');
    });
  });
}

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const fast = args.includes('--fast');
  if (args.includes('--list')) {
    for (const stage of planStages(fast)) console.log(`${stage.label} (pnpm ${stage.script})`);
    return;
  }

  // Forward Ctrl-C / a CI cancellation to the running child: killing `verify.ts` alone
  // used to leave an e2e server holding the fixed ports, which then failed the next run.
  let cancelled = false;
  const forward = (signal: NodeJS.Signals): void => {
    cancelled = true;
    process.exitCode = 1;
    if (activeChild !== null && activeChild.exitCode === null) activeChild.kill(signal);
  };
  process.once('SIGINT', () => forward('SIGINT'));
  process.once('SIGTERM', () => forward('SIGTERM'));

  const stages = planStages(fast);
  const results: StageResult[] = [];
  console.log(`verify: running ${stages.length} stage(s)${fast ? ' (--fast)' : ''}\n`);

  for (const stage of stages) {
    if (cancelled) break;
    console.log(`\n=== ${stage.label} — pnpm ${stage.script} ===`);
    const result = await runStage(stage);
    results.push({ stage, ...result });
    console.log(`--- ${stage.label}: ${result.status} in ${formatSeconds(result.durationMs)}`);
    if (result.status !== 'passed') {
      console.log('\nverify summary:');
      results.forEach((entry, index) => {
        console.log(`  ${index + 1}. ${entry.stage.label} — ${entry.status} (${formatSeconds(entry.durationMs)})`);
      });
      console.log(`\nFAILED at stage ${results.length} of ${stages.length} (${stage.label}). Fix it and re-run \`pnpm verify\`.`);
      process.exitCode = 1;
      return;
    }
  }

  if (cancelled) {
    console.log('\nverify cancelled; the running stage was terminated.');
    process.exitCode = 1;
    return;
  }

  console.log('\nverify summary:');
  for (const [index, entry] of results.entries()) {
    console.log(`  ${index + 1}. ${entry.stage.label} — passed (${formatSeconds(entry.durationMs)})`);
  }
  console.log(`\nAll ${results.length} stage(s) passed.`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error('verify crashed:', error);
    process.exitCode = 1;
  });
}
