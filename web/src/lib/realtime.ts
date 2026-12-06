import { useEffect, useRef, useState } from 'react';
import { api, eventStreamUrl } from './api';
import type { LiveStats, ProviderUpdateEvent, RequestEndEvent, RequestLog, RequestStartEvent } from './types';

export type RealtimeMode = 'off' | 'connecting' | 'sse' | 'poll';

export interface RealtimeOptions {
  /** Disable entirely (e.g. on the login page). */
  enabled?: boolean;
  /** Fallback polling interval while SSE is unavailable. Default 5s. */
  pollMs?: number;
  onRequestStart?: (event: RequestStartEvent) => void;
  onRequestEnd?: (log: RequestLog) => void;
  onProvider?: (event: ProviderUpdateEvent) => void;
  onStats?: (stats: LiveStats) => void;
}

export interface RealtimeState {
  mode: RealtimeMode;
  stats: LiveStats | null;
  /** Newest-first ring buffer of observed completed requests. */
  feed: RequestLog[];
  /** Clears the live feed. */
  clearFeed: () => void;
}

function parseJson<T>(raw: string): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * Subscribes to `GET /admin/api/events` (SSE). When the stream cannot be established
 * (or drops) the hook transparently falls back to polling `GET /admin/api/stats` every
 * `pollMs` and retries the stream periodically.
 */
export function useRealtime(options: RealtimeOptions = {}): RealtimeState {
  const { enabled = true, pollMs = 5000 } = options;
  const handlers = useRef(options);
  handlers.current = options;

  const [mode, setMode] = useState<RealtimeMode>(enabled ? 'connecting' : 'off');
  const [stats, setStats] = useState<LiveStats | null>(null);
  const [feed, setFeed] = useState<RequestLog[]>([]);

  useEffect(() => {
    if (!enabled) {
      setMode('off');
      return;
    }

    let disposed = false;
    let source: EventSource | null = null;
    let retryTimer: number | null = null;
    let pollTimer: number | null = null;

    const publish = (next: LiveStats): void => {
      if (disposed) return;
      setStats(next);
      handlers.current.onStats?.(next);
    };

    const pollOnce = async (): Promise<void> => {
      try {
        const data = await api.stats('1h');
        if (disposed) return;
        const now = Date.now();
        // The stats payload carries exact trailing-60s counters; the sparse series
        // only under-reports when every bucket in the window happens to be non-empty.
        const requestsLast60s =
          typeof data.requestsLast60s === 'number'
            ? data.requestsLast60s
            : data.series.filter((point) => now - point.t <= 60_000).reduce((sum, point) => sum + point.requests, 0);
        const errorsLast60s =
          typeof data.errorsLast60s === 'number'
            ? data.errorsLast60s
            : data.series.filter((point) => now - point.t <= 60_000).reduce((sum, point) => sum + point.errors, 0);
        publish({ activeRequests: data.activeRequests, requestsLast60s, errorsLast60s, at: now });
      } catch {
        /* the next tick retries; a hard 401 already redirects through the api layer */
      }
    };

    const startPolling = (): void => {
      if (disposed) return;
      setMode((current) => (current === 'off' ? 'off' : 'poll'));
      if (pollTimer === null) {
        pollTimer = window.setInterval(() => void pollOnce(), pollMs);
        void pollOnce();
      }
    };

    const stopPolling = (): void => {
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
        pollTimer = null;
      }
    };

    const scheduleRetry = (): void => {
      if (disposed || retryTimer !== null) return;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, 15_000);
    };

    const connect = (): void => {
      if (disposed) return;
      setMode((current) => (current === 'sse' ? current : 'connecting'));
      let stream: EventSource;
      try {
        stream = new EventSource(eventStreamUrl(), { withCredentials: true });
      } catch {
        startPolling();
        scheduleRetry();
        return;
      }
      source = stream;

      stream.addEventListener('open', () => {
        if (disposed) return;
        setMode('sse');
        stopPolling();
      });

      stream.addEventListener('stats', (event: Event) => {
        const payload = parseJson<{ activeRequests?: number; requestsLast60s?: number; errorsLast60s?: number; ts?: number }>(
          (event as MessageEvent<string>).data,
        );
        if (!payload) return;
        publish({
          activeRequests: payload.activeRequests ?? 0,
          requestsLast60s: payload.requestsLast60s ?? 0,
          errorsLast60s: payload.errorsLast60s ?? 0,
          at: payload.ts ?? Date.now(),
        });
      });

      stream.addEventListener('request:start', (event: Event) => {
        const payload = parseJson<RequestStartEvent>((event as MessageEvent<string>).data);
        if (payload) handlers.current.onRequestStart?.(payload);
      });

      stream.addEventListener('request:end', (event: Event) => {
        const payload = parseJson<RequestEndEvent>((event as MessageEvent<string>).data);
        if (!payload?.log) return;
        handlers.current.onRequestEnd?.(payload.log);
        setFeed((current) => [payload.log, ...current].slice(0, 60));
      });

      stream.addEventListener('provider:update', (event: Event) => {
        const payload = parseJson<ProviderUpdateEvent>((event as MessageEvent<string>).data);
        if (payload) handlers.current.onProvider?.(payload);
      });

      stream.addEventListener('error', () => {
        if (disposed) return;
        try {
          stream.close();
        } catch {
          /* already closed */
        }
        if (source === stream) source = null;
        startPolling();
        scheduleRetry();
      });
    };

    connect();

    return () => {
      disposed = true;
      stopPolling();
      if (retryTimer !== null) window.clearTimeout(retryTimer);
      if (source) {
        try {
          source.close();
        } catch {
          /* ignore */
        }
        source = null;
      }
    };
  }, [enabled, pollMs]);

  return {
    mode,
    stats,
    feed,
    clearFeed: () => setFeed([]),
  };
}

/** True when the dashboard recently observed traffic (used by the live indicator). */
export function isLive(stats: LiveStats | null, now = Date.now()): boolean {
  if (!stats) return false;
  return now - stats.at < 20_000;
}