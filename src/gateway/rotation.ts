import type { ProviderRow } from '../types.js';

/**
 * In-memory round-robin cursor. Requests start at the next enabled provider so
 * load is spread across the whole candidate set.
 */
let cursor = 0;

export function resetRotationCursor(value = 0): void {
  cursor = value;
}

export function enabledProviders(providers: ProviderRow[]): ProviderRow[] {
  return providers.filter((provider) => provider.enabled);
}

export interface ProviderRotation {
  /** Providers to try, in attempt order. */
  candidates: ProviderRow[];
  /** True when every candidate was cooling down and this is a best-effort fallback. */
  cooldownFallback: boolean;
}

/**
 * Rotation + failover order for one request.
 *
 * - candidates: enabled providers ordered by `priority` asc then `created_at` asc
 *   (the repo query already guarantees that order).
 * - the list is rotated so the first candidate is the next one after the cursor.
 * - providers whose `cooldown_until` is in the future are skipped; when every
 *   candidate is cooling down the least-cooling one goes first so the gateway
 *   still has a chance instead of failing outright (`cooldownFallback`).
 */
export function orderProviders(providers: ProviderRow[], now = Date.now()): ProviderRotation {
  const enabled = enabledProviders(providers);
  if (enabled.length === 0) return { candidates: [], cooldownFallback: false };
  const start = cursor % enabled.length;
  cursor = (start + 1) % enabled.length;
  const rotated = [...enabled.slice(start), ...enabled.slice(0, start)];
  const warm = rotated.filter((provider) => provider.cooldownUntil === null || provider.cooldownUntil <= now);
  if (warm.length > 0) return { candidates: warm, cooldownFallback: false };
  const leastCooling = [...rotated].sort((a, b) => (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0));
  return { candidates: leastCooling, cooldownFallback: true };
}
