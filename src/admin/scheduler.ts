/**
 * Background maintenance for the admin layer.
 *
 * - syncs every enabled provider's models on the `model_sync_interval_ms` cadence
 *   (default three hours) when `auto_sync_models` is enabled — automatic sync is off by
 *   default, so the scheduler stays idle until the operator turns it on (AD-17);
 * - probes providers whose cooldown expired and clears it when they answer again
 *   (FEAT-02), so a rate-limited provider is not skipped until the next sync. A
 *   cursor rotates over the cooling candidates so a large tail is not starved;
 * - purges expired dashboard sessions every 10 minutes.
 *
 * All timers are `unref()`ed and every callback is wrapped so nothing throws
 * out of an interval. The returned function stops the scheduler cleanly.
 */
import type { AppContext } from '../core/context.js';
import { DEFAULT_MODEL_SYNC_INTERVAL_MS } from '../core/seed.js';

/** Settings are stored as strings; this numeric form feeds the getInt fallbacks. */
const DEFAULT_SYNC_INTERVAL_MS = Number(DEFAULT_MODEL_SYNC_INTERVAL_MS);
import { probeAndRecord, syncAllEnabledProviders } from './sync.js';

const MIN_SYNC_INTERVAL_MS = 30_000;
const TICK_MS = 30_000;
const SESSION_PURGE_MS = 10 * 60 * 1000;
const INITIAL_SYNC_DELAY_MS = 5_000;
/** Recovery probes are cheap; cap how many run per tick so a big catalog stays calm. */
const COOLDOWN_PROBES_PER_TICK = 3;
/** A recovery probe only needs to prove the provider answers `GET /models`. */
const COOLDOWN_PROBE_TIMEOUT_MS = 5_000;
/**
 * A2: a *failed* recovery probe must not be retried on the next 30 s tick. Passing
 * `cooldownMs: 0` pinned `cooldown_until` to "now", so a permanently dead provider was
 * network-probed forever. `recordProviderFailure` keeps the longer of the two deadlines,
 * so a five-minute floor here can only extend, never shorten, an existing cooldown.
 */
const COOLDOWN_PROBE_RETRY_MS = 5 * 60 * 1000;

export interface SchedulerStatus {
  running: boolean;
  lastSyncAt: number | null;
  lastSyncError: string | null;
  /** Milliseconds until the next scheduled sync, or null when it is not scheduled. */
  nextSyncInMs: number | null;
  lastRecoveryAt: number | null;
}

/**
 * AD-18: `/admin/api/diagnostics` reports what the scheduler last did. The state is
 * process-wide (one scheduler per process) and reset by every `startScheduler`.
 */
let runtime: {
  running: boolean;
  startedAt: number;
  lastSyncAt: number | null;
  lastSyncError: string | null;
  lastRecoveryAt: number | null;
} = { running: false, startedAt: 0, lastSyncAt: null, lastSyncError: null, lastRecoveryAt: null };

/** Test/ops helper: forget the observed scheduler state. */
export function resetSchedulerStatus(): void {
  runtime = { running: false, startedAt: 0, lastSyncAt: null, lastSyncError: null, lastRecoveryAt: null };
}

export function getSchedulerStatus(ctx: AppContext): SchedulerStatus {
  const configured = ctx.repo.getInt('model_sync_interval_ms', DEFAULT_SYNC_INTERVAL_MS);
  const intervalMs = Math.max(MIN_SYNC_INTERVAL_MS, Number.isFinite(configured) ? configured : DEFAULT_SYNC_INTERVAL_MS);
  const autoSync = ctx.repo.getBool('auto_sync_models');
  let nextSyncInMs: number | null = null;
  if (runtime.running && autoSync) {
    // Before the first sync the initial delay is the next attempt; afterwards the
    // regular interval counts from the last successful/attempted sync.
    const base = runtime.lastSyncAt ?? runtime.startedAt;
    const nextAt = base + (runtime.lastSyncAt === null ? INITIAL_SYNC_DELAY_MS : intervalMs);
    nextSyncInMs = Math.max(0, nextAt - Date.now());
  }
  return {
    running: runtime.running,
    lastSyncAt: runtime.lastSyncAt,
    lastSyncError: runtime.lastSyncError,
    nextSyncInMs,
    lastRecoveryAt: runtime.lastRecoveryAt,
  };
}

