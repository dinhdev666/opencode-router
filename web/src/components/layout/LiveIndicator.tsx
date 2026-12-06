import type { ReactNode } from 'react';
import { Activity, Radio, WifiOff } from 'lucide-react';
import { isLive, type RealtimeMode } from '../../lib/realtime';
import { useNow } from '../../lib/hooks';
import type { LiveStats } from '../../lib/types';
import { formatNumber } from '../../lib/format';

/** Re-evaluates the freshness window at this cadence; the window itself is 20 s. */
const FRESHNESS_TICK_MS = 5_000;

export function LiveIndicator({
  mode,
  activeRequests,
  requestsLast60s,
  stats,
  className = '',
  showThroughput = true,
}: {
  mode: RealtimeMode;
  activeRequests: number;
  requestsLast60s?: number;
  /**
   * Latest live payload. When supplied, "Live" additionally requires the payload to be
   * fresh (C-14): a connected-but-silent feed reports a stale state.
   */
  stats?: LiveStats | null;
  className?: string;
  showThroughput?: boolean;
}): ReactNode {
  // A slow tick keeps the freshness verdict honest even when no new frames arrive.
  const now = useNow(FRESHNESS_TICK_MS);
  const fresh = stats === undefined ? mode === 'sse' : isLive(stats, now);
  const live = mode === 'sse' && fresh;
  const stale = mode === 'sse' && !fresh;
  const label = live
    ? 'Live'
    : stale
      ? 'Stale'
      : mode === 'poll'
        ? 'Polling'
        : mode === 'connecting'
          ? 'Connecting'
          : 'Offline';
  const tone = live ? 'var(--ok)' : mode === 'poll' || stale ? 'var(--warn)' : 'var(--fg-subtle)';
  const title = live
    ? 'Streaming /admin/api/events'
    : stale
      ? 'Connected to /admin/api/events but no fresh stats arrived in the last 20 s'
      : 'Falling back to 5s polling of /admin/api/stats';

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <span
        className="pill"
        style={live ? { borderColor: 'var(--ok-border)', background: 'var(--ok-bg)', color: 'var(--ok)' } : { color: tone }}
        title={title}
      >
        {live ? <span className="live-dot" aria-hidden /> : mode === 'off' ? <WifiOff className="h-3 w-3" aria-hidden /> : <Radio className="h-3 w-3" aria-hidden />}
        {label}
      </span>
      <span className="flex items-center gap-1.5 text-[12px] t-muted" title="Requests in flight right now">
        <Activity className="h-3.5 w-3.5" style={{ color: activeRequests > 0 ? 'var(--ok)' : 'var(--fg-subtle)' }} aria-hidden />
        <span className="num t-fg">{formatNumber(activeRequests)}</span>
        <span className="hidden sm:inline">active</span>
      </span>
      {showThroughput && typeof requestsLast60s === 'number' ? (
        <span className="hidden text-[12px] t-subtle md:inline num" title="Requests recorded in the trailing 60 seconds">
          {formatNumber(requestsLast60s)}/min
        </span>
      ) : null}
    </div>
  );
}