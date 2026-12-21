import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from 'react';
// Explicit `.js` extension: the Node-side unit tests (tsconfig.test.json, NodeNext) import
// this module directly, unlike the bundler-resolved dashboard build.
import { isResourceErrorCurrent, isResourceLoading, isResourceStale } from './resource-state.js';
import { copyWithFallback, type CopyEnvironment } from './clipboard.js';

/* --------------------------------------------------------------- resources */

export interface Resource<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  refreshing: boolean;
  /**
   * True while `data` was produced for a different dependency list (e.g. the previous
   * stats window). Consumers must render their loading/empty state instead of the stale
   * payload.
   */
  stale: boolean;
  refresh: () => void;
  setData: Dispatch<SetStateAction<T | null>>;
}

interface ResourceOptions {
  enabled?: boolean;
  /** Background refresh interval in ms; `0` disables polling. */
  pollMs?: number;
}

/**
 * Data loading with abort handling, silent background refresh and manual refresh.
 * `deps` controls re-fetching (the loader itself is read from a ref so it can close
 * over fresh values without re-triggering).
 */
export function useResource<T>(
  loader: (signal: AbortSignal) => Promise<T>,
  deps: ReadonlyArray<unknown>,
  options: ResourceOptions = {},
): Resource<T> {
  const { enabled = true, pollMs = 0 } = options;
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  /**
   * A19: the interval cadence is read through a ref instead of the load effect's dependency
   * list, so changing the option (Overview flips it with the realtime mode) restarts the
   * timer without re-running the loader and refetching the resource.
   */
  const pollRef = useRef(pollMs);
  pollRef.current = pollMs;

  const [data, setData] = useState<T | null>(null);
  // B-23: tag each failure with the dependency list that produced it so a new detail row
  // never shows the previous row's error while its own request is in flight.
  const [errorState, setErrorState] = useState<{ error: Error; deps: ReadonlyArray<unknown> } | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [refreshing, setRefreshing] = useState(false);
  const [nonce, setNonce] = useState(0);
  /** Dependency list that produced `data`; `null` until the first load settles. */
  const [loadedDeps, setLoadedDeps] = useState<ReadonlyArray<unknown> | null>(null);
  const wasHidden = useRef(false);
  const inFlight = useRef(false);
  const visible = useDocumentVisible();

  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  const stale = isResourceStale(loadedDeps, deps, data !== null);
  const error = errorState !== null && isResourceErrorCurrent(errorState.deps, deps) ? errorState.error : null;
  /** WEB-2: exposed to consumers instead of the raw `loading` state. */
  const loadingExposed = isResourceLoading(loading, refreshing, data !== null);

  useEffect(() => {
    if (!enabled) {
      // A disabled resource owns no request: clear both flags, otherwise an abort leaves
      // `refreshing` stuck true and the exposed `loading` would never settle (WEB-2).
      setLoading(false);
      setRefreshing(false);
      setErrorState(null);
      return;
    }
    const controller = new AbortController();
    inFlight.current = true;
    const requestDeps = deps;
    let active = true;
    // WEB-2: the skeleton belongs to "no payload to render", not to "first request ever".
    // A resource re-enabled after being switched off fetches again with `data === null`,
    // and consumers that key their state on `loading` must see the skeleton, not "not found".
    if (data === null) setLoading(true);
    else setRefreshing(true);
    // A retry or a dependency change starts clean; only this request may publish an error.
    setErrorState(null);

    loaderRef.current(controller.signal)
      .then((result) => {
        if (!active) return;
        setData(result);
        setLoadedDeps(requestDeps);
        setErrorState(null);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        if (cause instanceof DOMException && cause.name === 'AbortError') return;
        setErrorState({
          error: cause instanceof Error ? cause : new Error(String(cause)),
          deps: requestDeps,
        });
      })
      .finally(() => {
        if (!active) return;
        inFlight.current = false;
        setLoading(false);
        setRefreshing(false);
      });

    return () => {
      active = false;
      if (inFlight.current) inFlight.current = false;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, nonce, ...deps]);

  useEffect(() => {
    if (!enabled) {
      // A19: a resource switched off while the tab was hidden must not carry the stale
      // "was hidden" flag into its next enabled state — that fired an extra refresh on
      // top of the re-enable fetch.
      wasHidden.current = false;
      return;
    }
    // The cadence comes from the ref so a pollMs change restarts the interval without
    // reloading the resource (the load effect above does not depend on it).
    const intervalMs = pollRef.current;
    // A background tab stops polling; the first visible tick refreshes immediately so the
    // operator never reads a stale snapshot when they return. The flag is set before the
    // `intervalMs` guard below so enabling polling while hidden still catches up on return.
    if (!visible) {
      wasHidden.current = true;
      return;
    }
    if (!intervalMs || intervalMs <= 0) return;
    if (wasHidden.current) {
      wasHidden.current = false;
      setNonce((value) => value + 1);
    }
    const id = window.setInterval(() => {
      // A slow request must not be aborted by the next tick; skip until it settles.
      if (!inFlight.current) setNonce((value) => value + 1);
    }, intervalMs);
    return () => window.clearInterval(id);
    // `pollMs` is read from `pollRef`; including it only restarts the timer, never the loader.
  }, [enabled, pollMs, visible]);

  // Stable identity: consumers that memoise on this object must not re-render on
  // every parent render that produced no new payload.
  return useMemo(
    () => ({ data, error, loading: loadingExposed, refreshing, stale, refresh, setData }),
    [data, error, loadingExposed, refreshing, stale, refresh],
  );
}

/* --------------------------------------------------------------- visibility */

/**
 * WEB-18: one module-level visibility store serves every consumer. A full Logs page
 * mounts a relative-time cell per row, and a `visibilitychange` listener (plus a state
 * update) per cell is avoidable overhead. `document` is only touched inside `subscribe`,
 * so importing this module stays safe under SSR and in the node vitest environment.
 */
const visibilitySubscribers = new Set<() => void>();
let visibilityBound = false;
let visibilityValue = true;

function readVisible(): boolean {
  return typeof document === 'undefined' ? visibilityValue : !document.hidden;
}

function onVisibilityChange(): void {
  const next = readVisible();
  if (next === visibilityValue) return;
  visibilityValue = next;
  for (const listener of [...visibilitySubscribers]) listener();
}

function subscribeVisibility(listener: () => void): () => void {
  if (!visibilityBound && typeof document !== 'undefined') {
    visibilityValue = readVisible();
    document.addEventListener('visibilitychange', onVisibilityChange);
    visibilityBound = true;
  }
  visibilitySubscribers.add(listener);
  return () => {
    visibilitySubscribers.delete(listener);
  };
}

/** Tracks `document.hidden` so polling can pause while the tab is in the background. */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, readVisible, () => true);
}

