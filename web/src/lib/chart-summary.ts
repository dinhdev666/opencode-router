/**
 * Non-hover data summaries for the charts (A17). SPEC §4 "Dashboard hardening" requires
 * charts to expose their values without a pointer, so every chart renders an accessible
 * name built from these pure helpers (and per-point labels where a point can take focus).
 */

export interface SummaryDatum {
  label: string;
  value: number;
}

/** `"200: 12; 500: 3"` — the label/value pairs a bar chart draws. */
export function summariseBars(
  data: ReadonlyArray<SummaryDatum>,
  formatValue: (value: number) => string,
): string {
  if (data.length === 0) return 'no data';
  return data.map((datum) => `${datum.label}: ${formatValue(datum.value)}`).join('; ');
}

/** Accessible name of one focusable bar: label plus value, never hover-only. */
export function describeBar(datum: SummaryDatum, formatValue: (value: number) => string): string {
  return `${datum.label}: ${formatValue(datum.value)}`;
}

export interface SeriesPointLike {
  t: number;
  value: number;
  secondary?: number;
}

export interface SeriesSummaryOptions {
  formatValue: (value: number) => string;
  formatLabel: (t: number) => string;
  primaryLabel?: string;
  secondaryLabel?: string;
}

/**
 * Totals, peak and newest bucket for an area chart, so the series is readable from the
 * `aria-label` alone while the hover tooltip keeps working for pointer users.
 */
export function summariseSeries(
  points: ReadonlyArray<SeriesPointLike>,
  { formatValue, formatLabel, primaryLabel = 'Requests', secondaryLabel = 'Errors' }: SeriesSummaryOptions,
): string {
  if (points.length === 0) return `${primaryLabel} over time: no data in this window.`;

  let total = 0;
  let peak = 0;
  let secondaryTotal = 0;
  let hasSecondary = false;
  for (const point of points) {
    total += point.value;
    if (point.value > peak) peak = point.value;
    if (point.secondary !== undefined) {
      hasSecondary = true;
      secondaryTotal += point.secondary;
    }
  }

  const latest = points[points.length - 1]!;
  const parts = [
    `${primaryLabel} over time: ${formatValue(total)} total, ${formatValue(peak)} peak, ` +
      `latest ${formatValue(latest.value)} at ${formatLabel(latest.t)}.`,
  ];
  if (hasSecondary) {
    parts.push(
      `${secondaryLabel} total ${formatValue(secondaryTotal)}, latest ${formatValue(latest.secondary ?? 0)}.`,
    );
  }
  return parts.join(' ');
}
