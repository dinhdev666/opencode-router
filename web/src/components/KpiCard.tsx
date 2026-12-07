import type { CSSProperties, ReactNode } from 'react';
import { AnimatedNumber } from './AnimatedNumber';
import { Sparkline } from './charts/Sparkline';

export type KpiTone = 'neutral' | 'ok' | 'warn' | 'err';

const toneColor: Record<KpiTone, string> = {
  neutral: 'var(--fg)',
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  err: 'var(--err)',
};

export interface KpiCardProps {
  label: string;
  value: number;
  format?: (value: number) => string;
  hint?: ReactNode;
  icon?: ReactNode;
  tone?: KpiTone;
  spark?: number[];
  /** Stagger index for the entrance animation. */
  index?: number;
  live?: boolean;
  /**
   * Series identity (e.g. the stats window): when it changes the counter snaps to the
   * new value instead of animating across unrelated data. See C-18.
   */
  resetKey?: string | number;
}

export function KpiCard({
  label,
  value,
  format = (current) => String(Math.round(current)),
  hint,
  icon,
  tone = 'neutral',
  spark,
  index = 0,
  live = false,
  resetKey,
}: KpiCardProps): ReactNode {
  return (
    <div className="panel panel-hover enter p-4" style={{ '--i': String(index) } as CSSProperties}>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-[0.12em] t-subtle">
            {label}
            {/* A labelled span needs a role to be announced at all (W10). */}
            {live ? <span className="live-dot" role="img" aria-label="Live" /> : null}
          </p>
          <p className="mt-2 text-[26px] font-semibold leading-none tracking-[-0.03em]" style={{ color: toneColor[tone] }}>
            <AnimatedNumber value={value} format={format} resetKey={resetKey} />
          </p>
        </div>
        {icon ? (
          <span
            className="flex h-8 w-8 flex-none items-center justify-center rounded-lg border"
            style={{ borderColor: 'var(--border)', background: 'var(--panel-2)', color: 'var(--fg-subtle)' }}
          >
            {icon}
          </span>
        ) : null}
      </div>
      <div className="mt-3 flex items-end justify-between gap-3">
        {hint ? <p className="hint min-w-0">{hint}</p> : <span />}
        {spark && spark.length > 1 ? <Sparkline points={spark} tone={tone} className="h-7 w-24 flex-none" /> : null}
      </div>
    </div>
  );
}