export function startScheduler(ctx: AppContext): () => void {
  let stopped = false;
  let syncing = false;
  let recovering = false;
  let lastSyncAt = 0;
  /**
   * AD-19: round-robin cursor over the cooling candidates. Providers probed in the
   * current round are remembered by id, so the tail is reached on the next tick and
   * no provider is probed twice while another has not been tried yet.
   */
  let probedThisRound = new Set<string>();

  runtime = { running: true, startedAt: Date.now(), lastSyncAt: null, lastSyncError: null, lastRecoveryAt: null };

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
      const configured = ctx.repo.getInt('model_sync_interval_ms', DEFAULT_SYNC_INTERVAL_MS);
      const intervalMs = Math.max(MIN_SYNC_INTERVAL_MS, Number.isFinite(configured) ? configured : DEFAULT_SYNC_INTERVAL_MS);
      const now = Date.now();
      if (now - lastSyncAt < intervalMs) return;
      if (ctx.repo.listProviders().every((provider) => !provider.enabled)) return;
      syncing = true;
      lastSyncAt = now;
      runtime.lastSyncAt = now;
      // AD-17: sync every enabled provider, not just the first one in the list.
      const result = await syncAllEnabledProviders(ctx);
      // B-30: `syncAllEnabledProviders` resolves even when every provider failed, so a
      // blanket null here made diagnostics report a healthy scheduler after total
      // upstream failure. Surface the per-provider (client-safe) failure messages.
      const failed = result.providers.filter((outcome) => !outcome.ok);
      runtime.lastSyncError =
        failed.length === 0
          ? null
          : failed
              .map(
                (outcome) =>
                  `${outcome.providerName}: ${outcome.error ?? outcome.warning ?? 'sync failed'}`,
              )
              .join('; ')
              .slice(0, 1_000);
      log('info', 'auto-synced provider models', {
        providers: result.providers.length,
        failed: failed.length,
        added: result.added,
        updated: result.updated,
        removed: result.removed,
        total: result.total,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      runtime.lastSyncError = message;
      log('warn', 'scheduled model sync failed', { error: message });
    } finally {
      syncing = false;
    }
  };

  /**
   * FEAT-02: a provider whose cooldown has expired is unreachable from the gateway.
   * Probe it directly and clear the cooldown on success so traffic returns without
   * waiting for a model sync.
   */
  const maybeRecoverCooldowns = async (): Promise<void> => {
    if (stopped || recovering) return;
    try {
      const now = Date.now();
      // A3: the gate is the deadline, not the status string. `recordProviderFailure`
      // stores `status='error'` for network/timeout/408/409/425/3xx failures even though
      // they carry a live cooldown, so a status filter never probed those back.
      const cooled = ctx.repo
        .listProviders()
        .filter(
          (provider) => provider.enabled && provider.cooldownUntil !== null && provider.cooldownUntil <= now,
        );
      if (cooled.length === 0) {
        probedThisRound.clear();
        return;
      }
      // Skip candidates already probed in this round; start a new round once every
      // current candidate has had a turn.
      const remaining = cooled.filter((provider) => !probedThisRound.has(provider.id));
      if (remaining.length === 0) {
        probedThisRound.clear();
      }
      const batch = (remaining.length === 0 ? cooled : remaining).slice(0, COOLDOWN_PROBES_PER_TICK);
      for (const provider of batch) probedThisRound.add(provider.id);
      recovering = true;
      for (const provider of batch) {
        if (stopped) return;
        try {
          // A2: keep the monotonic cooldown meaningful on failure — at least five
          // minutes, or the operator's longer `provider_cooldown_ms`.
          const configured = ctx.repo.getInt('provider_cooldown_ms', 60_000);
          const cooldownMs = Math.max(
            COOLDOWN_PROBE_RETRY_MS,
            Number.isFinite(configured) ? configured : 60_000,
          );
          const probe = await probeAndRecord(ctx, provider, {
            cooldownMs,
            timeoutMs: COOLDOWN_PROBE_TIMEOUT_MS,
            log: (detail) => log('warn', 'cooldown recovery probe failed', { providerId: provider.id, detail }),
          });
          if (probe.ok) {
            // B13: conditional clear — the probe awaited a network round-trip, so a real
            // client failure may have written a fresh cooldown in the meantime. Only a row
            // this call actually cleared may emit an `ok` transition.
            if (!ctx.repo.clearLapsedProviderCooldown(provider.id)) continue;
            ctx.events.emitProvider({
              providerId: provider.id,
              state: 'ok',
              status: probe.status,
              message: null,
              ts: Date.now(),
            });
            runtime.lastRecoveryAt = Date.now();
            log('info', 'provider recovered from cooldown', { providerId: provider.id, latencyMs: probe.latencyMs });
          }
        } catch (error) {
          // One unroutable row (SSRF guard, driver error) must not abort the sweep.
          log('warn', 'cooldown recovery probe failed', {
            providerId: provider.id,
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } catch (error) {
      log('warn', 'cooldown recovery sweep failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      recovering = false;
    }
  };

  const syncTimer = setInterval(() => {
    void maybeSync();
    void maybeRecoverCooldowns();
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
    void maybeRecoverCooldowns();
  }, INITIAL_SYNC_DELAY_MS);
  initialTimer.unref();

  return () => {
    if (stopped) return;
    stopped = true;
    runtime.running = false;
    clearInterval(syncTimer);
    clearInterval(purgeTimer);
    clearTimeout(initialTimer);
  };
}
