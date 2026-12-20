/**
 * `/admin/api/bootstrap`, `/admin/api/stats`, `/admin/api/activity` and the
 * `/admin/api/events` SSE feed.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import { getActiveRequests } from '../core/context.js';
import {
  SETTING_MODELS_SYNC_PROVIDER_ID,
  SETTING_MODELS_SYNCED_AT,
  type StatsOverview,
} from '../db/repos.js';
import type { SessionRow } from '../types.js';
import { formatSseJson } from '../util/sse.js';
import {
  ADMIN_VERSION,
  buildHealth,
  fail,
  queryInt,
  queryOf,
  rejectRepeatedQuery,
  sanitizeSettings,
  settingTimestamp,
  activeKeyCount,
} from './util.js';
import { buildDiagnosticsAsync } from './diagnostics.js';

interface WindowConfig {
  windowMs: number;
  bucketMs: number;
}

const STATS_WINDOWS: Record<string, WindowConfig> = {
  '1h': { windowMs: 3_600_000, bucketMs: 60_000 },
  '6h': { windowMs: 21_600_000, bucketMs: 300_000 },
  '24h': { windowMs: 86_400_000, bucketMs: 600_000 },
  '7d': { windowMs: 604_800_000, bucketMs: 3_600_000 },
  '30d': { windowMs: 2_592_000_000, bucketMs: 21_600_000 },
};

/**
 * The dashboard polls `/stats` every 5 s while SSE clients get a 5 s heartbeat;
 * `statsOverview` sorts every latency row in the window, so a 2 s TTL keeps that
 * scan off the hot path without making the KPI cards visibly stale.
 */
const STATS_CACHE_TTL_MS = 2_000;

const statsCache = new Map<string, { at: number; overview: StatsOverview }>();

/** Test/ops helper: force the next `/stats` call to hit the database. */
export function clearStatsCache(): void {
  statsCache.clear();
}

/** How long to wait for a `drain` before treating the SSE client as stuck. */
const DRAIN_TIMEOUT_MS = 15_000;
/** AD-10: concurrent `/events` streams one process serves before answering 503. */
export const MAX_EVENTS_STREAMS = 32;
/** AD-10: heartbeat cadence; also the session revalidation cadence. */
export const EVENTS_HEARTBEAT_MS = 5_000;

/** A10: the trailing window every heartbeat reports on. */
const HEARTBEAT_WINDOW_MS = 60_000;
/** A10: a memo shorter than the 5 s tick still collapses every client on that tick. */
const HEARTBEAT_MEMO_TTL_MS = 1_000;

let heartbeatMemo: { windowMs: number; at: number; counts: { requests: number; errors: number } } | null = null;

let openEventStreams = 0;

/** Test/ops helper: forget the concurrent-stream counter. */
export function resetEventStreams(): void {
  openEventStreams = 0;
}

export function activeEventStreamCount(): number {
  return openEventStreams;
}

/** AD-10: reserve one of the bounded SSE slots; false means the cap is reached. */
export function acquireEventStream(): boolean {
  if (openEventStreams >= MAX_EVENTS_STREAMS) return false;
  openEventStreams += 1;
  return true;
}

export function releaseEventStream(): void {
  openEventStreams = Math.max(0, openEventStreams - 1);
}

/**
 * AD-10: a stream is authorized at connect time only, so a revoked session or a
 * `rotate-secret` (which deletes every session) used to keep streaming. Re-check
 * the row + expiry on every heartbeat.
 */
export function eventStreamAuthorized(ctx: AppContext, session: SessionRow | null | undefined): boolean {
  if (!session) return false;
  if (session.expiresAt <= Date.now()) return false;
  return ctx.repo.getSession(session.id) !== null;
}
/** Per-client cap on frames buffered while `drain` is pending. */
const EVENTS_QUEUE_LIMIT = 256;

function cachedOverview(ctx: AppContext, key: string, config: WindowConfig, activeRequests: number): StatsOverview {
  const now = Date.now();
  const cached = statsCache.get(key);
  if (cached && now - cached.at < STATS_CACHE_TTL_MS) return cached.overview;
  const overview = ctx.repo.statsOverview(config.windowMs, config.bucketMs, activeRequests);
  statsCache.set(key, { at: now, overview });
  return overview;
}

function windowFrom(request: FastifyRequest): { key: string; config: WindowConfig } {
  // O04: `?window=6h&window=1h` used to fall back to the default window silently.
  rejectRepeatedQuery(request, ['window']);
  const requested = queryOf(request).window;
  if (requested === undefined) return { key: '1h', config: STATS_WINDOWS['1h']! };
  // B-17: an unknown window is a client error instead of silently returning `1h`.
  if (typeof requested === 'string' && Object.prototype.hasOwnProperty.call(STATS_WINDOWS, requested)) {
    return { key: requested, config: STATS_WINDOWS[requested]! };
  }
  fail(400, 'invalid_request', `window must be one of ${Object.keys(STATS_WINDOWS).join(', ')}`);
}

