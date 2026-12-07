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
 * with a clear message instead of hanging the gate. Each stage is spawned as the leader of
 * its own process group and `SIGINT`/`SIGTERM` are sent to that whole group, so Ctrl-C
 * cannot leave stray e2e servers/mocks on the fixed ports; a group that is still alive
 * after the grace period is escalated to `SIGKILL`, and the gate waits until the group is
 * gone before it reports (B2).
 *
 * Usage:
 *   pnpm verify
 *   pnpm verify --fast
 *   tsx scripts/verify.ts --list
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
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

/** How long the gate waits for a terminated stage's process group to disappear (B2). */
export const STAGE_TREE_GONE_TIMEOUT_MS = 5_000;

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

/**
 * B2: the spawn options for one stage. On POSIX the stage becomes the leader of its own
 * process group (`detached` → `setsid`), so a signal sent to `-pid` reaches the `pnpm`
 * child *and* the `tsx`/`node` grandchildren that hold the fixed e2e ports. Windows has no
 * process groups; `killStageTree` walks the tree with `taskkill /t` there instead.
 */
export function stageSpawnOptions(platform: string = process.platform): SpawnOptions {
  return { stdio: 'inherit', env: process.env, detached: platform !== 'win32' };
}

/**
 * B2: sends `signal` to the whole stage tree. POSIX targets the process group (`-pid`) so
 * no e2e/mock grandchild survives the signal; Windows uses `taskkill /t /f`.
 */
export function killStageTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
  platform: string = process.platform,
): void {
  if (child.pid === undefined) return;
  if (platform === 'win32') {
    // Windows cannot signal a POSIX-style group; `/t` walks the tree and `/f` is the only
    // reliable way to stop console children that ignore a graceful request.
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
    killer.on('error', () => undefined);
    return;
  }
  try {
    process.kill(-child.pid, signal);
    return;
  } catch (error) {
    // ESRCH means the group already exited; anything else (e.g. EPERM) falls back to the
    // group leader so a signal is still delivered.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      try {
        child.kill(signal);
      } catch {
        // The leader is gone too; nothing left to signal.
      }
    }
  }
}

/** B2: true while any member of the stage's process group is still alive. */
export function stageTreeAlive(pid: number, platform: string = process.platform): boolean {
  // `taskkill /t /f` reports nothing synchronously, so Windows has no group probe.
  if (platform === 'win32') return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** B2: polls until the stage's process group is gone; `false` means it survived. */
export async function waitForStageTreeGone(
  pid: number,
  timeoutMs: number = STAGE_TREE_GONE_TIMEOUT_MS,
  platform: string = process.platform,
): Promise<boolean> {
  if (platform === 'win32') return true;
  const deadline = Date.now() + timeoutMs;
  while (stageTreeAlive(pid, platform)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolvePoll) => setTimeout(resolvePoll, 25));
  }
  return true;
}

/** Terminator of the running stage; sends a signal to the group and arms the SIGKILL escalation. */
let activeTerminate: ((signal: NodeJS.Signals) => void) | null = null;

/**
 * B2: signals the running stage's process group, exactly like the `SIGINT`/`SIGTERM`
 * handler. Exported so the tests can drive the real forwarding path.
 * Returns `false` when no stage is running.
 */
export function terminateActiveStage(signal: NodeJS.Signals): boolean {
  if (activeTerminate === null) return false;
  activeTerminate(signal);
  return true;
}

/** Test seams for `runStage`; production callers pass none of them. */
export interface StageRunOptions {
  /** Overrides the `pnpm run <script>` command. */
  command?: StageCommand;
  /** Called with the spawned child before it is awaited. */
  onSpawn?: (child: ChildProcess) => void;
  /** Grace before the group `SIGKILL`; defaults to `STAGE_KILL_GRACE_MS`. */
  graceMs?: number;
  /** How long to wait for the group to disappear; defaults to `STAGE_TREE_GONE_TIMEOUT_MS`. */
  treeGoneTimeoutMs?: number;
}

/** Runs one stage in its own process group and reports its result. */
export function runStage(
  stage: VerifyStage,
  options: StageRunOptions = {},
): Promise<Omit<StageResult, 'stage'>> {
  const started = Date.now();
  const graceMs = options.graceMs ?? STAGE_KILL_GRACE_MS;
  const treeGoneTimeoutMs = options.treeGoneTimeoutMs ?? STAGE_TREE_GONE_TIMEOUT_MS;
  return new Promise((resolvePromise) => {
    const { command, args } = options.command ?? stageCommand(stage.script);
    const child = spawn(command, args, stageSpawnOptions());
    options.onSpawn?.(child);
    let settled = false;
    let timedOut = false;
    let forwardedSignal: NodeJS.Signals | null = null;
    let forceTimer: NodeJS.Timeout | null = null;
    // Last-resort timer: even a child that ignores SIGKILL must not hang the gate forever.
    let giveUpTimer: NodeJS.Timeout | null = null;

    /** B2: signal the group, then escalate to `SIGKILL` if it is still alive after the grace. */
    const terminate = (signal: NodeJS.Signals): void => {
      if (settled) return;
      if (signal === 'SIGKILL') {
        killStageTree(child, 'SIGKILL');
        return;
      }
      forwardedSignal ??= signal;
      killStageTree(child, signal);
      if (forceTimer === null) {
        forceTimer = setTimeout(() => {
          if (settled) return;
          console.error(
            `\n${stage.label}: still alive ${Math.round(graceMs / 1000)}s after ${signal}; sending SIGKILL to its process group`,
          );
          killStageTree(child, 'SIGKILL');
          giveUpTimer = setTimeout(() => {
            if (settled) return;
            console.error(`\n${stage.label}: did not exit after SIGKILL; giving up on its process group`);
            settle('failed');
          }, graceMs);
        }, graceMs);
      }
    };
    activeTerminate = terminate;

    const settle = (status: 'passed' | 'failed'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (forceTimer !== null) clearTimeout(forceTimer);
      if (giveUpTimer !== null) clearTimeout(giveUpTimer);
      if (activeTerminate === terminate) activeTerminate = null;
      const pid = child.pid;
      // B2: after a forwarded/timeout kill the gate must not report while a grandchild
      // still holds a fixed port, so wait for the whole process group to disappear.
      if (pid === undefined || forwardedSignal === null) {
        resolvePromise({ status, durationMs: Date.now() - started });
        return;
      }
      void waitForStageTreeGone(pid, treeGoneTimeoutMs).then((gone) => {
        if (!gone) {
          console.error(
            `\n${stage.label}: process group ${pid} survived SIGKILL; its children may still hold ports`,
          );
        }
        resolvePromise({ status: gone ? status : 'failed', durationMs: Date.now() - started });
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      console.error(
        `\n${stage.label}: exceeded its ${Math.round(stage.timeoutMs / 1000)}s budget; terminating \`pnpm run ${stage.script}\``,
      );
      terminate('SIGTERM');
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

  // Forward Ctrl-C / a CI cancellation to the running stage's whole process group: killing
  // `verify.ts` alone used to leave the e2e server and mocks holding the fixed ports.
  let cancelled = false;
  const forward = (signal: NodeJS.Signals): void => {
    cancelled = true;
    process.exitCode = 1;
    // `runStage` awaits the group's disappearance before it resolves, so the gate only
    // reports once no grandchild can still hold a port (B2).
    terminateActiveStage(signal);
  };
  // Not `once`: a second Ctrl-C must still reach the group instead of killing the gate and
  // orphaning the stage tree.
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));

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
