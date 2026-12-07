import { useState, type ReactNode } from 'react';
import { formatCompact } from '../../lib/format';
import { describeBar, summariseBars } from '../../lib/chart-summary';

export interface BarDatum {
  label: string;
  value: number;
  hint?: string;
  tone?: 'accent' | 'ok' | 'warn' | 'err';
}

const toneColor = {
  accent: 'var(--fg)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  err: 'var(--err)',
} as const;

/**
 * Vertical bar chart with hover highlight and value tooltips. A17: every bar is also a
 * focusable labelled point and the chart carries a label/value summary, so the data is
 * reachable with a keyboard or screen reader instead of only on hover.
 */
export function Bars({
  data,
  height = 150,
  formatValue = formatCompact,
  className = '',
  emptyHint = 'No data',
}: {
  data: BarDatum[];
  height?: number;
  formatValue?: (value: number) => string;
  className?: string;
  emptyHint?: string;
}): ReactNode {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(1, ...data.map((datum) => datum.value));
  const summary = summariseBars(data, formatValue);

  if (data.length === 0) {
    return <div className={`flex items-center justify-center text-[12.5px] t-subtle ${className}`} style={{ height }}>{emptyHint}</div>;
  }

  return (
    <div className={className}>
      <div className="flex items-end gap-1.5" style={{ height }} role="group" aria-label={`Bar chart — ${summary}`}>
        {data.map((datum, index) => {
          const ratio = datum.value / max;
          const isActive = active === index;
          return (
            <div
              key={`${datum.label}-${index}`}
              className="group relative flex h-full min-w-0 flex-1 flex-col justify-end rounded-sm"
              role="img"
              tabIndex={0}
              aria-label={describeBar(datum, formatValue)}
              title={datum.hint ?? describeBar(datum, formatValue)}
              onMouseEnter={() => setActive(index)}
              onMouseLeave={() => setActive(null)}
              onFocus={() => setActive(index)}
              onBlur={() => setActive(null)}
            >
              {isActive ? (
                <span className="chart-tip left-1/2 top-0 -translate-x-1/2 -translate-y-1/2">
                  <span className="t-subtle">{datum.label}</span> <span className="num t-fg">{formatValue(datum.value)}</span>
                </span>
              ) : null}
              <div
                className="w-full rounded-t-[0.35rem] transition-all duration-200"
                style={{
                  height: `${Math.max(2, ratio * 100)}%`,
                  background: toneColor[datum.tone ?? 'accent'],
                  opacity: active === null || isActive ? 0.85 : 0.35,
                }}
              />
            </div>
          );
        })}
      </div>
      <div className="mt-2 flex gap-1.5" aria-hidden>
        {data.map((datum, index) => (
          <span
            key={`${datum.label}-label-${index}`}
            className="min-w-0 flex-1 truncate text-center text-[10.5px] num"
            style={{ color: active === index ? 'var(--fg)' : 'var(--fg-subtle)' }}
          >
            {datum.label}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Horizontal ranked bars — nicer than a chart for "top models" style lists. */
export function RankedBars({
  data,
  formatValue = formatCompact,
  className = '',
  onSelect,
}: {
  data: BarDatum[];
  formatValue?: (value: number) => string;
  className?: string;
  onSelect?: (datum: BarDatum) => void;
}): ReactNode {
  const max = Math.max(1, ...data.map((datum) => datum.value));
  if (data.length === 0) {
    return <p className={`hint ${className}`}>No data yet</p>;
  }
  return (
    <ul className={`space-y-2.5 ${className}`}>
      {data.map((datum, index) => (
        <li key={`${datum.label}-${index}`}>
          <button
            type="button"
            className="w-full rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-[var(--accent-soft)] disabled:cursor-default"
            onClick={() => onSelect?.(datum)}
            disabled={!onSelect}
          >
            <div className="flex items-baseline justify-between gap-3">
              <span className="min-w-0 truncate text-[12.5px] t-fg" title={datum.label}>
                {datum.label}
              </span>
              <span className="flex-none text-[12px] t-muted num">{formatValue(datum.value)}</span>
            </div>
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--accent-soft)' }}>
              <div
                className="h-full rounded-full transition-[width] duration-500"
                style={{ width: `${(datum.value / max) * 100}%`, background: toneColor[datum.tone ?? 'accent'] }}
              />
            </div>
            {datum.hint ? <p className="hint mt-1">{datum.hint}</p> : null}
          </button>
        </li>
      ))}
    </ul>
  );
}