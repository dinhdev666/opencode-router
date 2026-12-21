/** Per-provider in-flight bulkhead. In-memory by design; restarts reset the slots. */
const active = new Map<string, number>();

export function acquireProviderSlot(providerId: string, maxConcurrency: number): (() => void) | null {
  if (!Number.isFinite(maxConcurrency) || maxConcurrency <= 0) return () => undefined;
  const current = active.get(providerId) ?? 0;
  if (current >= maxConcurrency) return null;
  active.set(providerId, current + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = Math.max(0, (active.get(providerId) ?? 1) - 1);
    if (next === 0) active.delete(providerId);
    else active.set(providerId, next);
  };
}

export function activeProviderSlots(providerId?: string): number {
  return providerId === undefined ? [...active.values()].reduce((sum, value) => sum + value, 0) : active.get(providerId) ?? 0;
}

export function resetProviderSlots(): void {
  active.clear();
}
