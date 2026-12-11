/**
 * C-05: named Logs views persisted in `localStorage`. The stored `query` is the exact Logs
 * query string the view was saved from, so applying a view round-trips through the URL
 * parser instead of duplicating the filter shape here.
 */

export interface SavedView {
  name: string;
  /** The exact query string the view was saved from, so applying it round-trips. */
  query: string;
}

const VIEWS_STORAGE_KEY = 'opencode-router.logs.saved-views';
export const MAX_SAVED_VIEWS = 10;

function isSavedView(value: unknown): value is SavedView {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { query?: unknown }).query === 'string'
  );
}

export function readSavedViews(): SavedView[] {
  try {
    const raw = window.localStorage.getItem(VIEWS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isSavedView).slice(0, MAX_SAVED_VIEWS);
  } catch {
    return [];
  }
}

export function writeSavedViews(views: SavedView[]): void {
  try {
    window.localStorage.setItem(VIEWS_STORAGE_KEY, JSON.stringify(views));
  } catch {
    /* ignore quota / private mode */
  }
}