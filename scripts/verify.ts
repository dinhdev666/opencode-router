/**
 * `pnpm verify` — one local gate that mirrors CI.
 *
 * Runs the same stages as the required GitHub checks in order and stops at the first
 * failure, so a local run and a CI run cannot drift apart silently:
 *
 *   1. typecheck  — server + dashboard + tests/scripts (`pnpm typecheck`)
 *   2. test       — unit suite (`pnpm test`)
 *   3. check:docs — documentation, route, setting and `.env.example` drift
 *   4. build      — `dist/` + `web/dist/`
 *   5. test:e2e   — end-to-end acceptance (real server + mock upstreams)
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

function runStage(stage: VerifyStage): Promise<Omit<StageResult, 'stage'>> {
  const started = Date.now();
  return new Promise((resolvePromise) => {
    const child = spawn('pnpm', ['run', stage.script], { stdio: 'inherit', env: process.env });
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
