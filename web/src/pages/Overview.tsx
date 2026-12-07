import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowUpRight,
  CircleAlert,
  Cpu,
  Gauge,
  Hash,
  KeyRound,
  Layers,
  RefreshCw,
  Server,
  Timer,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import { PageHeader, SectionCard } from '../components/ui/Card';
import { KpiCard } from '../components/KpiCard';
import { AreaChart } from '../components/charts/AreaChart';
import { Donut } from '../components/charts/Donut';
import { Bars, RankedBars } from '../components/charts/Bars';
import { IconButton } from '../components/ui/Button';
import { HttpStatusPill, Pill, ProviderStatusPill, StatusDot } from '../components/ui/Badge';
import { EmptyState, ErrorNote, SkeletonTable } from '../components/ui/Feedback';
import { SegmentedControl } from '../components/ui/misc';
import { SetupBanner } from '../components/SetupBanner';
import { useReadiness, useRealtimeState } from '../lib/readiness';
import { useDocumentTitle, useNow, useResource } from '../lib/hooks';
import { api } from '../lib/api';
import { isSuccessRatePlaceholder, successRateValue } from '../lib/stats-view';
import { DEFAULT_LOG_FILTERS, logsHref, type LogFilters } from '../lib/log-filter';
import {
  formatCompact,
  formatCountdown,
  formatDuration,
  formatNumber,
  formatPercent,
  formatRelative,
  formatTokens,
  surfaceLabel,
} from '../lib/format';
import type { ActivityItem, RequestLog, StatsSeriesPoint, StatsWindow } from '../lib/types';
import { STATS_WINDOWS } from '../lib/types';

const WINDOW_LABELS: Record<StatsWindow, string> = {
  '1h': '1h',
  '6h': '6h',
  '24h': '24h',
  '7d': '7d',
  '30d': '30d',
};

/** Server bucket width per window (mirrors STATS_WINDOWS in src/admin/stats.ts). */
const WINDOW_BUCKET_MS: Record<StatsWindow, number> = {
  '1h': 60_000,
  '6h': 300_000,
  '24h': 600_000,
  '7d': 3_600_000,
  '30d': 21_600_000,
};

function activityLabel(item: ActivityItem): string {
  return item.title;
}

/**
 * WEB-19: cross-page drill-down. The link uses the same filter serialiser the Logs URL
 * owns, so "model X had 400 errors" becomes one click instead of a dead end.
 */
function logsLink(patch: Partial<LogFilters>): string {
  return logsHref({ ...DEFAULT_LOG_FILTERS, ...patch, liveTail: false });
}

function feedBuckets(feed: RequestLog[], bucketMs: number): StatsSeriesPoint[] {
  if (feed.length === 0) return [];
  const buckets = new Map<number, { requests: number; errors: number; tokens: number }>();
  for (const log of feed) {
    const key = Math.floor(log.ts / bucketMs) * bucketMs;
    const bucket = buckets.get(key) ?? { requests: 0, errors: 0, tokens: 0 };
    bucket.requests += 1;
    if (!log.ok) bucket.errors += 1;
    bucket.tokens += log.totalTokens;
    buckets.set(key, bucket);
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, value]) => ({ t, requests: value.requests, errors: value.errors, tokens: value.tokens }));
}

/** Merges the server-side series with live SSE observations for the newest bucket. */
function mergeSeries(series: StatsSeriesPoint[], feed: RequestLog[]): StatsSeriesPoint[] {
  if (series.length === 0) return feedBuckets(feed, 5_000);
  const lastStart = series[series.length - 1]!.t;
  const recent = feed.filter((log) => log.ts >= lastStart);
  if (recent.length === 0) return series;
  const liveRequests = recent.length;
  const liveErrors = recent.filter((log) => !log.ok).length;
  return series.map((point) =>
    point.t === lastStart
      ? { ...point, requests: Math.max(point.requests, liveRequests), errors: Math.max(point.errors, liveErrors) }
      : point,
  );
}

