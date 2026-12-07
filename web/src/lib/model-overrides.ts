/**
 * Optimistic enable/disable override policy for the Models table (A15).
 *
 * The override lives outside the polled `/models` payload so a poll that resolves
 * mid-PATCH cannot flip the switch back to the pre-PATCH row. It may only be dropped once
 * the payload actually carries the value the operator just set, otherwise the switch
 * visibly reverts until the next poll.
 */

export interface EnableRow {
  id: string;
  enabled: boolean;
}

/**
 * Drops overrides the server payload has caught up with (and overrides for rows that no
 * longer exist). An override whose row still reports the previous value survives — that
 * payload may have been produced before the PATCH settled. Returns the input object when
 * nothing changed, so a poll with no disagreement does not force a re-render.
 */
export function reconcileEnabledOverrides(
  overrides: Record<string, boolean>,
  rows: ReadonlyArray<EnableRow>,
): Record<string, boolean> {
  const byId = new Map(rows.map((row) => [row.id, row.enabled]));
  let changed = false;
  const next: Record<string, boolean> = {};
  for (const [id, value] of Object.entries(overrides)) {
    const serverValue = byId.get(id);
    if (serverValue === undefined) {
      // The row is gone (deleted / filtered out of the catalog): no switch renders it.
      changed = true;
      continue;
    }
    if (serverValue === value) {
      changed = true;
      continue;
    }
    next[id] = value;
  }
  return changed ? next : overrides;
}