/**
 * `/admin/api/bootstrap`, `/admin/api/stats`, `/admin/api/activity` and the
 * `/admin/api/events` SSE feed.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import { getActiveRequests } from '../core/context.js';
import { formatSseJson } from '../util/sse.js';
import {
  ADMIN_VERSION,
  asInt,
  buildHealth,
  queryOf,
  sanitizeSettings,
  settingTimestamp,
  activeKeyCount,
} from './util.js';
import { SETTING_MODELS_SYNC_PROVIDER_ID, SETTING_MODELS_SYNCED_AT } from './sync.js';

interface WindowConfig {
  windowMs: number;
  bucketMs: number;
}

export const STATS_WINDOWS: Record<string, WindowConfig> = {
  '1h': { windowMs: 3_600_000, bucketMs: 60_000 },
  '6h': { windowMs: 21_600_000, bucketMs: 300_000 },
  '24h': { windowMs: 86_400_000, bucketMs: 600_000 },
  '7d': { windowMs: 604_800_000, bucketMs: 3_600_000 },
  '30d': { windowMs: 2_592_000_000, bucketMs: 21_600_000 },
};

function windowFrom(request: FastifyRequest): { key: string; config: WindowConfig } {
  const requested = (queryOf(request).window as string | undefined) ?? '1h';
  if (Object.prototype.hasOwnProperty.call(STATS_WINDOWS, requested)) {
    return { key: requested, config: STATS_WINDOWS[requested]! };
  }
  return { key: '1h', config: STATS_WINDOWS['1h']! };
}

export function statsHeartbeat(ctx: AppContext): Record<string, number> {
  const since = Date.now() - 60_000;
  const requests = ctx.repo.listLogs({ since, limit: 1 }).total;
  const errors = ctx.repo.listLogs({ since, limit: 1, ok: false }).total;
  return {
    activeRequests: getActiveRequests(),
    requestsLast60s: requests,
    errorsLast60s: errors,
    ts: Date.now(),
  };
}

export function registerStatsRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.get('/bootstrap', async () => {
    const providers = ctx.repo.listProviders();
    const enabledProviders = providers.filter((provider) => provider.enabled);
    const models = ctx.repo.listModels();
    const keys = ctx.repo.listApiKeys();
    const keysActive = activeKeyCount(ctx);
    const modelsEnabled = ctx.repo.enabledModelIds().length;
    return {
      version: ADMIN_VERSION,
      uptimeMs: Date.now() - ctx.startedAt,
      startedAt: ctx.startedAt,
      gatewayReady: enabledProviders.length > 0 && modelsEnabled > 0 && keysActive > 0,
      hasProviders: enabledProviders.length > 0,
      hasApiKeys: keysActive > 0,
      hasModels: modelsEnabled > 0,
      providerCount: providers.length,
      modelCount: models.length,
      keyCount: keys.length,
      syncedAt: settingTimestamp(ctx, SETTING_MODELS_SYNCED_AT),
      syncProviderId: ctx.repo.getSetting(SETTING_MODELS_SYNC_PROVIDER_ID),
      activeRequests: getActiveRequests(),
      settings: sanitizeSettings(ctx.repo.allSettings()).settings,
    };
  });

  scope.get('/stats', async (request) => {
    const { key, config } = windowFrom(request);
    const overview = ctx.repo.statsOverview(config.windowMs, config.bucketMs, getActiveRequests());
    return { ...overview, health: buildHealth(ctx), window: key };
  });

  scope.get('/activity', async (request) => {
    const requested = asInt(queryOf(request).limit) ?? 20;
    const limit = Math.min(Math.max(requested, 1), 100);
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

    const auditItems = ctx.repo
      .listAudit(limit * 2)
      .filter((item) => item.action.startsWith('provider.'))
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
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    raw.flushHeaders?.();

    const send = (event: string, payload: unknown): void => {
      try {
        raw.write(formatSseJson(event, payload));
      } catch {
        /* client went away; cleanup runs on close */
      }
    };

    send('stats', statsHeartbeat(ctx));
    const offStart = ctx.events.onRequestStart((event) => send('request:start', event));
    const offEnd = ctx.events.onRequestEnd((event) => send('request:end', event));
    const offProvider = ctx.events.onProvider((event) => send('provider:update', event));
    const heartbeat = setInterval(() => send('stats', statsHeartbeat(ctx)), 5_000);
    heartbeat.unref();

    let closed = false;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      offStart();
      offEnd();
      offProvider();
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
