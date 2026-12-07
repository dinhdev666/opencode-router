/**
 * Staleness policy for `useResource`. Dependency-free so the rule can be unit tested in
 * the node vitest environment.
 *
 * `useResource` keeps the previous payload across a dependency change so a background
 * refresh does not flash an empty pane. Consumers must not render that payload under the
 * new key though: switching the Overview window from 24h to 1h and re-bucketing the old
 * series at 1-minute resolution prints stale totals under a new label.
 */

/**
 * Element-wise dependency comparison. `useResource` call sites pass primitives or a
 * serialized query string, so `Object.is` is the exact identity the effect uses.
 */
export function sameDeps(a: ReadonlyArray<unknown>, b: ReadonlyArray<unknown>): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (!Object.is(a[index], b[index])) return false;
  }
  return true;
}

/**
 * True when the held payload was loaded for a different dependency list. No payload (or
 * no completed load yet) is never stale: there is nothing misleading to render.
 */
export function isResourceStale(
  loadedDeps: ReadonlyArray<unknown> | null,
  currentDeps: ReadonlyArray<unknown>,
  hasData: boolean,
): boolean {
  if (!hasData || loadedDeps === null) return false;
  return !sameDeps(loadedDeps, currentDeps);
}
