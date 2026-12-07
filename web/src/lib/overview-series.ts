/**
 * Overview live-feed series helpers. Extracted from `pages/Overview.tsx` so bucket
 * alignment and the live/server merge are unit tested in the node vitest environment.
 */

// Explicit `.js` extension: this module is also type-checked by the NodeNext test
// config, where extensionless relative imports are rejected.
import type { RequestLog, StatsSeriesPoint } from './types.js';

/** Bucket width used when the server series is empty and only the SSE feed is known. */
export const FEED_FALLBACK_BUCKET_MS = 5_000;

/** Counts SSE observations into aligned buckets (requests / errors / tokens). */
export function feedBuckets(feed: ReadonlyArray<RequestLog>, bucketMs: number): StatsSeriesPoint[] {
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

/**
 * Merges the server-side series with live SSE observations for the newest bucket. Live
 * counts are a `Math.max`, never a sum: the feed and the server both observed the same
 * requests, so adding them would double-count the newest bucket.
 */
export function mergeSeries(
  series: ReadonlyArray<StatsSeriesPoint>,
  feed: ReadonlyArray<RequestLog>,
): StatsSeriesPoint[] {
  if (series.length === 0) return feedBuckets(feed, FEED_FALLBACK_BUCKET_MS);
  const lastStart = series[series.length - 1]!.t;
  const recent = feed.filter((log) => log.ts >= lastStart);
  if (recent.length === 0) return [...series];
  const liveRequests = recent.length;
  const liveErrors = recent.filter((log) => !log.ok).length;
  return series.map((point) =>
    point.t === lastStart
      ? { ...point, requests: Math.max(point.requests, liveRequests), errors: Math.max(point.errors, liveErrors) }
      : point,
  );
}