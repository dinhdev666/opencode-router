/**
 * `pnpm verify` — one local gate that mirrors CI.
 *
 * Runs the same stages as the required GitHub checks in order and stops at the first
 * failure, so a local run and a CI run cannot drift apart silently:
 *
 *   1. typecheck       — server + dashboard + tests/scripts (`pnpm typecheck`)
 *   2. test            — unit suite (`pnpm test`)
 *   3. check:docs      — documentation, route, setting and `.env.example` drift
 *   4. self-test:docs  — the doc/env checkers must still reject bad fixtures
 *   5. self-test:commits — the commit linter must still reject bad messages
 *   6. build           — `dist/` + `web/dist/`
 *   7. test:e2e        — end-to-end acceptance (real server + mock upstreams)
 *
 * `--fast` skips `build` and `test:e2e` for a quick pre-commit loop. The e2e stage binds
 * fixed ports; override them with `E2E_PORT`/`E2E_MOCK_A_PORT`/`E2E_MOCK_B_PORT` when
 * another run is using the defaults.
 *
 * Usage:
 *   pnpm verify
 *   pnpm verify --fast
 *   tsx scripts/verify.ts --list
 */
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface VerifyStage {
  /** npm script name, run through the package manager so it matches CI exactly. */
  script: string;
  /** Human-readable stage label used in the timing lines. */
  label: string;
  /** `true` when `--fast` skips the stage. */
  slow: boolean;
}

export const VERIFY_STAGES: VerifyStage[] = [
  { script: 'typecheck', label: 'typecheck', slow: false },
  { script: 'test', label: 'unit tests', slow: false },
  { script: 'check:docs', label: 'documentation drift', slow: false },
  // CI's `Lint & test` job also runs the checkers' negative self-tests; running them
  // locally too means a broken checker is caught here instead of only in CI.
  { script: 'self-test:docs', label: 'checker self-tests (docs)', slow: false },
  { script: 'self-test:commits', label: 'checker self-tests (commits)', slow: false },
  { script: 'build', label: 'build', slow: true },
  { script: 'test:e2e', label: 'end-to-end acceptance', slow: true },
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

function runStage(stage: VerifyStage): Promise<Omit<StageResult, 'stage'>> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const { command, args } = stageCommand(stage.script);
    const child = spawn(command, args, { stdio: 'inherit', env: process.env });
    child.on('error', (error) => {
      console.error(`\n${stage.label}: could not start pnpm — ${error.message}`);
      resolvePromise({ status: 'failed', durationMs: Date.now() - started });
    });
    child.on('exit', (code, signal) => {
      const status = code === 0 ? 'passed' : 'failed';
      if (signal !== null) console.error(`\n${stage.label}: terminated by ${signal}`);
      resolvePromise({ status, durationMs: Date.now() - started });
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

  const stages = planStages(fast);
  const results: StageResult[] = [];
  console.log(`verify: running ${stages.length} stage(s)${fast ? ' (--fast)' : ''}\n`);

  for (const stage of stages) {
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
