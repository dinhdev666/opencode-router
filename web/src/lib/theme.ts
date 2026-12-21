import { useCallback, useSyncExternalStore } from 'react';
import {
  THEME_STORAGE_KEY,
  readStoredThemePreference,
  resolveTheme,
  type Theme,
  type ThemePreference,
} from './theme-preference.js';

export type { Theme, ThemePreference } from './theme-preference.js';

const STORAGE_KEY = THEME_STORAGE_KEY;
const listeners = new Set<() => void>();

/** Persisted preference, or `null` when the operator never chose one. */
function readStored(): ThemePreference | null {
  try {
    return readStoredThemePreference(localStorage);
  } catch {
    return null;
  }
}

/** Current preference; absence (and anything unknown) means follow the OS. */
function currentPreference(): ThemePreference {
  return readStored() ?? 'system';
}

function systemTheme(): Theme {
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function getTheme(): Theme {
  return resolveTheme(currentPreference(), systemTheme());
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
 * Applies the resolved theme to <html> (`.dark` class), keeps the `theme-color` meta in
 * sync and optionally persists the preference. F-04: `system`, `light` and `dark` are all
 * persistable choices; legacy stored `light`/`dark` values remain valid explicit choices.
 */
function apply(theme: Theme, persistPreference: ThemePreference | null): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.dataset.theme = theme;
  syncMetaColor(theme);
  if (persistPreference !== null) {
    try {
      localStorage.setItem(STORAGE_KEY, persistPreference);
    } catch {
      /* storage unavailable (private mode) — theme still applies for this session */
    }
  }
  emit();
}

/** Undoes the OS-theme subscription installed by `initTheme`/system mode (safe when unset). */
let detachSystemTheme: (() => void) | null = null;
let detachStorageWatch: (() => void) | null = null;

function watchStoredTheme(): void {
  detachStorageWatch?.();
  detachStorageWatch = null;
  if (typeof window === 'undefined') return;
  const onChange = (event: StorageEvent): void => {
    if (event.key !== STORAGE_KEY) return;
    applyPreference(readStored() ?? 'system');
  };
  window.addEventListener('storage', onChange);
  detachStorageWatch = () => window.removeEventListener('storage', onChange);
}

/**
 * A19: the OS-preference listener scans on every `initTheme()` (HMR, any future re-init),
 * stacking permanent media-query listeners. Keep the teardown so re-initialising or
 * switching to an explicit theme detaches the previous one instead of leaking it.
 */
function watchSystemTheme(): void {
  disposeTheme();
  if (typeof window === 'undefined') return;
  try {
    const media = window.matchMedia('(prefers-color-scheme: light)');
    const onChange = (): void => {
      // F-04: only system mode follows the OS; an explicit light/dark choice wins.
      if (currentPreference() !== 'system') return;
      apply(systemTheme(), null);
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

/** Applies and persists an explicit preference, including a return to `system`. */
function applyPreference(preference: ThemePreference): void {
  // Subscribe to OS changes only in system mode; explicit choices detach the listener.
  if (preference === 'system') watchSystemTheme();
  else disposeTheme();
  apply(resolveTheme(preference, systemTheme()), preference);
}

/** Called once from main.tsx before React renders. */
export function initTheme(): Theme {
  disposeTheme();
  watchStoredTheme();
  const stored = readStored();
  const preference = stored ?? 'system';
  const theme = resolveTheme(preference, systemTheme());
  // Never rewrite storage here: legacy light/dark stay untouched and an unchosen install
  // keeps following the OS without persisting a preference until the operator picks one.
  apply(theme, null);
  if (preference === 'system') watchSystemTheme();
  return theme;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): {
  theme: Theme;
  preference: ThemePreference;
  setTheme: (theme: Theme) => void;
  setPreference: (preference: ThemePreference) => void;
  toggle: () => void;
} {
  const preference = useSyncExternalStore(
    subscribe,
    () => currentPreference(),
    () => 'system' as ThemePreference,
  );
  const theme = useSyncExternalStore(
    subscribe,
    () => getTheme(),
    () => 'dark' as Theme,
  );
  const setTheme = useCallback((next: Theme) => applyPreference(next), []);
  const setPreference = useCallback((next: ThemePreference) => applyPreference(next), []);
  const toggle = useCallback(() => {
    applyPreference(getTheme() === 'dark' ? 'light' : 'dark');
  }, []);
  return { theme, preference, setTheme, setPreference, toggle };
}
