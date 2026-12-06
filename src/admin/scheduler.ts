/**
 * Background maintenance for the admin layer.
 *
 * - syncs provider models on the `model_sync_interval_ms` cadence when
 *   `auto_sync_models` is enabled and an enabled provider exists;
 * - purges expired dashboard sessions every 10 minutes.
 *
 * All timers are `unref()`ed and every callback is wrapped so nothing throws
 * out of an interval. The returned function stops the scheduler cleanly.
 */
import type { AppContext } from '../core/context.js';
import { syncProviderModels } from './sync.js';

const MIN_SYNC_INTERVAL_MS = 30_000;
const TICK_MS = 30_000;
const SESSION_PURGE_MS = 10 * 60 * 1000;
const INITIAL_SYNC_DELAY_MS = 5_000;

export function startScheduler(ctx: AppContext): () => void {
  let stopped = false;
  let syncing = false;
  let lastSyncAt = 0;

  const log = (level: 'info' | 'warn', message: string, extra?: Record<string, unknown>): void => {
    try {
      if (level === 'info') ctx.logger?.info?.(extra ?? {}, message);
      else ctx.logger?.warn?.(extra ?? {}, message);
    } catch {
      /* logger is best-effort */
    }
  };

  const maybeSync = async (): Promise<void> => {
    if (stopped || syncing) return;
    try {
      if (!ctx.repo.getBool('auto_sync_models')) return;
      const configured = ctx.repo.getInt('model_sync_interval_ms', 300_000);
      const intervalMs = Math.max(MIN_SYNC_INTERVAL_MS, Number.isFinite(configured) ? configured : 300_000);
      const now = Date.now();
      if (now - lastSyncAt < intervalMs) return;
      const provider = ctx.repo.listProviders().find((candidate) => candidate.enabled);
      if (!provider) return;
      syncing = true;
      lastSyncAt = now;
      const result = await syncProviderModels(ctx, provider);
      log('info', 'auto-synced provider models', {
        providerId: result.providerId,
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        total: result.total,
        latencyMs: result.latencyMs,
      });
    } catch (error) {
      log('warn', 'scheduled model sync failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      syncing = false;
    }
  };

  const syncTimer = setInterval(() => {
    void maybeSync();
  }, TICK_MS);
  syncTimer.unref();

  const purgeTimer = setInterval(() => {
    if (stopped) return;
    try {
      ctx.repo.purgeExpiredSessions();
    } catch (error) {
      log('warn', 'session purge failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, SESSION_PURGE_MS);
  purgeTimer.unref();

  const initialTimer = setTimeout(() => {
    void maybeSync();
  }, INITIAL_SYNC_DELAY_MS);
  initialTimer.unref();

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(syncTimer);
    clearInterval(purgeTimer);
    clearTimeout(initialTimer);
  };
}