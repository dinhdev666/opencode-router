/**
 * B-23: the active saved view is a function of the URL filters, not separate component
 * state. Back/Forward and drill-down links change the URL without touching local state,
 * which left the select advertising a view the page was no longer showing. Pure so the
 * canonical comparison is unit tested.
 */
import { parseLogFilters, serializeLogFilters, type LogFilters } from './log-filter.js';

export interface SavedViewLike {
  name: string;
  query: string;
}

/** Canonical query string for a saved view, tolerant of parameter order/defaults. */
export function normalizeSavedViewQuery(query: string): string {
  return serializeLogFilters(parseLogFilters(new URLSearchParams(query))).toString();
}

/** Name of the saved view whose filters equal the current filters, or `''`. */
export function matchingSavedView(views: ReadonlyArray<SavedViewLike>, filters: LogFilters): string {
  const current = serializeLogFilters(filters).toString();
  return views.find((view) => normalizeSavedViewQuery(view.query) === current)?.name ?? '';
}
