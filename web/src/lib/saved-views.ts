/**
 * C-05: named Logs views persisted in `localStorage`. The stored `query` is the exact Logs
 * query string the view was saved from, so applying a view round-trips through the URL
 * parser instead of duplicating the filter shape here.
 */

export interface SavedView {
  name: string;
  /** The exact query string the view was saved from, so applying it round-trips. */
  query: string;
  sort?: { key: 'ts' | 'status' | 'latencyMs' | 'totalTokens'; dir: 'asc' | 'desc' };
}

const VIEWS_STORAGE_KEY = 'opencode-router.logs.saved-views';
export const MAX_SAVED_VIEWS = 10;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function localStorageLike(): StorageLike | undefined {
  return (globalThis as { localStorage?: StorageLike }).localStorage;
}

function isSavedView(value: unknown): value is SavedView {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { name?: unknown }).name === 'string' &&
    typeof (value as { query?: unknown }).query === 'string'
    && ((value as { sort?: unknown }).sort === undefined ||
      (typeof (value as { sort?: { key?: unknown; dir?: unknown } }).sort?.key === 'string' &&
        ['ts', 'status', 'latencyMs', 'totalTokens'].includes(
          (value as { sort: { key: string } }).sort.key,
        ) &&
        ['asc', 'desc'].includes((value as { sort: { dir: string } }).sort.dir)))
  );
}

export function serializeSavedViews(views: readonly SavedView[]): string {
  return JSON.stringify(views.slice(0, MAX_SAVED_VIEWS), null, 2);
}

export function parseSavedViews(raw: string): SavedView[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(isSavedView)) return null;
    return parsed.slice(0, MAX_SAVED_VIEWS);
  } catch {
    return null;
  }
}

export function renameSavedView(views: readonly SavedView[], oldName: string, nextName: string): SavedView[] {
  const name = nextName.trim();
  if (!name || views.some((view) => view.name === name && view.name !== oldName)) return [...views];
  return views.map((view) => (view.name === oldName ? { ...view, name } : view));
}

export function readSavedViews(): SavedView[] {
  try {
    const raw = localStorageLike()?.getItem(VIEWS_STORAGE_KEY) ?? null;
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
    localStorageLike()?.setItem(VIEWS_STORAGE_KEY, JSON.stringify(views));
  } catch {
    /* ignore quota / private mode */
  }
}
