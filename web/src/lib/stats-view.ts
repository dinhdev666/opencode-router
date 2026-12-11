/**
 * Pure presentation rules for the stats KPIs. Dependency-free so the "unknown vs 0%"
 * distinction can be unit tested: a fresh page must never render a favourable default
 * such as `100.0%`.
 */

export interface SuccessRateTotals {
  requests: number;
  successRate: number;
}

/**
 * Fraction to render (0..1), or `null` when the value is not known yet — either the
 * payload is still in flight or the window genuinely contains no requests. Callers must
 * render a placeholder (`—`) for `null` instead of substituting a perfect score.
 */
export function successRateValue(
  totals: SuccessRateTotals | null | undefined,
  options: { loading?: boolean } = {},
): number | null {
  if (options.loading) return null;
  if (!totals) return null;
  if (!Number.isFinite(totals.requests) || totals.requests <= 0) return null;
  if (!Number.isFinite(totals.successRate)) return null;
  return Math.min(1, Math.max(0, totals.successRate));
}

/** True when the KPI must show its loading/empty placeholder rather than a number. */
export function isSuccessRatePlaceholder(
  totals: SuccessRateTotals | null | undefined,
  options: { loading?: boolean } = {},
): boolean {
  return successRateValue(totals, options) === null;
}

/**
 * Success fraction (0..1) for a provider row from its raw attempt counters. A provider
 * with no recorded attempts has never failed, so it reports a perfect score rather than
 * `NaN` — the "unknown vs 0%" placeholder distinction lives in `successRateValue`, which
 * gates on the loaded payload instead.
 */
export function successRateOf(successCount: number, failureCount: number): number {
  const total = successCount + failureCount;
  return total > 0 ? successCount / total : 1;
}