/* ------------------------------------------------------------------ timers */

interface IntervalTicker {
  listeners: Set<() => void>;
  /** Shared clock value published to every `useNow` consumer of this interval. */
  now: number;
  timer: number | null;
  /** Set while the tab is hidden so the first visible event can catch up exactly once. */
  wasHidden: boolean;
}

/** WEB-18: one ticker per interval value, so 50 relative timestamps share one timer. */
const tickers = new Map<number, IntervalTicker>();
let tickersBound = false;
let serverNow: number | null = null;

function tickerFor(intervalMs: number): IntervalTicker {
  const existing = tickers.get(intervalMs);
  if (existing) return existing;
  const created: IntervalTicker = { listeners: new Set(), now: Date.now(), timer: null, wasHidden: false };
  tickers.set(intervalMs, created);
  return created;
}

function emitTicker(ticker: IntervalTicker): void {
  ticker.now = Date.now();
  for (const listener of [...ticker.listeners]) listener();
}

function startTicker(intervalMs: number, ticker: IntervalTicker): void {
  if (ticker.timer !== null || typeof window === 'undefined') return;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
  ticker.timer = window.setInterval(() => emitTicker(ticker), intervalMs);
}

function stopTicker(ticker: IntervalTicker): void {
  if (ticker.timer === null) return;
  window.clearInterval(ticker.timer);
  ticker.timer = null;
}

