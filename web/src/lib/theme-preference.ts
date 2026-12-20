/**
 * F-04: pure tri-state theme preference rules. Kept DOM-free so the stored-value
 * compatibility rules (legacy `light`/`dark`, default `system`) are unit testable under
 * the node vitest environment; `theme.ts` owns the DOM/localStorage side effects.
 */

export type Theme = 'dark' | 'light';
export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'okr-theme';

export const THEME_PREFERENCES: readonly ThemePreference[] = ['system', 'light', 'dark'];

/** Maps any stored value onto a preference; unknown or missing values follow the OS. */
export function normalizeThemePreference(raw: string | null | undefined): ThemePreference {
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : 'system';
}

/** Resolves the applied theme: explicit light/dark win, `system` defers to the OS. */
export function resolveTheme(preference: ThemePreference, systemTheme: Theme): Theme {
  return preference === 'system' ? systemTheme : preference;
}

/** Minimal storage shape so tests can pass a fake without a DOM. */
export interface ThemeStorageLike {
  getItem(key: string): string | null;
}

/**
 * Reads the persisted preference. Returns `null` when nothing (or an unrecognized value)
 * is stored so the caller can tell "never chose" from an explicit `system` choice.
 */
export function readStoredThemePreference(storage: ThemeStorageLike | null | undefined): ThemePreference | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : null;
  } catch {
    return null;
  }
}
