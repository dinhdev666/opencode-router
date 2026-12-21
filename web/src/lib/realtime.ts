import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, eventStreamUrl } from './api';
import { createPollFlightGuard, createPollOrderGuard, createRetryBackoff, isLiveAt } from './realtime-policy';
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
      // Drop the last live payload with the session: after a 401/logout the dashboard
      // must not keep rendering stale counters from the previous operator.
      setStats(null);
      setFeed([]);
      return;
    }

    let disposed = false;
    let source: EventSource | null = null;
    let retryTimer: number | null = null;
    let pollTimer: number | null = null;
    /** Reconnect schedule; reset by a successful stream **or** fallback poll (WEB-17). */
    const retry = createRetryBackoff();
    /** Ownership of the fallback poll's in-flight flag (W8): a slow response must not stack. */
    const pollFlight = createPollFlightGuard();
    let pollController: AbortController | null = null;
    /** Drops responses that resolve after a newer request was already applied. */
    const pollOrder = createPollOrderGuard();
    /** True while the fallback poll is the active mode (survives a hidden-tab pause). */
    let pollingWanted = false;

    const publish = (next: LiveStats): void => {
      if (disposed) return;
      setStats(next);
      handlers.current.onStats?.(next);
    };

    const abortPoll = (): void => {
      if (pollController) {
        pollController.abort();
        pollController = null;
      }
      // W8: the in-flight flag is owned by the settling poll, not by this abort. Clearing
      // it here would let a replacement start while the aborted request is still pending,
      // and its `finally` would then free the flag of the *new* poll (three concurrent
      // `/stats` requests). `pollOnce` releases it from its own `finally` instead.
    };

    const pollOnce = async (): Promise<void> => {
      // In-flight guard: a slow /stats must not overlap the next tick or an SSE re-attach.
      if (disposed || pollFlight.inFlight()) return;
      const controller = new AbortController();
      const token = pollOrder.begin();
      const flightToken = pollFlight.begin();
      pollController = controller;
      try {
        const data = await api.stats('1h', controller.signal);
        if (disposed || controller.signal.aborted) return;
        // Out-of-order rejection: an older response never overwrites a newer payload.
        if (!pollOrder.accept(token)) return;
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
        // WEB-17: the router just answered, so the next SSE retry is the cheap one
        // (15 s) again instead of the escalated delay a previous outage had built up.
        retry.reset();
      } catch {
        /* the next tick retries; a hard 401 already redirects through the api layer */
      } finally {
        if (pollController === controller) pollController = null;
        // Only the poll that still owns the flag may release it.
        pollFlight.settle(flightToken);
      }
    };

    const startPolling = (): void => {
      if (disposed) return;
      pollingWanted = true;
      setMode((current) => (current === 'off' ? 'off' : 'poll'));
      // Hidden tabs keep no timers: the fallback poll resumes (with one immediate
      // fetch) as soon as the tab becomes visible again.
      if (pollTimer === null && !document.hidden) {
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

    const onVisibilityChange = (): void => {
      if (document.hidden) stopPolling();
      else if (pollingWanted) startPolling();
    };

    const scheduleRetry = (): void => {
      if (disposed || retryTimer !== null) return;
      // Exponential backoff with jitter: a router that is down must not collect a
      // synchronised retry storm from every open dashboard tab.
      const delay = retry.next();
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    const connect = (): void => {
      if (disposed) return;
      // A19: a reconnect must not orphan a still-open stream. Today `connect()` is only
      // re-entered after the error handler closed it, but any future retry path that calls
      // it while a stream is live would leak the old connection and its listeners.
      if (source) {
        const previous = source;
        source = null;
        try {
          previous.close();
        } catch {
          /* already closed */
        }
      }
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
        retry.reset();
        pollingWanted = false;
        setMode('sse');
        stopPolling();
        // SSE took over: a fallback poll still in flight is now redundant.
        abortPoll();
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
          // Use local receipt time for liveness; server clock skew must not make a healthy
          // heartbeat look permanently stale (the server timestamp is still in the payload).
          at: Date.now(),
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

    document.addEventListener('visibilitychange', onVisibilityChange);
    connect();

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      stopPolling();
      // Abort the pending poll so it can neither publish nor warn after unmount.
      abortPoll();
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

  const clearFeed = useCallback(() => setFeed([]), []);

  // Memoised so a context provider built on this hook keeps a stable value between
  // heartbeats; consumers only re-render when mode/stats/feed actually change.
  return useMemo(() => ({ mode, stats, feed, clearFeed }), [mode, stats, feed, clearFeed]);
}

/** True when the dashboard recently observed traffic (used by the live indicator). */
export function isLive(stats: LiveStats | null, now = Date.now()): boolean {
  if (!stats) return false;
  return isLiveAt(stats.at, now);
}