export function OverviewPage(): ReactNode {
  useDocumentTitle('Overview · OpenCode Router');
  const { bootstrap } = useReadiness();
  const realtime = useRealtimeState();
  const [windowKey, setWindowKey] = useState<StatsWindow>('24h');

  const statsResource = useResource((signal) => api.stats(windowKey, signal), [windowKey], { pollMs: 5000 });
  // `/activity` is only a fallback for the feed: while SSE is healthy the poll is dead
  // weight, and it costs two full log scans per tick server-side.
  const activityResource = useResource((signal) => api.activity(12, signal), [], {
    pollMs: realtime.mode === 'sse' ? 0 : 15_000,
  });

  // W3: a window switch leaves the previous payload in place until the new one lands.
  // Rendering it would re-bucket that series at the new window's width and print the old
  // totals under the new label, so a stale payload is treated as absent for the whole page.
  const statsStale = statsResource.stale;
  const stats = statsStale ? null : statsResource.data;
  const series = stats?.series ?? [];
  const chartPoints = useMemo(() => mergeSeries(series, realtime.feed), [series, realtime.feed]);
  const kpiSpark = useMemo(() => series.map((point) => point.requests), [series]);
  const tokenSpark = useMemo(() => series.map((point) => point.tokens), [series]);
  const errorSpark = useMemo(() => series.map((point) => point.errors), [series]);

  const activeRequests = realtime.stats?.activeRequests ?? stats?.activeRequests ?? bootstrap?.activeRequests ?? 0;
  const totals = stats?.totals;
  const requestsLast60s = realtime.stats?.requestsLast60s;

  const surfaceSlices = useMemo(
    () => (stats?.bySurface ?? []).map((entry) => ({ label: surfaceLabel(entry.surface), value: entry.requests })),
    [stats?.bySurface],
  );

  const statusBars = useMemo(
    () =>
      (stats?.byStatus ?? []).slice(0, 6).map((entry) => ({
        label: String(entry.status),
        value: entry.requests,
        tone:
          entry.status >= 500
            ? ('err' as const)
            : entry.status >= 400
              ? ('warn' as const)
              : entry.status >= 200 && entry.status < 300
                ? ('ok' as const)
                : ('accent' as const),
        hint: `${entry.requests} responses with HTTP ${entry.status}`,
      })),
    [stats?.byStatus],
  );

  const healthProviders = stats?.health.providers ?? [];
  // W3: the chart may only be drawn once the series belongs to the selected window, so a
  // stale response keeps the skeleton instead of re-labelling the previous window.
  const loading = statsStale || (statsResource.loading && !stats);
  const topModels = stats?.byModel ?? [];
  const maxModelRequests = Math.max(1, ...topModels.map((entry) => entry.requests));
  // C-03: unknown (in flight) and empty windows both resolve to `null`, so the card
  // renders '—' instead of a favourable default such as a fake 100 %.
  const successLoading = statsResource.loading || statsStale;
  const successRate = successRateValue(totals, { loading: successLoading });
  const successPlaceholder = isSuccessRatePlaceholder(totals, { loading: successLoading });

  const providerBars = useMemo(
    () =>
      (stats?.byProvider ?? []).map((entry) => ({
        label: entry.providerName || entry.providerId || 'unknown',
        value: entry.requests,
        tone: entry.errors > 0 ? ('warn' as const) : ('accent' as const),
        hint: `${formatNumber(entry.errors)} errors · avg ${formatDuration(entry.avgLatencyMs)}`,
      })),
    [stats?.byProvider],
  );

  const keyBars = useMemo(
    () =>
      (stats?.byKey ?? []).map((entry) => ({
        label: entry.keyName || entry.keyId || 'unknown',
        value: entry.requests,
        hint: `${formatTokens(entry.tokens)} tokens`,
      })),
    [stats?.byKey],
  );

  return (
    <div>
      <PageHeader
        eyebrow="Control plane"
        title="Overview"
        description="Live traffic, provider health and gateway readiness. Streams /admin/api/events and falls back to 5s polling of /admin/api/stats."
        actions={
          <>
            <SegmentedControl
              options={STATS_WINDOWS.map((value) => ({ value, label: WINDOW_LABELS[value] }))}
              value={windowKey}
              onChange={setWindowKey}
              ariaLabel="Stats window"
            />
            <IconButton
              label="Refresh stats"
              icon={<RefreshCw className={`h-4 w-4 ${statsResource.refreshing ? 'spin' : ''}`} />}
              onClick={() => {
                statsResource.refresh();
                activityResource.refresh();
              }}
            />
          </>
        }
      />

      <SetupBanner />

      {statsResource.error ? (
        <ErrorNote className="mb-4" message={statsResource.error.message} onRetry={statsResource.refresh} />
      ) : null}

      <div className="mb-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <KpiCard
          label="Requests"
          value={totals?.requests ?? 0}
          format={formatNumber}
          icon={<Activity className="h-4 w-4" aria-hidden />}
          hint={`${windowKey} window · ${formatNumber(totals?.streaming ?? 0)} streamed`}
          spark={kpiSpark}
          index={0}
          resetKey={windowKey}
        />
        <KpiCard
          label="Success rate"
          // `successRate` is a fraction (0..1); `formatPercent` multiplies by 100 once.
          value={successRate ?? 0}
          format={successRate === null ? () => '—' : (value) => formatPercent(value, 1)}
          tone={successRate === null ? 'neutral' : successRate >= 0.98 ? 'ok' : successRate >= 0.9 ? 'warn' : 'err'}
          icon={<Zap className="h-4 w-4" aria-hidden />}
          hint={
            successPlaceholder
              ? statsResource.error
                ? 'Stats unavailable'
                : loading
                  ? 'Loading stats…'
                  : 'No requests in this window'
              : `${formatNumber(totals?.errors ?? 0)} errors`
          }
          spark={successRate === null ? undefined : errorSpark}
          index={1}
          resetKey={windowKey}
        />
        <KpiCard
          label="Tokens"
          value={totals?.tokensTotal ?? 0}
          format={formatTokens}
          icon={<Hash className="h-4 w-4" aria-hidden />}
          hint={`${formatTokens(totals?.tokensIn ?? 0)} in · ${formatTokens(totals?.tokensOut ?? 0)} out`}
          spark={tokenSpark}
          index={2}
          resetKey={windowKey}
        />
        <KpiCard
          label="Avg latency"
          value={totals?.avgLatencyMs ?? 0}
          format={(value) => formatDuration(value)}
          icon={<Timer className="h-4 w-4" aria-hidden />}
          hint={`p95 ${formatDuration(totals?.p95LatencyMs ?? 0)} · ttfb ${formatDuration(totals?.avgTtfbMs ?? 0)}`}
          index={3}
          resetKey={windowKey}
        />
        <KpiCard
          label="Active now"
          value={activeRequests}
          format={formatNumber}
          icon={<Gauge className="h-4 w-4" aria-hidden />}
          hint={`${formatNumber(requestsLast60s ?? 0)} requests in the last 60s`}
          tone={activeRequests > 0 ? 'ok' : 'neutral'}
          live
          index={4}
        />
      </div>

      <div className="mb-4 grid gap-3 xl:grid-cols-3">
        <SectionCard
          className="xl:col-span-2"
          title="Requests per minute"
          description="Server buckets merged with live SSE observations"
          icon={<Gauge className="h-4 w-4" aria-hidden />}
          action={
            <div className="flex items-center gap-2">
              <Pill tone={realtime.mode === 'sse' ? 'ok' : 'warn'}>
                <StatusDot tone={realtime.mode === 'sse' ? 'ok' : 'warn'} />
                {realtime.mode === 'sse' ? 'SSE stream' : realtime.mode === 'poll' ? 'Polling' : 'Connecting'}
              </Pill>
              <Pill tone="neutral" className="num">
                {formatNumber(requestsLast60s ?? 0)}/min
              </Pill>
            </div>
          }
        >
          {loading ? (
            <SkeletonTable rows={4} cols={4} />
          ) : (
            <AreaChart
              points={chartPoints.map((point) => ({ t: point.t, value: point.requests, secondary: point.errors }))}
              bucketMs={WINDOW_BUCKET_MS[windowKey]}
              height={248}
              primaryLabel="Requests"
              secondaryLabel="Errors"
              formatValue={formatCompact}
            />
          )}
        </SectionCard>

        <SectionCard
          title="Provider health"
          description="Cooldowns, latency and failure counts"
          icon={<Server className="h-4 w-4" aria-hidden />}
          action={
            <Link to="/dashboard/providers" className="btn btn-ghost btn-sm">
              Manage
            </Link>
          }
          bodyClassName="p-2.5"
        >
          {healthProviders.length === 0 ? (
            <EmptyState
              icon={<Server className="h-5 w-5" aria-hidden />}
              title="No providers configured"
              description="Add an upstream provider to start routing requests."
              action={
                <Link to="/dashboard/providers" className="btn btn-primary btn-sm">
                  Add provider
                </Link>
              }
            />
          ) : (
            <ul className="space-y-1">
              {healthProviders.map((provider) => {
                const total = provider.successCount + provider.failureCount;
                const rate = total > 0 ? provider.successCount / total : 1;
                return (
                  <li key={provider.id} className="rounded-lg px-2 py-2 transition-colors hover:bg-[var(--accent-soft)]">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-[12.5px] font-medium t-fg">{provider.name}</p>
                        <p className="hint mt-0.5 truncate num">
                          {provider.lastLatencyMs ? formatDuration(provider.lastLatencyMs) : 'no samples'} ·{' '}
                          {formatNumber(provider.successCount)} ok / {formatNumber(provider.failureCount)} fail
                        </p>
                      </div>
                      <div className="flex flex-none flex-col items-end gap-1">
                        <ProviderStatusPill status={provider.status} enabled={provider.enabled} />
                        <ProviderHealthBadge cooldownUntil={provider.cooldownUntil} successRate={rate} />
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </SectionCard>
      </div>

      <div className="mb-4 grid gap-3 lg:grid-cols-3">
        <SectionCard title="Top models" description={`By request volume · ${windowKey}`} icon={<Cpu className="h-4 w-4" aria-hidden />}>
          {topModels.length === 0 ? (
            <EmptyState
              icon={<Cpu className="h-5 w-5" aria-hidden />}
              title="No model traffic yet"
              description="Requests will appear here once clients call /v1 with an enabled model."
            />
          ) : (
            <ul className="space-y-2.5">
              {topModels.slice(0, 7).map((model) => (
                <li key={model.model}>
                  <Link
                    to={logsLink({ model: model.model })}
                    className="block rounded-lg px-1.5 py-1 transition-colors hover:bg-[var(--accent-soft)]"
                    title={`Filter logs by ${model.model}`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="mono min-w-0 truncate t-fg">
                        {model.model}
                      </span>
                      <span className="flex-none text-[11.5px] t-muted num">
                        {formatNumber(model.requests)} · {formatCompact(model.tokens)} tok
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 overflow-hidden rounded-full" style={{ background: 'var(--accent-soft)' }}>
                      <div
                        className="h-full rounded-full"
                        style={{ width: `${(model.requests / maxModelRequests) * 100}%`, background: 'var(--fg)', opacity: 0.75 }}
                      />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>

        <SectionCard title="Surface split" description="Chat · Responses · Messages" icon={<Layers className="h-4 w-4" aria-hidden />}>
          <Donut slices={surfaceSlices} centerLabel="Requests" size={156} thickness={15} />
        </SectionCard>

        <SectionCard title="Response codes" description={`HTTP status distribution · ${windowKey}`} icon={<Activity className="h-4 w-4" aria-hidden />}>
          {statusBars.length === 0 ? (
            <EmptyState
              icon={<Activity className="h-5 w-5" aria-hidden />}
              title="No responses logged"
              description="Status codes appear as soon as traffic flows."
            />
          ) : (
            <Bars data={statusBars} height={132} />
          )}
        </SectionCard>
      </div>

      <div className="mb-4 grid gap-3 lg:grid-cols-2">
        <SectionCard
          title="Top providers"
          description={`Requests per provider · ${windowKey}`}
          icon={<Server className="h-4 w-4" aria-hidden />}
        >
          {providerBars.length === 0 ? (
            <EmptyState
              icon={<Server className="h-5 w-5" aria-hidden />}
              title="No provider traffic yet"
              description="Providers appear here once requests are routed through them."
            />
          ) : (
            <RankedBars data={providerBars} formatValue={formatNumber} />
          )}
        </SectionCard>

        <SectionCard
          title="Top keys"
          description={`Requests per API key · ${windowKey}`}
          icon={<KeyRound className="h-4 w-4" aria-hidden />}
        >
          {keyBars.length === 0 ? (
            <EmptyState
              icon={<KeyRound className="h-5 w-5" aria-hidden />}
              title="No key traffic yet"
              description="Client keys appear here once they authenticate a request."
            />
          ) : (
            <RankedBars data={keyBars} formatValue={formatNumber} />
          )}
        </SectionCard>
      </div>

      <div className="grid gap-3 lg:grid-cols-2">
        <SectionCard
          title="Live activity"
          description={realtime.mode === 'sse' ? 'Streaming requests from /admin/api/events' : 'Polled activity feed'}
          icon={<Activity className="h-4 w-4" aria-hidden />}
          action={
            <Link to="/dashboard/logs" className="btn btn-ghost btn-sm">
              All logs
            </Link>
          }
          bodyClassName="p-2.5"
        >
          {realtime.feed.length > 0 ? (
            <ul className="space-y-0.5">
              {realtime.feed.slice(0, 7).map((log) => (
                <li key={log.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-[var(--accent-soft)]">
                  <HttpStatusPill status={log.status} ok={log.ok} />
                  <span className="mono min-w-0 flex-1 truncate t-fg">{log.model ?? 'unknown model'}</span>
                  <span className="hidden text-[11px] t-subtle sm:inline">{surfaceLabel(log.surface)}</span>
                  <span className="flex-none text-[11px] t-subtle num">{formatDuration(log.latencyMs)}</span>
                  <span className="flex-none text-[11px] t-subtle num"><RelativeTime ts={log.ts} /></span>
                </li>
              ))}
            </ul>
          ) : (activityResource.data?.items ?? []).length > 0 ? (
            <ul className="space-y-0.5">
              {(activityResource.data?.items ?? []).slice(0, 7).map((item) => (
                <li key={item.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12px] hover:bg-[var(--accent-soft)]">
                  <span className="dot flex-none" style={{ background: item.ok === false ? 'var(--err)' : 'var(--fg-subtle)' }} aria-hidden />
                  <span className="min-w-0 flex-1 truncate t-fg">{activityLabel(item)}</span>
                  <span className="flex-none text-[11px] t-subtle num"><RelativeTime ts={item.ts} /></span>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              icon={<Activity className="h-5 w-5" aria-hidden />}
              title="No activity yet"
              description="Send a request to /v1/chat/completions to see it stream in here."
              action={
                <Link to="/dashboard/logs" className="btn btn-secondary btn-sm">
                  Open logs
                </Link>
              }
            />
          )}
        </SectionCard>

        <SectionCard
          title="Recent errors"
          description={`Failed requests · ${windowKey}`}
          icon={<TriangleAlert className="h-4 w-4" aria-hidden />}
          action={
            <Link to="/dashboard/logs" className="btn btn-ghost btn-sm">
              Investigate <ArrowUpRight className="h-3 w-3" aria-hidden />
            </Link>
          }
          bodyClassName="p-2.5"
        >
          {(stats?.recentErrors ?? []).length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 text-center">
              <span
                className="mb-2 flex h-10 w-10 items-center justify-center rounded-xl border"
                style={{ borderColor: 'var(--ok-border)', background: 'var(--ok-bg)', color: 'var(--ok)' }}
              >
                <CircleAlert className="h-5 w-5" aria-hidden />
              </span>
              <p className="text-[13px] font-medium t-fg">No errors in this window</p>
              <p className="hint mt-1">Failed attempts will surface here with codes and provider names.</p>
            </div>
          ) : (
            <ul className="space-y-1">
              {(stats?.recentErrors ?? []).map((error, index) => (
                <li key={`${error.ts}-${index}`}>
                  <Link
                    to={logsLink({ ok: 'error', ...(error.model ? { model: error.model } : {}) })}
                    className="block rounded-lg px-2 py-2 transition-colors hover:bg-[var(--accent-soft)]"
                    title="Open these errors in Logs"
                  >
                    <div className="flex items-center gap-2">
                      <HttpStatusPill status={error.status} ok={false} />
                      <span className="mono min-w-0 flex-1 truncate t-fg">{error.errorCode ?? 'upstream_error'}</span>
                      <span className="flex-none text-[11px] t-subtle num"><RelativeTime ts={error.ts} /></span>
                    </div>
                    <p className="hint mt-1 line-clamp-2">
                      {error.providerName ?? 'unknown provider'} · {error.model ?? 'unknown model'} · {error.errorMessage ?? 'no message'}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      </div>
    </div>
  );
}
/**
 * C-15: the per-second clock is scoped to this label, so an active cooldown no longer
 * re-renders the whole Overview page every second.
 */
function ProviderHealthBadge({
  cooldownUntil,
  successRate,
}: {
  cooldownUntil: number | null;
  successRate: number;
}): ReactNode {
  const now = useNow(1000);
  if (cooldownUntil && cooldownUntil > now) {
    return <span className="pill pill-warn num">cooldown {formatCountdown(cooldownUntil, now)}</span>;
  }
  return <span className="text-[10.5px] t-subtle num">{formatPercent(successRate)} ok</span>;
}

/** Relative timestamp that advances on its own slow interval (C-10). */
function RelativeTime({ ts, intervalMs = 30_000 }: { ts: number | null | undefined; intervalMs?: number }): ReactNode {
  const now = useNow(intervalMs);
  return <>{formatRelative(ts, now)}</>;
}
