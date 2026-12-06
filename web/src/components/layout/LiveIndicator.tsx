import type { ReactNode } from 'react';
import { Activity, Radio, WifiOff } from 'lucide-react';
import type { RealtimeMode } from '../../lib/realtime';
import { formatNumber } from '../../lib/format';

export function LiveIndicator({
  mode,
  activeRequests,
  requestsLast60s,
  className = '',
  showThroughput = true,
}: {
  mode: RealtimeMode;
  activeRequests: number;
  requestsLast60s?: number;
  className?: string;
  showThroughput?: boolean;
}): ReactNode {
  const live = mode === 'sse';
  const label = mode === 'sse' ? 'Live' : mode === 'poll' ? 'Polling' : mode === 'connecting' ? 'Connecting' : 'Offline';
  const tone = mode === 'sse' ? 'var(--ok)' : mode === 'poll' ? 'var(--warn)' : 'var(--fg-subtle)';

  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <span
        className="pill"
        style={live ? { borderColor: 'var(--ok-border)', background: 'var(--ok-bg)', color: 'var(--ok)' } : { color: tone }}
        title={live ? 'Streaming /admin/api/events' : 'Falling back to 5s polling of /admin/api/stats'}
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