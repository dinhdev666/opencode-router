import type { ReactNode } from 'react';
import { CircleCheck, CircleDot, CircleX, TriangleAlert } from 'lucide-react';
import { statusTone } from '../../lib/format';

export type Tone = 'neutral' | 'ok' | 'warn' | 'err' | 'accent';

export function Pill({
  tone = 'neutral',
  children,
  className = '',
  title,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  title?: string;
}): ReactNode {
  const toneClass = tone === 'neutral' ? '' : `pill-${tone}`;
  return (
    <span className={`pill ${toneClass} ${className}`} title={title}>
      {children}
    </span>
  );
}

export function StatusDot({ tone = 'neutral' }: { tone?: Tone }): ReactNode {
  const color = tone === 'ok' ? 'var(--ok)' : tone === 'warn' ? 'var(--warn)' : tone === 'err' ? 'var(--err)' : 'var(--fg-subtle)';
  return <span className="dot" style={{ background: color }} aria-hidden />;
}

export function ProviderStatusPill({ status, enabled = true }: { status: string; enabled?: boolean }): ReactNode {
  if (!enabled) {
    return (
      <Pill tone="neutral">
        <StatusDot /> Disabled
      </Pill>
    );
  }
  switch (status) {
    case 'ok':
      return (
        <Pill tone="ok">
          <StatusDot tone="ok" /> Healthy
        </Pill>
      );
    case 'cooldown':
      return (
        <Pill tone="warn">
          <StatusDot tone="warn" /> Cooldown
        </Pill>
      );
    case 'error':
      return (
        <Pill tone="err">
          <StatusDot tone="err" /> Error
        </Pill>
      );
    default:
      return (
        <Pill tone="neutral">
          <StatusDot /> Untested
        </Pill>
      );
  }
}

export function HttpStatusPill({ status, ok }: { status: number; ok?: boolean }): ReactNode {
  const tone: Tone = ok === true ? 'ok' : ok === false ? 'err' : statusTone(status);
  const icon =
    tone === 'ok' ? (
      <CircleCheck className="h-3 w-3" aria-hidden />
    ) : tone === 'err' ? (
      <CircleX className="h-3 w-3" aria-hidden />
    ) : tone === 'warn' ? (
      <TriangleAlert className="h-3 w-3" aria-hidden />
    ) : (
      <CircleDot className="h-3 w-3" aria-hidden />
    );
  return (
    <Pill tone={tone} className="num">
      {icon}
      {status}
    </Pill>
  );
}

export function SurfaceBadge({ surface }: { surface: string }): ReactNode {
  const label =
    surface === 'chat'
      ? 'Chat'
      : surface === 'responses'
        ? 'Responses'
        : surface === 'messages'
          ? 'Messages'
          : surface === 'embeddings'
            ? 'Embeddings'
            : surface;
  return <Pill tone="accent">{label}</Pill>;
}

export function EnabledPill({ enabled, onLabel = 'Enabled', offLabel = 'Disabled' }: { enabled: boolean; onLabel?: string; offLabel?: string }): ReactNode {
  return (
    <Pill tone={enabled ? 'ok' : 'neutral'}>
      <StatusDot tone={enabled ? 'ok' : 'neutral'} />
      {enabled ? onLabel : offLabel}
    </Pill>
  );
}

export function SourcePill({ source }: { source: string }): ReactNode {
  return <Pill tone={source === 'manual' ? 'accent' : 'neutral'}>{source === 'manual' ? 'Manual' : 'Synced'}</Pill>;
}
