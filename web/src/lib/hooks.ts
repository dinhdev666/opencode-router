import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';

/* --------------------------------------------------------------- resources */

export interface Resource<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  refreshing: boolean;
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

  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [refreshing, setRefreshing] = useState(false);
  const [nonce, setNonce] = useState(0);
  const loadedOnce = useRef(false);
  const wasHidden = useRef(false);
  const visible = useDocumentVisible();

  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    if (!enabled) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let active = true;
    const first = !loadedOnce.current;
    if (first) setLoading(true);
    else setRefreshing(true);

    loaderRef.current(controller.signal)
      .then((result) => {
        if (!active) return;
        loadedOnce.current = true;
        setData(result);
        setError(null);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        if (cause instanceof DOMException && cause.name === 'AbortError') return;
        setError(cause instanceof Error ? cause : new Error(String(cause)));
      })
      .finally(() => {
        if (!active) return;
        setLoading(false);
        setRefreshing(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, nonce, ...deps]);

  useEffect(() => {
    if (!enabled || !pollMs || pollMs <= 0) return;
    // Background tabs stop polling; the first visible tick refreshes immediately so the
    // operator never reads a stale snapshot when they return to the tab.
    if (!visible) {
      wasHidden.current = true;
      return;
    }
    if (wasHidden.current) {
      wasHidden.current = false;
      setNonce((value) => value + 1);
    }
    const id = window.setInterval(() => setNonce((value) => value + 1), pollMs);
    return () => window.clearInterval(id);
  }, [enabled, pollMs, visible]);

  // Stable identity: consumers that memoise on this object must not re-render on
  // every parent render that produced no new payload.
  return useMemo(
    () => ({ data, error, loading, refreshing, refresh, setData }),
    [data, error, loading, refreshing, refresh],
  );
}

/* --------------------------------------------------------------- visibility */

/** Tracks `document.hidden` so polling can pause while the tab is in the background. */
export function useDocumentVisible(): boolean {
  const [visible, setVisible] = useState(() => (typeof document === 'undefined' ? true : !document.hidden));
  useEffect(() => {
    const onChange = (): void => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

/* ------------------------------------------------------------------ timers */

/**
 * Repeating timer that pauses while the tab is hidden and fires once when it becomes
 * visible again, so countdowns and relative timestamps are correct on return without
 * rendering a background tab every second.
 */
export function useInterval(callback: () => void, ms: number | null): void {
  const callbackRef = useRef(callback);
  callbackRef.current = callback;
  const visible = useDocumentVisible();
  const wasHidden = useRef(false);
  useEffect(() => {
    if (ms === null || ms <= 0) return;
    if (!visible) {
      wasHidden.current = true;
      return;
    }
    if (wasHidden.current) {
      wasHidden.current = false;
      callbackRef.current();
    }
    const id = window.setInterval(() => callbackRef.current(), ms);
    return () => window.clearInterval(id);
  }, [ms, visible]);
}

/** Ticking clock used by relative timestamps and cooldown countdowns. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useInterval(() => setNow(Date.now()), intervalMs);
  return now;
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

export function useCopy(resetMs = 1600): { copied: boolean; copy: (value: string) => void } {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = useCallback(
    (value: string) => {
      const write = async (): Promise<void> => {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(value);
            return;
          }
        } catch {
          /* fall through to the legacy path */
        }
        const area = document.createElement('textarea');
        area.value = value;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.append(area);
        area.select();
        try {
          document.execCommand('copy');
        } finally {
          area.remove();
        }
      };
      void write().then(() => {
        setCopied(true);
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), resetMs);
      });
    },
    [resetMs],
  );

  return { copied, copy };
}

/* ------------------------------------------------------------- misc helpers */

export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => {
    try {
      return window.matchMedia(query).matches;
    } catch {
      return false;
    }
  });
  useEffect(() => {
    let list: MediaQueryList;
    try {
      list = window.matchMedia(query);
    } catch {
      return;
    }
    const handler = (event: MediaQueryListEvent): void => setMatches(event.matches);
    setMatches(list.matches);
    list.addEventListener('change', handler);
    return () => list.removeEventListener('change', handler);
  }, [query]);
  return matches;
}

export function useLocalStorage<T>(key: string, initial: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const update = useCallback(
    (next: T) => {
      setValue(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        /* ignore quota / private mode */
      }
    },
    [key],
  );
  return [value, update];
}

export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
  }, [title]);
}

export function useEscape(handler: () => void, active = true): void {
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  useEffect(() => {
    if (!active) return;
    const listener = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') handlerRef.current();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [active]);
}

/** Stable identity for arrays used as effect dependencies. */
export function useKeyList(values: ReadonlyArray<string | number>): string {
  return useMemo(() => values.join('|'), [values]);
}
