import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { formatAxisTime, formatCompact } from '../../lib/format';
import { nearestSeriesIndex } from '../../lib/series';
import { summariseSeries } from '../../lib/chart-summary';

export interface AreaPoint {
  t: number;
  value: number;
  secondary?: number;
}

/** Measures a container so the chart can be drawn in real pixels (crisp strokes). */
function useElementWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = (): void => setWidth(element.clientWidth);
    update();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', update);
      return () => window.removeEventListener('resize', update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return [ref, width];
}

/**
 * Stats repositories return only non-empty buckets. Without zero-filling those
 * samples the chart would compress long idle stretches into a straight segment, so
 * interior gaps are padded whenever the samples sit exactly on a known bucket grid.
 */
function fillGaps(points: AreaPoint[], bucketMs?: number): AreaPoint[] {
  if (points.length < 2) return [...points];
  const sorted = [...points].sort((a, b) => a.t - b.t);
  const t0 = sorted[0]!.t;
  const t1 = sorted[sorted.length - 1]!.t;
  let step = bucketMs && bucketMs > 0 ? bucketMs : Number.POSITIVE_INFINITY;
  if (!Number.isFinite(step)) {
    for (let index = 1; index < sorted.length; index += 1) {
      step = Math.min(step, sorted[index]!.t - sorted[index - 1]!.t);
    }
  }
  if (!Number.isFinite(step) || step <= 0) return sorted;
  // Irregular timestamps would make zero-filling invent data; leave them untouched.
  if (sorted.some((point) => (point.t - t0) % step !== 0)) return sorted;
  const count = Math.floor((t1 - t0) / step) + 1;
  if (count <= sorted.length || count > 2000) return sorted;
  const byTime = new Map(sorted.map((point) => [point.t, point]));
  const hasSecondary = sorted.some((point) => point.secondary !== undefined);
  const dense: AreaPoint[] = [];
  for (let index = 0; index < count; index += 1) {
    const t = t0 + index * step;
    dense.push(byTime.get(t) ?? { t, value: 0, secondary: hasSecondary ? 0 : undefined });
  }
  return dense;
}

