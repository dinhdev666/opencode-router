import type { HTMLAttributes, ReactNode } from 'react';

export function Panel({ className = '', hover = false, children, ...rest }: HTMLAttributes<HTMLDivElement> & { hover?: boolean }): ReactNode {
  return (
    <div className={`panel ${hover ? 'panel-hover' : ''} ${className}`} {...rest}>
      {children}
    </div>
  );
}

export function SectionCard({
  title,
  description,
  action,
  icon,
  children,
  className = '',
  bodyClassName = 'p-4',
  footer,
}: {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  footer?: ReactNode;
}): ReactNode {
  return (
    <section className={`panel overflow-hidden ${className}`}>
      {title || action ? (
        <header className="flex flex-wrap items-start justify-between gap-3 px-4 py-3.5" style={{ borderBottom: '1px solid var(--border)' }}>
          <div className="flex min-w-0 items-start gap-2.5">
            {icon ? <span className="mt-0.5 t-subtle">{icon}</span> : null}
            <div className="min-w-0">
              <h2 className="text-[13px] font-semibold tracking-tight t-fg">{title}</h2>
              {description ? <p className="hint mt-0.5">{description}</p> : null}
            </div>
          </div>
          {action ? <div className="flex flex-none items-center gap-1.5">{action}</div> : null}
        </header>
      ) : null}
      <div className={bodyClassName}>{children}</div>
      {footer ? (
        <footer className="px-4 py-3" style={{ borderTop: '1px solid var(--border)' }}>
          {footer}
        </footer>
      ) : null}
    </section>
  );
}

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: ReactNode;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}): ReactNode {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        {eyebrow ? (
          <p className="mb-1 text-[10.5px] font-semibold uppercase tracking-[0.14em] t-subtle">{eyebrow}</p>
        ) : null}
        <h1 className="text-[22px] font-semibold tracking-[-0.03em] t-fg">{title}</h1>
        {description ? <p className="mt-1 max-w-2xl text-[13px] leading-relaxed t-muted">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}