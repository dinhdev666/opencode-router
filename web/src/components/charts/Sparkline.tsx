import { useId, type ReactNode } from 'react';

export type SparkTone = 'neutral' | 'ok' | 'warn' | 'err' | 'accent';

const toneColor: Record<SparkTone, string> = {
  neutral: 'var(--fg-muted)',
  accent: 'var(--fg)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  err: 'var(--err)',
};

export function Sparkline({
  points,
  tone = 'neutral',
  className = '',
  showArea = true,
}: {
  points: number[];
  tone?: SparkTone;
  className?: string;
  showArea?: boolean;
}): ReactNode {
  const gradientId = useId().replace(/:/g, '');
  if (points.length < 2) {
    return <div className={`h-7 w-24 ${className}`} aria-hidden />;
  }

  const width = 100;
  const height = 30;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const step = width / (points.length - 1);

  const coords = points.map((value, index) => ({
    x: index * step,
    y: height - 3 - ((value - min) / span) * (height - 8),
  }));

  const line = coords.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)},${point.y.toFixed(2)}`).join(' ');
  const area = `${line} L${width},${height} L0,${height} Z`;
  const color = toneColor[tone];
  const last = coords[coords.length - 1];

  return (
    <svg
      className={className}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`Trend: ${points.length} points, latest ${points[points.length - 1]}`}
    >
      <defs>
        <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.28" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      {showArea ? <path d={area} fill={`url(#${gradientId})`} /> : null}
      <path d={line} fill="none" stroke={color} strokeWidth={1.4} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
      {last ? <circle cx={last.x} cy={last.y} r={1.6} fill={color} vectorEffect="non-scaling-stroke" /> : null}
    </svg>
  );
}