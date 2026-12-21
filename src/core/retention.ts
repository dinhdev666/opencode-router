/**
 * Log retention scheduling: request logs (and audit rows) are swept once at boot and
 * then every local midnight, so a long-running server never keeps more history than the
 * configured windows. Defaults are minimal (3 days of request logs; audit keeps its own
 * 90-day default).
 */
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from './context.js';
import { pruneLogs } from './seed.js';

/** Milliseconds from `now` until the next local 00:00 (at least 1ms). */
export function msUntilNextLocalMidnight(now: number): number {
  const next = new Date(now);
  // `setHours` works in local time, so the schedule follows the host timezone and the
  // wall clock stays at 00:00 across daylight-saving changes.
  next.setHours(24, 0, 0, 0);
  return Math.max(1, next.getTime() - now);
}

/** Outcome of the post-sweep `PRAGMA wal_checkpoint(TRUNCATE)`. */
type WalCheckpointOutcome =
  /** The WAL was fully checkpointed and truncated. */
  | 'truncated'
  /** A reader/writer kept the checkpoint from completing; the WAL stays as it was. */
  | 'busy'
  /** The context has no database handle (unit fixtures); nothing to do. */
  | 'skipped'
  /** The pragma itself failed (for example a locked database); reported, never thrown. */
  | 'failed';

export interface WalCheckpointResult {
  outcome: WalCheckpointOutcome;
  /** Frames in the WAL when the checkpoint started, `null` when it could not run. */
  walFrames: number | null;
  /** Frames moved back into the database file, `null` when it could not run. */
  checkpointedFrames: number | null;
}

const frameCount = (value: unknown): number | null => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/**
 * A19: a sweep deletes rows but leaves the freed pages spread across the WAL, so the
 * `-wal` file and the main file only shrank at close. `wal_checkpoint(TRUNCATE)` moves
 * the WAL back into the database and truncates it.
 *
 * It must run OUTSIDE `Repo.transaction()`: a checkpoint cannot finish while this
 * connection holds an open write transaction. It is also strictly best-effort — a busy
 * reader must never turn the retention sweep into a crash — so every failure is caught.
 */
export function checkpointWal(ctx: AppContext): WalCheckpointResult {
  const db = (ctx.db as { db?: DatabaseSync } | undefined)?.db;
  if (!db) return { outcome: 'skipped', walFrames: null, checkpointedFrames: null };
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | Record<string, unknown>
      | undefined;
    const busy = Number(row?.busy ?? 0);
    return {
      outcome: busy === 0 ? 'truncated' : 'busy',
      walFrames: frameCount(row?.log),
      checkpointedFrames: frameCount(row?.checkpointed),
    };
  } catch (error) {
    ctx.logger?.warn?.({ err: error }, 'wal checkpoint failed');
    return { outcome: 'failed', walFrames: null, checkpointedFrames: null };
  }
}

/**
 * Runs one retention sweep followed by a WAL checkpoint. Never throws: a failing sweep
 * must not stop the process or the schedule, so the error is reported through the
 * server logger. Returns the number of removed `request_logs` rows.
 */
export function sweepRetention(ctx: AppContext): number {
  let removed: number;
  try {
    removed = pruneLogs(ctx);
  } catch (error) {
    ctx.logger?.warn?.({ err: error }, 'log pruning failed');
    return 0;
  }
  try {
    const db = (ctx.db as { db?: DatabaseSync } | undefined)?.db;
    db?.exec('PRAGMA optimize');
  } catch (error) {
    ctx.logger?.warn?.({ err: error }, 'sqlite optimize failed');
  }
  const checkpoint = checkpointWal(ctx);
  ctx.logger?.info?.(
    { removed, walCheckpoint: checkpoint.outcome, walFrames: checkpoint.walFrames },
    'retention sweep complete',
  );
  return removed;
}

export interface RetentionSweeperOptions {
  /** Test seam: observes each sweep (the real timer is exercised with fake timers). */
  onSweep?: (removed: number) => void;
}

/**
 * Schedules the retention sweep for the next local midnight and re-arms after every run
 * (recomputing the delay, so a DST shift cannot drift it). Returns a stop function.
 */
export function startRetentionSweeper(ctx: AppContext, options: RetentionSweeperOptions = {}): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const run = (): void => {
    if (stopped) return;
    const removed = sweepRetention(ctx);
    options.onSweep?.(removed);
    if (stopped) return;
    timer = setTimeout(run, msUntilNextLocalMidnight(Date.now()));
    timer.unref?.();
  };

  timer = setTimeout(run, msUntilNextLocalMidnight(Date.now()));
  timer.unref?.();
  return (): void => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