/** Hidden tabs stop every shared ticker and catch up in a single update on return. */
function onTickerVisibility(): void {
  const visible = readVisible();
  for (const [intervalMs, ticker] of tickers) {
    if (!visible) {
      if (ticker.timer !== null) {
        ticker.wasHidden = true;
        stopTicker(ticker);
      }
      continue;
    }
    if (!ticker.wasHidden) continue;
    ticker.wasHidden = false;
    emitTicker(ticker);
    startTicker(intervalMs, ticker);
  }
}

function bindTickers(): void {
  if (tickersBound) return;
  tickersBound = true;
  // Kept for the lifetime of the page: the store already owns a single DOM listener.
  subscribeVisibility(onTickerVisibility);
}

/** Subscribes a consumer to the shared ticker for `intervalMs`. */
function subscribeTicker(intervalMs: number, listener: () => void): () => void {
  bindTickers();
  const ticker = tickerFor(intervalMs);
  const first = ticker.listeners.size === 0;
  ticker.listeners.add(listener);
  if (first) {
    // A fresh consumer must not inherit the timestamp captured by a previous, unmounted
    // one, and a ticker that starts while the tab is hidden must catch up on return.
    ticker.wasHidden = !readVisible();
    ticker.now = Date.now();
    if (!ticker.wasHidden) startTicker(intervalMs, ticker);
  }
  return () => {
    ticker.listeners.delete(listener);
    if (ticker.listeners.size === 0) stopTicker(ticker);
  };
}

function getServerNow(): number {
  // Stable for the lifetime of a server render so hydration sees one consistent value.
  if (serverNow === null) serverNow = Date.now();
  return serverNow;
}

/**
 * Repeating timer that pauses while the tab is hidden and fires once when it becomes
 * visible again, so countdowns and relative timestamps are correct on return without
 * rendering a background tab every second. Consumers with the same `ms` share one timer.
 */
export function useInterval(callback: () => void, ms: number | null): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;
  useEffect(() => {
    if (ms === null || !Number.isFinite(ms) || ms <= 0) return;
    return subscribeTicker(ms, () => callbackRef.current());
  }, [ms]);
}

/** Ticking clock used by relative timestamps and cooldown countdowns. */
export function useNow(intervalMs = 1000): number {
  const subscribe = useCallback((onChange: () => void) => subscribeTicker(intervalMs, onChange), [intervalMs]);
  const getSnapshot = useCallback(() => tickerFor(intervalMs).now, [intervalMs]);
  const shared = useSyncExternalStore(subscribe, getSnapshot, getServerNow);
  // The shared clock outlives its consumers, so a consumer that mounts after the ticker
  // went idle would read that older timestamp for the first commit. Never report a time
  // earlier than this consumer's own mount; the next tick publishes the shared clock.
  const [mountedAt] = useState(() => Date.now());
  return Math.max(shared, mountedAt);
}

export function useDebounced<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(id);
  }, [value, delayMs]);
  return debounced;
}

/* --------------------------------------------------------------- clipboard */

export interface CopyState {
  copied: boolean;
  /** True after a copy attempt that neither the Clipboard API nor the legacy path completed. */
  failed: boolean;
  /** Resolves `true` only when the text actually reached the clipboard. Never rejects. */
  copy: (value: string) => Promise<boolean>;
}

/**
 * A16: the legacy fallback must run inside the click gesture, and its result is the copy
 * result. `document.execCommand` is deprecated but remains the only synchronous path when
 * `navigator.clipboard` is missing or refuses (Safari, non-secure context, unfocused tab).
 */
function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.top = '0';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  area.setSelectionRange(0, area.value.length);
  try {
    return document.execCommand('copy') === true;
  } finally {
    area.remove();
  }
}

function copyEnvironment(): CopyEnvironment {
  const clipboard = typeof navigator === 'undefined' ? null : navigator.clipboard;
  return {
    clipboard: clipboard && typeof clipboard.writeText === 'function' ? clipboard : null,
    legacyCopy,
  };
}

export function useCopy(resetMs = 1600): CopyState {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = useCallback(
    async (value: string): Promise<boolean> => {
      const ok = await copyWithFallback(value, copyEnvironment());
      setCopied(ok);
      setFailed(!ok);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        setCopied(false);
        setFailed(false);
      }, resetMs);
      return ok;
    },
    [resetMs],
  );

  return { copied, failed, copy };
}

/* ------------------------------------------------------------- misc helpers */

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}