function smoothPath(points: Array<{ x: number; y: number }>): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M${points[0]!.x},${points[0]!.y}`;
  let path = `M${points[0]!.x.toFixed(2)},${points[0]!.y.toFixed(2)}`;
  for (let index = 0; index < points.length - 1; index += 1) {
    const current = points[index]!;
    const next = points[index + 1]!;
    const controlX = (current.x + next.x) / 2;
    path += ` C${controlX.toFixed(2)},${current.y.toFixed(2)} ${controlX.toFixed(2)},${next.y.toFixed(2)} ${next.x.toFixed(2)},${next.y.toFixed(2)}`;
  }
  return path;
}

export interface AreaChartProps {
  points: AreaPoint[];
  height?: number;
  /**
   * Expected spacing between samples (ms). When set, missing buckets between the
   * first and last sample are filled with zeros so the x axis stays linear in time.
   */
  bucketMs?: number;
  formatValue?: (value: number) => string;
  formatLabel?: (t: number) => string;
  primaryLabel?: string;
  secondaryLabel?: string;
  className?: string;
  emptyHint?: string;
}

/**
 * Hand-written SVG area chart: gradient fill, dashed grid, hover crosshair and tooltip.
 * `secondary` renders as a second, thinner series (errors) on the same axis.
 */
export function AreaChart({
  points,
  height = 220,
  formatValue = formatCompact,
  formatLabel,
  primaryLabel = 'Requests',
  secondaryLabel = 'Errors',
  className = '',
  emptyHint = 'No traffic in this window yet',
  bucketMs,
}: AreaChartProps): ReactNode {
  const [containerRef, width] = useElementWidth<HTMLDivElement>();
  const gradientId = useId().replace(/:/g, '');
  const secondaryGradientId = useId().replace(/:/g, '');
  const [hover, setHover] = useState<number | null>(null);

  const series = useMemo(() => fillGaps(points, bucketMs), [points, bucketMs]);

  const pad = useMemo(() => ({ top: 14, right: 10, bottom: 22, left: 38 }), []);
  // W15: only the hover index changes on mousemove. Geometry, paths and ticks depend on
  // the data and the measured box alone, so they are computed once per payload instead of
  // once per hover (up to 1441 points x 2 series).
  const maxValue = useMemo(
    () => Math.max(1, ...series.map((point) => Math.max(point.value, point.secondary ?? 0))),
    [series],
  );
  const geometry = useMemo(() => {
    const innerWidth = Math.max(10, width - pad.left - pad.right);
    const innerHeight = Math.max(10, height - pad.top - pad.bottom);

    // Sample positions come from the timestamps, not the array index: sparse buckets
    // must keep their real spacing on the time axis.
    const t0 = series.length > 0 ? series[0]!.t : 0;
    const t1 = series.length > 0 ? series[series.length - 1]!.t : 0;
    const span = t1 - t0;
    const xForTime = (t: number): number => (span > 0 ? pad.left + ((t - t0) / span) * innerWidth : pad.left);
    const xFor = (index: number): number => {
      const point = series[index];
      return point ? xForTime(point.t) : pad.left;
    };
    const yFor = (value: number): number => pad.top + innerHeight - (value / maxValue) * innerHeight;

    const primary = series.map((point) => ({ x: xForTime(point.t), y: yFor(point.value) }));
    const secondary = series.map((point) => ({ x: xForTime(point.t), y: yFor(point.secondary ?? 0) }));

    const baseline = (pad.top + innerHeight).toFixed(2);
    const primaryPath = smoothPath(primary);
    const areaPath =
      primary.length > 0
        ? `${primaryPath} L${primary[primary.length - 1]!.x.toFixed(2)},${baseline} L${primary[0]!.x.toFixed(2)},${baseline} Z`
        : '';
    const secondaryPath = smoothPath(secondary);
    const secondaryAreaPath =
      secondary.length > 0
        ? `${secondaryPath} L${secondary[secondary.length - 1]!.x.toFixed(2)},${baseline} L${secondary[0]!.x.toFixed(2)},${baseline} Z`
        : '';

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
      value: maxValue * ratio,
      y: pad.top + innerHeight - ratio * innerHeight,
    }));

    const tickCount = Math.min(5, Math.max(2, series.length));
    const xTicks =
      series.length > 1
        ? Array.from({ length: tickCount }).map((_, index) => {
            const pointIndex = Math.round((index / (tickCount - 1)) * (series.length - 1));
            return { index: pointIndex, x: xFor(pointIndex), t: series[pointIndex]!.t };
          })
        : [];

    return {
      innerWidth,
      innerHeight,
      t0,
      span,
      xFor,
      yFor,
      primaryPath,
      areaPath,
      secondaryPath,
      secondaryAreaPath,
      hasSecondary: series.some((point) => (point.secondary ?? 0) > 0),
      yTicks,
      xTicks,
    };
  }, [series, width, height, maxValue, pad]);

  const {
    innerWidth,
    innerHeight,
    t0,
    span,
    xFor,
    yFor,
    primaryPath,
    areaPath,
    secondaryPath,
    secondaryAreaPath,
    hasSecondary,
    yTicks,
    xTicks,
  } = geometry;

  const labelFor = useCallback(
    (t: number) => (formatLabel ? formatLabel(t) : formatAxisTime(t, span)),
    [formatLabel, span],
  );

  // A17: values must be readable without hovering; the accessible name carries totals,
  // peak and the newest bucket while the pointer tooltip stays as a visual affordance.
  const summary = useMemo(
    () =>
      summariseSeries(series, {
        formatValue,
        formatLabel: labelFor,
        primaryLabel,
        secondaryLabel,
      }),
    [series, formatValue, labelFor, primaryLabel, secondaryLabel],
  );

  const hovered = hover !== null ? series[hover] ?? null : null;

  return (
    <div ref={containerRef} className={`relative w-full ${className}`} style={{ height }}>
      {series.length === 0 ? (
        <div className="flex h-full items-center justify-center text-[12.5px] t-subtle">{emptyHint}</div>
      ) : (
        <svg
          width="100%"
          height={height}
          viewBox={`0 0 ${Math.max(width, 1)} ${height}`}
          role="img"
          aria-label={summary}
          onMouseLeave={() => setHover(null)}
          onMouseMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const relative = event.clientX - rect.left - pad.left;
            if (span <= 0 || series.length === 1) {
              setHover(0);
              return;
            }
            const target = t0 + (Math.max(0, Math.min(innerWidth, relative)) / innerWidth) * span;
            setHover(nearestSeriesIndex(series, target));
          }}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--fg)" stopOpacity="0.24" />
              <stop offset="60%" stopColor="var(--fg)" stopOpacity="0.06" />
              <stop offset="100%" stopColor="var(--fg)" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={secondaryGradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--err)" stopOpacity="0.22" />
              <stop offset="100%" stopColor="var(--err)" stopOpacity="0" />
            </linearGradient>
          </defs>

          {yTicks.map((tick) => (
            <g key={tick.y}>
              <line
                x1={pad.left}
                x2={pad.left + innerWidth}
                y1={tick.y}
                y2={tick.y}
                stroke="var(--chart-grid)"
                strokeWidth={1}
                strokeDasharray={tick.value === 0 ? undefined : '3 5'}
              />
              <text x={pad.left - 8} y={tick.y + 3.5} textAnchor="end" fontSize={10} fill="var(--fg-subtle)" className="num">
                {formatValue(tick.value)}
              </text>
            </g>
          ))}

          {areaPath ? <path d={areaPath} fill={`url(#${gradientId})`} /> : null}
          {primaryPath ? (
            <path d={primaryPath} fill="none" stroke="var(--fg)" strokeWidth={1.75} strokeLinejoin="round" strokeLinecap="round" />
          ) : null}

          {hasSecondary ? (
            <>
              <path d={secondaryAreaPath} fill={`url(#${secondaryGradientId})`} />
              <path d={secondaryPath} fill="none" stroke="var(--err)" strokeWidth={1.35} strokeDasharray="4 3" strokeLinejoin="round" />
            </>
          ) : null}

          {xTicks.map((tick) => (
            <text key={`${tick.index}-${tick.x}`} x={tick.x} y={height - 6} textAnchor="middle" fontSize={10} fill="var(--fg-subtle)" className="num">
              {labelFor(tick.t)}
            </text>
          ))}

          {hover !== null && series[hover] ? (
            <g>
              <line
                x1={xFor(hover)}
                x2={xFor(hover)}
                y1={pad.top}
                y2={pad.top + innerHeight}
                stroke="var(--border-strong)"
                strokeWidth={1}
                strokeDasharray="3 3"
              />
              <circle cx={xFor(hover)} cy={yFor(series[hover]!.value)} r={4} fill="var(--bg)" stroke="var(--fg)" strokeWidth={2} />
              {series[hover]!.secondary !== undefined ? (
                <circle cx={xFor(hover)} cy={yFor(series[hover]!.secondary ?? 0)} r={3} fill="var(--bg)" stroke="var(--err)" strokeWidth={1.75} />
              ) : null}
            </g>
          ) : null}
        </svg>
      )}

      {hovered ? (
        <div
          className="chart-tip"
          style={{
            left: `${xFor(hover ?? 0)}px`,
            top: `${Math.max(18, yFor(hovered.value))}px`,
          }}
        >
          <p className="t-subtle num">{labelFor(hovered.t)}</p>
          <p className="mt-0.5 flex items-center gap-1.5 t-fg">
            <span className="dot" style={{ background: 'var(--fg)' }} aria-hidden />
            {primaryLabel} <span className="num font-medium">{formatCompact(hovered.value)}</span>
          </p>
          {hovered.secondary !== undefined ? (
            <p className="mt-0.5 flex items-center gap-1.5 t-muted">
              <span className="dot" style={{ background: 'var(--err)' }} aria-hidden />
              {secondaryLabel} <span className="num">{formatCompact(hovered.secondary)}</span>
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}