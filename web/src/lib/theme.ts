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
  return readStored() ?? 'dark';
}

function emit(): void {
  for (const listener of listeners) listener();
}

/** Applies the theme to <html> (`.dark` class) and persists it. */
export function applyTheme(theme: Theme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.dataset.theme = theme;
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    /* storage unavailable (private mode) — theme still applies for this session */
  }
  emit();
}

export function setTheme(theme: Theme): void {
  applyTheme(theme);
}

export function toggleTheme(): Theme {
  const next: Theme = getTheme() === 'dark' ? 'light' : 'dark';
  applyTheme(next);
  return next;
}

/** Called once from main.tsx before React renders. */
export function initTheme(): Theme {
  const theme = readStored() ?? 'dark';
  if (typeof document !== 'undefined') {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    document.documentElement.dataset.theme = theme;
  }
  if (!readStored() && typeof window !== 'undefined') {
    // Follow the OS only until the user makes an explicit choice.
    try {
      window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
        if (readStored()) return;
        applyTheme(systemTheme());
      });
    } catch {
      /* ignore */
    }
  }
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
