import { useMemo, useState, type ReactNode } from 'react';
import { formatCompact } from '../../lib/format';

export interface DonutSlice {
  label: string;
  value: number;
  color?: string;
}

const FALLBACK_COLORS = ['var(--fg)', 'var(--fg-muted)', 'var(--fg-subtle)', 'var(--border-strong)', 'var(--ok)', 'var(--warn)'];

export function Donut({
  slices,
  size = 168,
  thickness = 16,
  centerLabel = 'Total',
  formatValue = formatCompact,
  className = '',
}: {
  slices: DonutSlice[];
  size?: number;
  thickness?: number;
  centerLabel?: string;
  formatValue?: (value: number) => string;
  className?: string;
}): ReactNode {
  const [active, setActive] = useState<number | null>(null);

  const total = useMemo(() => slices.reduce((sum, slice) => sum + Math.max(0, slice.value), 0), [slices]);
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;
  const center = size / 2;

  const segments = useMemo(() => {
    let offset = 0;
    return slices.map((slice, index) => {
      const value = Math.max(0, slice.value);
      const fraction = total > 0 ? value / total : 0;
      const length = fraction * circumference;
      const segment = {
        index,
        slice,
        dashArray: `${length} ${Math.max(0, circumference - length)}`,
        dashOffset: -offset,
        fraction,
        color: slice.color ?? FALLBACK_COLORS[index % FALLBACK_COLORS.length]!,
      };
      offset += length;
      return segment;
    });
  }, [circumference, slices, total]);

  const highlighted = active !== null ? slices[active] ?? null : null;

  return (
    <div className={`flex items-center gap-5 ${className}`}>
      <div className="relative flex-none" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="group" aria-label="Distribution">
          <circle
            cx={center}
            cy={center}
            r={radius}
            fill="none"
            stroke="var(--accent-soft)"
            strokeWidth={thickness}
          />
          <g transform={`rotate(-90 ${center} ${center})`}>
            {segments.map((segment) => (
              <circle
                key={segment.index}
                cx={center}
                cy={center}
                r={radius}
                fill="none"
                stroke={segment.color}
                strokeWidth={active === segment.index ? thickness + 4 : thickness}
                strokeDasharray={segment.dashArray}
                strokeDashoffset={segment.dashOffset}
                strokeLinecap="butt"
                // A17: a slice value must not be hover-only; each slice is a focusable,
                // labelled point and the legend below repeats label/value as text.
                role="img"
                tabIndex={0}
                aria-label={`${segment.slice.label}: ${formatValue(segment.slice.value)} (${(segment.fraction * 100).toFixed(0)}%)`}
                onFocus={() => setActive(segment.index)}
                onBlur={() => setActive(null)}
                style={{ transition: 'stroke-width 160ms ease, opacity 160ms ease', opacity: active === null || active === segment.index ? 1 : 0.45 }}
                onMouseEnter={() => setActive(segment.index)}
                onMouseLeave={() => setActive(null)}
              />
            ))}
          </g>
        </svg>
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
          <span className="text-[10px] font-medium uppercase tracking-[0.14em] t-subtle">
            {highlighted ? highlighted.label : centerLabel}
          </span>
          <span className="mt-0.5 text-[19px] font-semibold tracking-[-0.03em] t-fg num">
            {formatValue(highlighted ? highlighted.value : total)}
          </span>
          {highlighted && total > 0 ? (
            <span className="text-[10.5px] t-subtle num">{((highlighted.value / total) * 100).toFixed(1)}%</span>
          ) : null}
        </div>
      </div>

      <ul className="min-w-0 flex-1 space-y-1.5">
        {slices.length === 0 ? <li className="hint">No data yet</li> : null}
        {segments.map((segment) => (
          <li
            key={segment.index}
            className="flex items-center gap-2 rounded-md px-1.5 py-1 transition-colors"
            style={{ background: active === segment.index ? 'var(--accent-soft)' : 'transparent' }}
            onMouseEnter={() => setActive(segment.index)}
            onMouseLeave={() => setActive(null)}
          >
            <span className="h-2 w-2 flex-none rounded-full" style={{ background: segment.color }} aria-hidden />
            <span className="min-w-0 flex-1 truncate text-[12px] t-muted">{segment.slice.label}</span>
            <span className="text-[12px] t-fg num">{formatValue(segment.slice.value)}</span>
            <span className="w-10 text-right text-[11px] t-subtle num">{(segment.fraction * 100).toFixed(0)}%</span>
          </li>
        ))}
      </ul>
    </div>
  );
}