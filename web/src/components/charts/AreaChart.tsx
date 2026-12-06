import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { formatAxisTime, formatCompact } from '../../lib/format';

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
}: AreaChartProps): ReactNode {
  const [containerRef, width] = useElementWidth<HTMLDivElement>();
  const gradientId = useId().replace(/:/g, '');
  const secondaryGradientId = useId().replace(/:/g, '');
  const [hover, setHover] = useState<number | null>(null);

  const pad = { top: 14, right: 10, bottom: 22, left: 38 };
  const innerWidth = Math.max(10, width - pad.left - pad.right);
  const innerHeight = Math.max(10, height - pad.top - pad.bottom);

  const span = points.length > 1 ? points[points.length - 1]!.t - points[0]!.t : 0;
  const labelFor = useCallback(
    (t: number) => (formatLabel ? formatLabel(t) : formatAxisTime(t, span)),
    [formatLabel, span],
  );

  const maxValue = Math.max(
    1,
    ...points.map((point) => Math.max(point.value, point.secondary ?? 0)),
  );
  const step = points.length > 1 ? innerWidth / (points.length - 1) : 0;
  const xFor = (index: number): number => pad.left + index * step;
  const yFor = (value: number): number => pad.top + innerHeight - (value / maxValue) * innerHeight;

  const primary = points.map((point, index) => ({ x: xFor(index), y: yFor(point.value) }));
  const secondary = points.map((point, index) => ({ x: xFor(index), y: yFor(point.secondary ?? 0) }));

  const primaryPath = smoothPath(primary);
  const areaPath =
    primary.length > 0
      ? `${primaryPath} L${primary[primary.length - 1]!.x.toFixed(2)},${(pad.top + innerHeight).toFixed(2)} L${primary[0]!.x.toFixed(2)},${(pad.top + innerHeight).toFixed(2)} Z`
      : '';

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => ({
    value: maxValue * ratio,
    y: pad.top + innerHeight - ratio * innerHeight,
  }));

  const tickCount = Math.min(5, Math.max(2, points.length));
  const xTicks =
    points.length > 1
      ? Array.from({ length: tickCount }).map((_, index) => {
          const pointIndex = Math.round((index / (tickCount - 1)) * (points.length - 1));
          return { index: pointIndex, x: xFor(pointIndex), t: points[pointIndex]!.t };
        })
      : [];

  const hovered = hover !== null ? points[hover] ?? null : null;

  return (
    <div ref={containerRef} className={`relative w-full ${className}`} style={{ height }}>
      {points.length === 0 ? (
        <div className="flex h-full items-center justify-center text-[12.5px] t-subtle">{emptyHint}</div>
      ) : (
        <svg
          width="100%"
          height={height}
          viewBox={`0 0 ${Math.max(width, 1)} ${height}`}
          role="img"
          aria-label={`${primaryLabel} over time`}
          onMouseLeave={() => setHover(null)}
          onMouseMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const relative = event.clientX - rect.left - pad.left;
            if (step <= 0) {
              setHover(0);
              return;
            }
            const index = Math.max(0, Math.min(points.length - 1, Math.round(relative / step)));
            setHover(index);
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

          {points.some((point) => (point.secondary ?? 0) > 0) ? (
            <>
              <path
                d={`${smoothPath(secondary)} L${secondary[secondary.length - 1]!.x.toFixed(2)},${(pad.top + innerHeight).toFixed(2)} L${secondary[0]!.x.toFixed(2)},${(pad.top + innerHeight).toFixed(2)} Z`}
                fill={`url(#${secondaryGradientId})`}
              />
              <path d={smoothPath(secondary)} fill="none" stroke="var(--err)" strokeWidth={1.35} strokeDasharray="4 3" strokeLinejoin="round" />
            </>
          ) : null}

          {xTicks.map((tick) => (
            <text key={`${tick.index}-${tick.x}`} x={tick.x} y={height - 6} textAnchor="middle" fontSize={10} fill="var(--fg-subtle)" className="num">
              {labelFor(tick.t)}
            </text>
          ))}

          {hover !== null && points[hover] ? (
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
              <circle cx={xFor(hover)} cy={yFor(points[hover]!.value)} r={4} fill="var(--bg)" stroke="var(--fg)" strokeWidth={2} />
              {points[hover]!.secondary !== undefined ? (
                <circle cx={xFor(hover)} cy={yFor(points[hover]!.secondary ?? 0)} r={3} fill="var(--bg)" stroke="var(--err)" strokeWidth={1.75} />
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