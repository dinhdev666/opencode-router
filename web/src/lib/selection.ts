/**
 * Pure helpers for table/list selection. Dependency-free so the pruning rule is unit
 * testable: ids that are no longer part of the visible result set must never stay
 * selected, otherwise a bulk action hits rows the operator cannot see.
 */

/** Drops every selected id that is not part of `visible`, preserving the input order. */
export function pruneSelection(selected: readonly string[], visible: readonly string[]): string[] {
  if (selected.length === 0) return [];
  const allowed = new Set(visible);
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const id of selected) {
    if (!allowed.has(id) || seen.has(id)) continue;
    seen.add(id);
    kept.push(id);
  }
  return kept;
}

/** True when every visible id is selected (and there is at least one). */
export function isAllSelected(selected: readonly string[], visible: readonly string[]): boolean {
  if (visible.length === 0) return false;
  const current = new Set(selected);
  return visible.every((id) => current.has(id));
}
