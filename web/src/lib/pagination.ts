/**
 * Page-size option policy for `Pagination`. Dependency-free so the rule is unit-testable
 * in the node vitest environment.
 */

/**
 * WEB-5: the option list must always contain the active size. Logs reads `size` from the
 * URL and accepts any positive integer, so a value outside the presets rendered a
 * selection-less `<select>` — the operator could not tell which page size was in effect
 * and the visible row count contradicted the control. The extra value is inserted in
 * ascending order so the control still reads like a size ladder.
 *
 * A malformed size never reaches the markup: the presets are returned untouched.
 */
export function pageSizeOptions(presets: ReadonlyArray<number>, pageSize: number): number[] {
  if (!Number.isInteger(pageSize) || pageSize <= 0) return [...presets];
  if (presets.includes(pageSize)) return [...presets];
  return [...presets, pageSize].sort((a, b) => a - b);
}
