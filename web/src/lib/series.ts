/**
 * Pure bucket/tooltip selection for time-series charts. Dependency-free so the
 * nearest-bucket rule can be unit tested in the node vitest environment.
 */

export interface SeriesPoint {
  t: number;
}

/**
 * Index of the bucket whose timestamp is closest to `targetTime`. Returns `0` for an
 * empty series and the single point when the series is degenerate, so callers can index
 * the series without a separate guard.
 */
export function nearestSeriesIndex(points: ReadonlyArray<SeriesPoint>, targetTime: number): number {
  if (points.length === 0) return 0;
  if (!Number.isFinite(targetTime)) return 0;
  let nearest = 0;
  let distance = Number.POSITIVE_INFINITY;
  for (let index = 0; index < points.length; index += 1) {
    const current = Math.abs(points[index]!.t - targetTime);
    if (current < distance) {
      distance = current;
      nearest = index;
    }
  }
  return nearest;
}
