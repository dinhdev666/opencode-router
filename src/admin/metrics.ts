/**
 * C4: Prometheus text-format metrics for a self-hosted operator.
 *
 * Everything here is derived from state the router already keeps (SQLite aggregates, the
 * in-memory active-request counter, process uptime) — scraping adds no per-request write
 * and no new table. Two deliberate caveats, both documented in `docs/SPEC.md`:
 *
 * - The aggregate series describe a trailing window (`METRICS_WINDOW_MS`), so they are
 *   exported as gauges named after what they measure, not as monotonic counters. The two
 *   lifetime `_total` counters come straight from `providers.success_count/failure_count`.
 * - `Repo.statsOverview` sorts the window's latencies to compute p50/p95, so the endpoint
 *   is meant for a scrape interval of ≥ 15 s, not for a tight poll loop.
 */
import type { AppContext } from '../core/context.js';
import { getActiveRequests } from '../core/context.js';
import { effectiveProviderStatus, buildHealth } from './util.js';
import type { RequestLogRow } from '../types.js';

const DURATION_BUCKETS_MS = [50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000];
const runtimeMetrics = {
  requests: 0,
  errors: 0,
  tokensIn: 0,
  tokensOut: 0,
  tokensTotal: 0,
  attempts: 0,
  durationSum: 0,
  durationCount: 0,
  buckets: DURATION_BUCKETS_MS.map(() => 0),
};

export function recordRequestMetrics(log: RequestLogRow): void {
  runtimeMetrics.requests += 1;
  if (!log.ok) runtimeMetrics.errors += 1;
  runtimeMetrics.tokensIn += log.inputTokens;
  runtimeMetrics.tokensOut += log.outputTokens;
  runtimeMetrics.tokensTotal += log.totalTokens;
  runtimeMetrics.attempts += log.attempts;
  const duration = Math.max(0, log.latencyMs ?? 0);
  runtimeMetrics.durationSum += duration;
  runtimeMetrics.durationCount += 1;
  DURATION_BUCKETS_MS.forEach((bound, index) => {
    if (duration <= bound) runtimeMetrics.buckets[index] = (runtimeMetrics.buckets[index] ?? 0) + 1;
  });
}

export function resetRuntimeMetrics(): void {
  runtimeMetrics.requests = 0;
  runtimeMetrics.errors = 0;
  runtimeMetrics.tokensIn = 0;
  runtimeMetrics.tokensOut = 0;
  runtimeMetrics.tokensTotal = 0;
  runtimeMetrics.attempts = 0;
  runtimeMetrics.durationSum = 0;
  runtimeMetrics.durationCount = 0;
  runtimeMetrics.buckets = DURATION_BUCKETS_MS.map(() => 0);
}

/** Prometheus text exposition format (version 0.0.4). */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';
/** Trailing window every aggregate gauge describes. */
export const METRICS_WINDOW_MS = 3_600_000;
/** Bucket size for the window scan; the dashboard's 1h window uses the same value. */
const METRICS_BUCKET_MS = 60_000;
/** Trailing window for the exact `*_last_60s` gauges (independent of the bucket size). */
const METRICS_TRAILING_MS = 60_000;
/**
 * O01: how long one rendered exposition is reused. `statsOverview` sorts the window's
 * latencies, and `/admin/api/stats` already shields the identical work behind a 2 s TTL; a
 * 15 s scrape interval must not pay that cost per scrape (or per scraper). Short enough that
 * the process gauges (`active_requests`, `uptime_seconds`) stay visibly live.
 */
const METRICS_CACHE_TTL_MS = 2_000;

