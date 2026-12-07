/**
 * Log retention scheduling: request logs (and audit rows) are swept once at boot and
 * then every local midnight, so a long-running server never keeps more history than the
 * configured windows. Defaults are minimal (3 days of request logs; audit keeps its own
 * 90-day default).
 */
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

/**
 * Runs one retention sweep. Never throws: a failing sweep must not stop the process or
 * the schedule, so the error is reported through the server logger.
 */
export function sweepRetention(ctx: AppContext): number {
  try {
    return pruneLogs(ctx);
  } catch (error) {
    ctx.logger?.warn?.({ err: error }, 'log pruning failed');
    return 0;
  }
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
