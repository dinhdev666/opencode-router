import { useCallback, useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light';

const STORAGE_KEY = 'okr-theme';
const listeners = new Set<() => void>();

function readStored(): Theme | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === 'light' || raw === 'dark' ? raw : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function getTheme(): Theme {
  return readStored() ?? systemTheme();
}

function emit(): void {
  for (const listener of listeners) listener();
}

const THEME_COLOR: Record<Theme, string> = { dark: '#07070a', light: '#f4f4f5' };

function syncMetaColor(theme: Theme): void {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = THEME_COLOR[theme];
}

/**
 * Applies the theme to <html> (`.dark` class), keeps the `theme-color` meta in sync
 * and optionally persists the choice. The OS-derived theme is applied but never
 * stored: the dashboard keeps following the OS until the user picks a theme explicitly.
 */
function apply(theme: Theme, persist: boolean): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.dataset.theme = theme;
  syncMetaColor(theme);
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      /* storage unavailable (private mode) — theme still applies for this session */
    }
  }
  emit();
}

/** Applies an explicit user choice and remembers it. */
export function applyTheme(theme: Theme): void {
  apply(theme, true);
}

export function setTheme(theme: Theme): void {
  applyTheme(theme);
}

/** Undoes the OS-theme subscription installed by `initTheme` (safe to call when unset). */
let detachSystemTheme: (() => void) | null = null;

/**
 * A19: the OS-preference listener used to be an anonymous closure added on every
 * `initTheme()` (HMR, any future re-init), stacking permanent media-query listeners. Keep
 * the teardown so re-initialising detaches the previous one instead of leaking it.
 */
function watchSystemTheme(): void {
  detachSystemTheme?.();
  detachSystemTheme = null;
  if (typeof window === 'undefined') return;
  try {
    const media = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (): void => {
      if (readStored()) return;
      apply(systemTheme(), false);
    };
    media.addEventListener('change', onChange);
    detachSystemTheme = () => media.removeEventListener('change', onChange);
  } catch {
    /* no matchMedia support — the theme still applies, it just stops following the OS */
  }
}

/** Removes the OS-theme listener; `initTheme()` calls this before subscribing again. */
export function disposeTheme(): void {
  detachSystemTheme?.();
  detachSystemTheme = null;
}

/** Called once from main.tsx before React renders. */
export function initTheme(): Theme {
  disposeTheme();
  const stored = readStored();
  const theme = stored ?? systemTheme();
  // Only an explicit choice is persisted, so a later OS switch still wins while unset.
  apply(theme, stored !== null);
  if (stored === null) watchSystemTheme();
  return theme;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): { theme: Theme; setTheme: (theme: Theme) => void; toggle: () => void } {
  const theme = useSyncExternalStore(
    subscribe,
    () => getTheme(),
    () => 'dark' as Theme,
  );
  const set = useCallback((next: Theme) => applyTheme(next), []);
  const toggle = useCallback(() => {
    applyTheme(getTheme() === 'dark' ? 'light' : 'dark');
  }, []);
  return { theme, setTheme: set, toggle };
}