interface MetricSample {
  labels?: Record<string, string>;
  value: number;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function escapeHelp(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

/** Prometheus rejects `NaN`/`Infinity`; a missing measurement is reported as `0`. */
function formatValue(value: number): string {
  if (!Number.isFinite(value)) return '0';
  return String(value);
}

function renderLabels(labels: Record<string, string> | undefined): string {
  const entries = Object.entries(labels ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length === 0) return '';
  return `{${entries.map(([name, value]) => `${name}="${escapeLabelValue(value)}"`).join(',')}}`;
}

/** Stable provider-series order for the exposition. */
function byProviderId(a: { providerId: string }, b: { providerId: string }): number {
  return a.providerId < b.providerId ? -1 : a.providerId > b.providerId ? 1 : 0;
}

/** One `# HELP` / `# TYPE` block plus its samples, with stable ordering. */
function renderMetric(
  lines: string[],
  name: string,
  type: 'gauge' | 'counter',
  help: string,
  samples: readonly MetricSample[],
): void {
  lines.push(`# HELP ${name} ${escapeHelp(help)}`);
  lines.push(`# TYPE ${name} ${type}`);
  for (const sample of samples) {
    lines.push(`${name}${renderLabels(sample.labels)} ${formatValue(sample.value)}`);
  }
}

/**
 * Renders the whole exposition. Deterministic for a given state: label sets are sorted and
 * provider series are ordered by provider id, so a scrape diff stays readable.
 */
export function renderPrometheusMetrics(ctx: AppContext, now?: number): string {
  // O01: reuse a very recent rendering. The cache is invalidated by call age only, so a
  // scrape that arrives after the TTL always observes the current state while a scrape
  // interval (≥ 15 s) never pays for the window aggregate more than once.
  //
  // An explicitly supplied clock renders unconditionally: the tests drive one instant twice
  // to prove the exposition is deterministic, and a caller that holds its own clock must not
  // be handed a rendering made at a different instant.
  const at = now ?? Date.now();
  if (now === undefined) {
    const cached = ctx.metricsCache;
    const age = cached === undefined ? Number.NaN : at - cached.at;
    if (cached !== undefined && age >= 0 && age < METRICS_CACHE_TTL_MS) return cached.text;
  }
  const text = buildPrometheusMetrics(ctx, at);
  ctx.metricsCache = { at, text };
  return text;
}

function buildPrometheusMetrics(ctx: AppContext, now: number): string {
  const lines: string[] = [];
  const overview = ctx.repo.statsOverview(METRICS_WINDOW_MS, METRICS_BUCKET_MS, getActiveRequests());
  const trailing = ctx.repo.recentCounts(METRICS_TRAILING_MS);
  const providers = [...ctx.repo.listProviders()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // F02: `buildHealth` already folds the stored label with the cooldown deadline and reports
  // the provider rows the dashboard shows; reuse it so the readiness gauge and the health
  // series can never disagree with `/health` or the Overview page.
  const health = buildHealth(ctx, getActiveRequests());

  renderMetric(lines, 'opencode_router_up', 'gauge', 'Always 1 while the router process is serving.', [
    { value: 1 },
  ]);
  renderMetric(
    lines,
    'opencode_router_gateway_ready',
    'gauge',
    '1 when at least one enabled provider, one enabled model and one active API key exist, i.e. the gateway will serve /v1/* traffic.',
    [{ value: health.providers.some((provider) => provider.enabled) && health.modelsEnabled > 0 && health.keysActive > 0 ? 1 : 0 }],
  );
  renderMetric(
    lines,
    'opencode_router_providers_disabled',
    'gauge',
    'Configured providers that are currently disabled.',
    [{ value: providers.filter((provider) => !provider.enabled).length }],
  );
  renderMetric(
    lines,
    'opencode_router_uptime_seconds',
    'gauge',
    'Seconds since the router process started.',
    [{ value: Math.max(0, (now - ctx.startedAt) / 1000) }],
  );
  renderMetric(
    lines,
    'opencode_router_active_requests',
    'gauge',
    'Gateway requests currently in flight (matches /health and the dashboard).',
    [{ value: getActiveRequests() }],
  );
  renderMetric(
    lines,
    'opencode_router_requests_last_60s',
    'gauge',
    'Request log rows written in the trailing 60 seconds.',
    [{ value: trailing.requests }],
  );
  renderMetric(
    lines,
    'opencode_router_errors_last_60s',
    'gauge',
    'Failed request log rows written in the trailing 60 seconds.',
    [{ value: trailing.errors }],
  );

  renderMetric(
    lines,
    'opencode_router_requests',
    'gauge',
    `Requests logged in the trailing ${METRICS_WINDOW_MS / 1000}s, by surface.`,
    [...overview.bySurface]
      .sort((a, b) => (a.surface < b.surface ? -1 : a.surface > b.surface ? 1 : 0))
      .map((entry) => ({ labels: { surface: entry.surface }, value: entry.requests })),
  );
  renderMetric(
    lines,
    'opencode_router_request_errors',
    'gauge',
    `Failed requests in the trailing ${METRICS_WINDOW_MS / 1000}s, by surface.`,
    [...overview.bySurface]
      .sort((a, b) => (a.surface < b.surface ? -1 : a.surface > b.surface ? 1 : 0))
      .map((entry) => ({ labels: { surface: entry.surface }, value: entry.errors })),
  );
  renderMetric(
    lines,
    'opencode_router_responses',
    'gauge',
    `Responses in the trailing ${METRICS_WINDOW_MS / 1000}s, by HTTP status.`,
    [...overview.byStatus]
      .sort((a, b) => a.status - b.status)
      .map((entry) => ({ labels: { status: String(entry.status) }, value: entry.requests })),
  );
  renderMetric(
    lines,
    'opencode_router_tokens',
    'gauge',
    `Tokens in the trailing ${METRICS_WINDOW_MS / 1000}s, by kind. Cached and reasoning tokens are subsets of input/output, never added to them.`,
    [
      { labels: { kind: 'input' }, value: overview.totals.tokensIn },
      { labels: { kind: 'output' }, value: overview.totals.tokensOut },
      { labels: { kind: 'cached' }, value: overview.totals.cachedTokens },
      { labels: { kind: 'reasoning' }, value: overview.totals.reasoningTokens },
      { labels: { kind: 'total' }, value: overview.totals.tokensTotal },
    ],
  );
  renderMetric(
    lines,
    'opencode_router_latency_ms',
    'gauge',
    `Request latency in the trailing ${METRICS_WINDOW_MS / 1000}s (quantiles plus the mean).`,
    [
      { labels: { quantile: '0.5' }, value: overview.totals.p50LatencyMs },
      { labels: { quantile: '0.95' }, value: overview.totals.p95LatencyMs },
      { labels: { quantile: 'avg' }, value: overview.totals.avgLatencyMs },
    ],
  );
  renderMetric(
    lines,
    'opencode_router_ttfb_ms_avg',
    'gauge',
    `Mean time to first byte in the trailing ${METRICS_WINDOW_MS / 1000}s.`,
    [{ value: overview.totals.avgTtfbMs }],
  );
  renderMetric(
    lines,
    'opencode_router_success_rate',
    'gauge',
    `Successful-request ratio in the trailing ${METRICS_WINDOW_MS / 1000}s (0..1).`,
    [{ value: overview.totals.successRate }],
  );

  renderMetric(
    lines,
    'opencode_router_providers_enabled',
    'gauge',
    'Enabled providers.',
    [{ value: providers.filter((provider) => provider.enabled).length }],
  );
  renderMetric(lines, 'opencode_router_providers_total', 'gauge', 'Configured providers.', [
    { value: providers.length },
  ]);
  renderMetric(
    lines,
    'opencode_router_provider_health',
    'gauge',
    '1 for the provider\'s current status label, 0 for the others.',
    providers.flatMap((provider) => {
      // B01: the exposition must agree with /health and the dashboard, so a live
      // `cooldown_until` outranks the stored `status` column here too.
      const effective = effectiveProviderStatus(provider, now);
      return (['ok', 'cooldown', 'error', 'unknown'] as const).map((status) => ({
        labels: { provider: provider.id, name: provider.name, status },
        value: effective === status ? 1 : 0,
      }));
    }),
  );
  renderMetric(
    lines,
    'opencode_router_provider_cooldown_seconds',
    'gauge',
    'Seconds until the provider leaves cooldown (0 when it is not cooling down).',
    providers.map((provider) => ({
      labels: { provider: provider.id, name: provider.name },
      value: provider.cooldownUntil === null ? 0 : Math.max(0, (provider.cooldownUntil - now) / 1000),
    })),
  );
  renderMetric(
    lines,
    'opencode_router_provider_success_total',
    'counter',
    'Successful upstream calls recorded for the provider since the database was created.',
    providers.map((provider) => ({
      labels: { provider: provider.id, name: provider.name },
      value: provider.successCount,
    })),
  );
  renderMetric(
    lines,
    'opencode_router_provider_failure_total',
    'counter',
    'Failed upstream calls recorded for the provider since the database was created.',
    providers.map((provider) => ({
      labels: { provider: provider.id, name: provider.name },
      value: provider.failureCount,
    })),
  );
  renderMetric(
    lines,
    'opencode_router_provider_requests',
    'gauge',
    `Requests served by the provider in the trailing ${METRICS_WINDOW_MS / 1000}s.`,
    [...overview.byProvider]
      .sort(byProviderId)
      .map((entry) => ({
        labels: { provider: entry.providerId, name: entry.providerName },
        value: entry.requests,
      })),
  );
  renderMetric(
    lines,
    'opencode_router_provider_latency_ms_avg',
    'gauge',
    `Mean upstream latency per provider in the trailing ${METRICS_WINDOW_MS / 1000}s.`,
    [...overview.byProvider]
      .sort(byProviderId)
      .map((entry) => ({
        labels: { provider: entry.providerId, name: entry.providerName },
        value: entry.avgLatencyMs,
      })),
  );

  renderMetric(lines, 'opencode_router_models_enabled', 'gauge', 'Enabled models in the registry.', [
    { value: ctx.repo.countEnabledModels() },
  ]);
  renderMetric(lines, 'opencode_router_models_total', 'gauge', 'Models in the registry.', [
    { value: ctx.repo.countModels() },
  ]);
  renderMetric(lines, 'opencode_router_keys_total', 'gauge', 'Gateway API keys (enabled, disabled and revoked).', [
    { value: ctx.repo.countApiKeys() },
  ]);
  renderMetric(lines, 'opencode_router_sessions_active', 'gauge', 'Unexpired dashboard sessions.', [
    { value: ctx.repo.countActiveSessions() },
  ]);
  renderMetric(
    lines,
    'opencode_router_storage_rows',
    'gauge',
    'Rows currently stored per table (subject to the configured retention windows).',
    Object.entries(ctx.repo.tableCounts())
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([table, rows]) => ({ labels: { table }, value: rows })),
  );

  renderMetric(lines, 'opencode_router_requests_total', 'counter', 'Completed gateway requests in this process.', [
    { value: runtimeMetrics.requests },
  ]);
  renderMetric(lines, 'opencode_router_request_errors_total', 'counter', 'Failed gateway requests in this process.', [
    { value: runtimeMetrics.errors },
  ]);
  renderMetric(lines, 'opencode_router_tokens_input_total', 'counter', 'Input tokens observed by completed requests.', [
    { value: runtimeMetrics.tokensIn },
  ]);
  renderMetric(lines, 'opencode_router_tokens_output_total', 'counter', 'Output tokens observed by completed requests.', [
    { value: runtimeMetrics.tokensOut },
  ]);
  renderMetric(lines, 'opencode_router_tokens_total', 'counter', 'Total tokens observed by completed requests.', [
    { value: runtimeMetrics.tokensTotal },
  ]);
  renderMetric(lines, 'opencode_router_upstream_attempts_total', 'counter', 'Upstream attempts made by completed requests.', [
    { value: runtimeMetrics.attempts },
  ]);
  lines.push('# HELP opencode_router_request_duration_ms Request duration in milliseconds.');
  lines.push('# TYPE opencode_router_request_duration_ms histogram');
  DURATION_BUCKETS_MS.forEach((bound, index) => {
    lines.push(`opencode_router_request_duration_ms_bucket{le="${bound}"} ${runtimeMetrics.buckets[index] ?? 0}`);
  });
  lines.push(`opencode_router_request_duration_ms_bucket{le="+Inf"} ${runtimeMetrics.durationCount}`);
  lines.push(`opencode_router_request_duration_ms_sum ${runtimeMetrics.durationSum}`);
  lines.push(`opencode_router_request_duration_ms_count ${runtimeMetrics.durationCount}`);

  return `${lines.join('\n')}\n`;
}
