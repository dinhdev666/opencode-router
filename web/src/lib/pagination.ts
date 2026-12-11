/**
 * Page-size option policy for `Pagination`. Dependency-free so the rule is unit-testable
 * in the node vitest environment.
 */

/**
 * P07: the admin API parses a log query's `limit` as an integer in 1..500
 * (`src/admin/util.ts#parseLogQuery`), so a bigger option is a request the server answers
 * with 400. Any option above this ceiling — for example the 1000 row-size preset the Logs
 * selector once considered — is dropped here as well as rejected by `parseLogFilters`, so
 * the control can never offer a page size the server refuses.
 */
export const MAX_PAGE_SIZE = 500;

/**
 * WEB-5: the option list must always contain the active size. Logs reads `size` from the
 * URL, so a value outside the presets rendered a selection-less `<select>` — the operator
 * could not tell which page size was in effect and the visible row count contradicted the
 * control. The extra value is inserted in ascending order so the control still reads like
 * a size ladder.
 *
 * A malformed, non-positive or out-of-range size never reaches the markup: the usable
 * presets are returned untouched.
 */
export function pageSizeOptions(presets: ReadonlyArray<number>, pageSize: number): number[] {
  const usable = presets.filter((size) => Number.isInteger(size) && size >= 1 && size <= MAX_PAGE_SIZE);
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) return usable;
  if (usable.includes(pageSize)) return usable;
  return [...usable, pageSize].sort((a, b) => a - b);
}

/**
 * Number of pages the widget may navigate to. Callers whose server caps the offset window
 * (Logs) pass their own clamped count; without it the widget derived `ceil(total / pageSize)`
 * from a raw total and offered pages the admin API can never serve.
 *
 * A finite override always wins over the total — it is the caller's authoritative bound. A
 * malformed one is ignored rather than trusted, and the result is never below 1, so the
 * control always renders a usable "page / count" and never disables every control.
 */
export function paginationPageCount(
  total: number,
  pageSize: number,
  override?: number | null,
): number {
  if (override !== undefined && override !== null && Number.isFinite(override)) {
    return Math.max(1, Math.floor(override));
  }
  return Math.max(1, Math.ceil(total / pageSize));
}

/**
 * The rows of `page` for a table that holds its whole result set in memory (Keys, Models).
 *
 * Identical arithmetic to the three inlined copies it replaces: the page count is
 * `ceil(rows.length / pageSize)` floored at 1, the requested page is clamped into it, and
 * the slice is `[(page - 1) * pageSize, page * pageSize)`. Clamping keeps a page that a
 * filter just shrank from rendering an empty body.
 */
export function clientPage<T>(rows: readonly T[], page: number, pageSize: number): T[] {
  const pageCount = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, pageCount);
  return rows.slice((safePage - 1) * pageSize, safePage * pageSize);
}
