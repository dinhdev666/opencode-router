/**
 * Pure owner-keyed busy helpers used by provider/key row actions. Unlike one shared
 * slot, finishing one key only removes that key and leaves unrelated in-flight rows active.
 */
export function startAction(active: ReadonlySet<string>, key: string): Set<string> | null {
  if (active.has(key)) return null;
  const next = new Set(active);
  next.add(key);
  return next;
}

export function finishAction(active: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(active);
  next.delete(key);
  return next;
}
