import type { CSSProperties, ReactNode } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Button } from './Button';

export function Skeleton({ className = '', style }: { className?: string; style?: CSSProperties }): ReactNode {
  return <span className={`skeleton block ${className}`} style={style} aria-hidden />;
}

export function SkeletonTable({ rows = 6, cols = 5 }: { rows?: number; cols?: number }): ReactNode {
  return (
    // `role="status"` makes the busy label and the visually hidden text announceable: an
    // `aria-busy`/`aria-label` pair on an unroled div is ignored by screen readers (W10).
    <div className="p-4" role="status" aria-busy="true" aria-label="Loading">
      <span className="sr-only">Loading…</span>
      <div className="mb-3 flex gap-3">
        {Array.from({ length: cols }).map((_, index) => (
          <Skeleton key={index} className="h-2.5 flex-1" style={{ maxWidth: index === 0 ? '22%' : undefined }} />
        ))}
      </div>
      <div className="space-y-2.5">
        {Array.from({ length: rows }).map((_, rowIndex) => (
          <div key={rowIndex} className="flex gap-3">
            {Array.from({ length: cols }).map((_, colIndex) => (
              <Skeleton
                key={colIndex}
                className="h-3 flex-1"
                style={{ opacity: 1 - rowIndex * 0.1, maxWidth: colIndex === 0 ? '22%' : undefined }}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className = '',
}: {
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}): ReactNode {
  return (
    <div className={`flex flex-col items-center justify-center px-6 py-14 text-center ${className}`}>
      {icon ? (
        <div
          className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border"
          style={{ borderColor: 'var(--border)', background: 'var(--panel-2)', color: 'var(--fg-subtle)' }}
        >
          {icon}
        </div>
      ) : null}
      <p className="text-[13.5px] font-medium t-fg">{title}</p>
      {description ? <p className="hint mt-1 max-w-sm">{description}</p> : null}
      {action ? <div className="mt-4">{action}</div> : null}
    </div>
  );
}

export function ErrorNote({
  message,
  onRetry,
  className = '',
}: {
  message: string;
  onRetry?: () => void;
  className?: string;
}): ReactNode {
  return (
    <div
      className={`flex items-start gap-2.5 rounded-xl border px-3.5 py-3 ${className}`}
      style={{ borderColor: 'var(--err-border)', background: 'var(--err-bg)' }}
      role="alert"
    >
      <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" style={{ color: 'var(--err)' }} aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-[12.5px] font-medium" style={{ color: 'var(--err)' }}>
          Something went wrong
        </p>
        <p className="mt-0.5 break-words text-[12px] t-muted">{message}</p>
      </div>
      {onRetry ? (
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Retry
        </Button>
      ) : null}
    </div>
  );
}