export function statsHeartbeat(ctx: AppContext): Record<string, number> {
  const counts = heartbeatCounts(ctx, HEARTBEAT_WINDOW_MS, Date.now());
  return {
    activeRequests: getActiveRequests(),
    requestsLast60s: counts.requests,
    errorsLast60s: counts.errors,
    ts: Date.now(),
  };
}

/**
 * A10: every SSE client runs its heartbeat on the same 5 s tick, so one shared memo
 * turns up to 32 identical count queries per tick into a single `recentCounts` call.
 */
function heartbeatCounts(ctx: AppContext, windowMs: number, now: number): { requests: number; errors: number } {
  const cached = heartbeatMemo;
  if (cached && cached.windowMs === windowMs && now - cached.at < HEARTBEAT_MEMO_TTL_MS) {
    return cached.counts;
  }
  const counts = ctx.repo.recentCounts(windowMs);
  heartbeatMemo = { windowMs, at: now, counts };
  return counts;
}

/**
 * A10: a mutation that changes the trailing window (clear/prune/import) must not leave
 * a heartbeat showing the pre-mutation numbers for up to a second.
 */
export function clearHeartbeatMemo(): void {
  heartbeatMemo = null;
}

export function registerStatsRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/bootstrap', async () => {
    const providers = ctx.repo.listProviders();
    const enabledProviders = providers.filter((provider) => provider.enabled);
    const keysActive = activeKeyCount(ctx);
    const modelsEnabled = ctx.repo.countEnabledModels();
    // A9: counting must not materialize the catalog (`listModels` JSON-parses every
    // row) — the counts are the only thing this endpoint needs.
    const modelCount = ctx.repo.countModels();
    const keyCount = ctx.repo.countApiKeys();
    return {
      version: ADMIN_VERSION,
      uptimeMs: Date.now() - ctx.startedAt,
      startedAt: ctx.startedAt,
      gatewayReady: enabledProviders.length > 0 && modelsEnabled > 0 && keysActive > 0,
      hasProviders: enabledProviders.length > 0,
      hasApiKeys: keysActive > 0,
      hasModels: modelsEnabled > 0,
      providerCount: providers.length,
      modelCount,
      keyCount,
      syncedAt: settingTimestamp(ctx, SETTING_MODELS_SYNCED_AT),
      syncProviderId: ctx.repo.getSetting(SETTING_MODELS_SYNC_PROVIDER_ID) || null,
      activeRequests: getActiveRequests(),
      settings: sanitizeSettings(ctx.repo.allSettings()).settings,
    };
  });

  // AD-18: single self-check endpoint for operators; session-protected, `limit`-free.
  scope.get('/diagnostics', async () => buildDiagnosticsAsync(ctx));

  scope.get('/stats', async (request) => {
    const { key, config } = windowFrom(request);
    // AD-14: one snapshot of the live counter feeds both the body and `health`, so a
    // cached aggregate can never disagree with the live field inside one response.
    const activeRequests = getActiveRequests();
    const overview = cachedOverview(ctx, key, config, activeRequests);
    // `overview` already carries requestsLast60s/errorsLast60s from statsOverview.
    return { ...overview, activeRequests, health: buildHealth(ctx, activeRequests), window: key };
  });

  scope.get('/activity', async (request) => {
    // AD-22: reject junk/out-of-range limits like `/logs` does (documented 1..500)
    // instead of silently clamping them.
    const query = queryOf(request);
    const limit = query.limit === undefined ? 20 : queryInt(query.limit, 'limit', 1, 500);
    const now = Date.now();

    const logItems = ctx.repo.listLogs({ limit }).rows.map((row) => ({
      id: row.id,
      type: 'request' as const,
      ts: row.ts,
      title: `${row.surface} ${row.model ?? 'unknown model'}`,
      status: row.status,
      ok: row.ok,
      model: row.model,
      providerName: row.providerName,
      keyName: row.keyName,
      latencyMs: row.latencyMs,
      totalTokens: row.totalTokens,
      errorCode: row.errorCode,
      errorMessage: row.errorMessage,
      stream: row.stream,
    }));

    // A18: push the `provider.` prefix into SQL instead of loading `limit * 2` audit
    // rows and discarding most of them in JS.
    const auditItems = ctx.repo
      .listAuditByActionPrefix('provider', limit)
      .map((item) => ({
        id: item.id,
        type: 'provider' as const,
        ts: item.ts,
        title: item.action,
        status: null,
        ok: true,
        model: null,
        providerName: item.target,
        keyName: null,
        latencyMs: null,
        totalTokens: 0,
        errorCode: null,
        errorMessage: item.detail,
        stream: false,
      }));

    const providerStateItems = ctx.repo
      .listProviders()
      .filter((provider) => provider.lastCheckedAt !== null && provider.lastCheckedAt > now - 7 * 24 * 60 * 60 * 1000)
      .map((provider) => ({
        id: `provider:${provider.id}:${provider.lastCheckedAt}`,
        type: 'provider' as const,
        ts: provider.lastCheckedAt ?? 0,
        title: `provider ${provider.status}`,
        status: provider.status,
        ok: provider.status === 'ok',
        model: null,
        providerName: provider.name,
        keyName: null,
        latencyMs: provider.lastLatencyMs,
        totalTokens: 0,
        errorCode: provider.status === 'ok' ? null : 'provider_error',
        errorMessage: provider.lastError,
        stream: false,
      }));

    const items = [...logItems, ...auditItems, ...providerStateItems]
      .sort((a, b) => b.ts - a.ts)
      .slice(0, limit);
    return { items };
  });

  scope.get('/events', async (request, reply) => {
    // AD-10: bound the number of concurrent streams before hijacking the reply.
    if (!acquireEventStream()) {
      await reply.status(503).send({
        error: { message: `Too many concurrent event streams (max ${MAX_EVENTS_STREAMS})`, code: 'too_many_streams' },
      });
      return;
    }

    reply.hijack();
    const raw = reply.raw;
    const session = request.adminSession ?? null;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    raw.flushHeaders?.();

    // Backpressure: `raw.write()` returning false means the kernel buffer is full
    // (slow dashboard tab). Keep a bounded per-client queue and resume on `drain`
    // instead of buffering the whole feed in memory.
    const queue: string[] = [];
    let draining = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    let failures = 0;
    let heartbeatFailures = 0;
    let closed = false;
    // Declared before the first `send()`: a throwing `raw.write` calls `cleanup`,
    // and a `const`/unassigned binding there used to be a TDZ TypeError.
    let cleanup: () => void = () => {};

    const flushQueue = (): void => {
      draining = false;
      while (!closed && queue.length > 0) {
        // `write()` returning false only signals backpressure: the frame was accepted
        // into the socket buffer. Keep draining from the next queue head, but stay in
        // the draining state and re-arm the listener, so frames that arrive before the
        // socket drains queue up instead of jumping ahead of the ones still waiting.
        const frame = queue.shift()!;
        if (!writeNow(frame)) {
          if (!closed) pauseForDrain();
          return;
        }
      }
    };

    const onDrain = (): void => {
      if (closed) return;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
      failures = 0;
      flushQueue();
    };

    const pauseForDrain = (): void => {
      draining = true;
      raw.once('drain', onDrain);
      if (drainTimer) clearTimeout(drainTimer);
      drainTimer = setTimeout(() => {
        drainTimer = null;
        failures += 1;
        if (failures >= 3) {
          cleanup();
          return;
        }
        // The client is not reading: drop what we queued so memory stays bounded. The
        // pending `drain` listener is removed with the queue it belonged to, or the next
        // flush cycle would end up with two handlers for one event.
        raw.off('drain', onDrain);
        queue.length = 0;
        draining = false;
      }, DRAIN_TIMEOUT_MS);
      drainTimer.unref?.();
    };

    const writeNow = (frame: string): boolean => {
      try {
        return raw.write(frame);
      } catch {
        cleanup();
        return false;
      }
    };

    const send = (event: string, payload: unknown): void => {
      if (closed) return;
      const frame = formatSseJson(event, payload);
      if (draining) {
        if (queue.length >= EVENTS_QUEUE_LIMIT) queue.shift();
        queue.push(frame);
        return;
      }
      if (!writeNow(frame)) pauseForDrain();
    };

    send('stats', statsHeartbeat(ctx));
    const offStart = ctx.events.onRequestStart((event) => send('request:start', event));
    const offEnd = ctx.events.onRequestEnd((event) => send('request:end', event));
    const offProvider = ctx.events.onProvider((event) => send('provider:update', event));
    const heartbeat = setInterval(() => {
      if (!eventStreamAuthorized(ctx, session)) {
        cleanup();
        return;
      }
      // G4: an exception thrown out of a timer callback is an uncaught exception and
      // kills the process. A failing database is exactly how a heartbeat throws, so
      // close this one stream after three consecutive failures instead.
      try {
        send('stats', statsHeartbeat(ctx));
        heartbeatFailures = 0;
      } catch (error) {
        heartbeatFailures += 1;
        ctx.logger?.warn?.({ err: error, failures: heartbeatFailures }, 'events heartbeat failed');
        if (heartbeatFailures >= 3) cleanup();
      }
    }, EVENTS_HEARTBEAT_MS);
    heartbeat.unref();

    cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      if (drainTimer) clearTimeout(drainTimer);
      raw.off('drain', onDrain);
      offStart();
      offEnd();
      offProvider();
      releaseEventStream();
      try {
        raw.end();
      } catch {
        /* already closed */
      }
    };
    request.raw.on('close', cleanup);
    request.raw.on('error', cleanup);
  });
}
