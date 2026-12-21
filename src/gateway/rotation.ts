import type { ProviderRow } from '../types.js';

export type RotationStrategy = 'round-robin' | 'priority' | 'random' | 'health';

const ROTATION_STRATEGIES: readonly RotationStrategy[] = ['round-robin', 'priority', 'random', 'health'];

/** Unknown or missing setting values fall back to the documented default. */
export function parseRotationStrategy(value: string | null): RotationStrategy {
  return value !== null && (ROTATION_STRATEGIES as readonly string[]).includes(value)
    ? (value as RotationStrategy)
    : 'round-robin';
}

/**
 * In-memory round-robin cursor. Requests start at the next enabled provider so
 * load is spread across the whole candidate set. Only `round-robin` uses it.
 */
let cursor = 0;

export function resetRotationCursor(value = 0): void {
  cursor = value;
}

function enabledProviders(providers: ProviderRow[]): ProviderRow[] {
  return providers.filter((provider) => provider.enabled);
}

/** Fisher-Yates shuffle on a copy; the cursor is meaningless for `random`. */
function shuffled(providers: ProviderRow[], random: () => number): ProviderRow[] {
  const items = [...providers];
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const current = items[index]!;
    items[index] = items[swap]!;
    items[swap] = current;
  }
  return items;
}

/** Test seam for the random strategy (A-15): production callers keep `Math.random`. */
export interface RotationOptions {
  random?: () => number;
  /**
   * G3: id of the provider that owns the requested model (`models.provider_id`). It is
   * tried first while every other enabled provider stays available as failover. Null
   * (manual/unknown models) keeps pure strategy rotation.
   */
  ownerProviderId?: string | null;
  /** Explicit cache/session affinity; owner preference wins when both are present. */
  stickyProviderId?: string | null;
}

/**
 * Puts the candidates in attempt order for the configured strategy:
 *
 * - `round-robin` rotates the list so it starts after the cursor (advancing it).
 * - `priority` keeps the repo order (priority asc, created_at asc) and ignores
 *   the cursor, so the highest-priority provider always goes first.
 * - `random` shuffles the candidates.
 */
function orderedProviders(
  providers: ProviderRow[],
  strategy: RotationStrategy = 'round-robin',
  random: () => number = Math.random,
): ProviderRow[] {
  if (providers.length === 0) return [];
  if (strategy === 'random') return shuffled(providers, random);
  if (strategy === 'health') {
    const rate = (provider: ProviderRow): number => {
      const total = provider.successCount + provider.failureCount;
      return total === 0 ? 1 : provider.successCount / total;
    };
    return [...providers].sort(
      (a, b) =>
        rate(b) - rate(a) ||
        (a.lastLatencyMs ?? Number.POSITIVE_INFINITY) - (b.lastLatencyMs ?? Number.POSITIVE_INFINITY) ||
        a.priority - b.priority,
    );
  }
  if (strategy === 'priority') return [...providers];
  const start = cursor % providers.length;
  cursor = (start + 1) % providers.length;
  return [...providers.slice(start), ...providers.slice(0, start)];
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
 * - enabled providers are ordered by the requested strategy;
 * - providers whose `cooldown_until` is in the future are skipped; when every
 *   candidate is cooling down the least-cooling one goes first so the gateway
 *   still has a chance instead of failing outright (`cooldownFallback`).
 */
export function orderProviders(
  providers: ProviderRow[],
  now = Date.now(),
  strategy: RotationStrategy = 'round-robin',
  options: RotationOptions = {},
): ProviderRotation {
  const enabled = enabledProviders(providers);
  if (enabled.length === 0) return { candidates: [], cooldownFallback: false };
  const ordered = orderedProviders(enabled, strategy, options.random);
  // G3: move the model's owning provider to the front so a vendor-specific model is not
  // routinely sent to another vendor (which answers 404/400 and burns no failover). The
  // remaining providers keep their strategy order, so failover still works.
  const preferredProviderId = options.ownerProviderId ?? options.stickyProviderId ?? null;
  const ownerIndex = preferredProviderId
    ? ordered.findIndex((entry) => entry.id === preferredProviderId)
    : -1;
  const preferred =
    ownerIndex > 0
      ? [ordered[ownerIndex]!, ...ordered.slice(0, ownerIndex), ...ordered.slice(ownerIndex + 1)]
      : ordered;
  const warm = preferred.filter((provider) => provider.cooldownUntil === null || provider.cooldownUntil <= now);
  if (warm.length > 0) return { candidates: warm, cooldownFallback: false };
  const leastCooling = [...preferred].sort((a, b) => (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0));
  return { candidates: leastCooling, cooldownFallback: true };
}
