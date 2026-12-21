import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { IconButton } from './Button';
import { useDialogFocus } from '../../lib/useDialogFocus';
import { acquireBodyScrollLock } from '../../lib/scroll-lock';

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}

export function Drawer({ open, onClose, title, subtitle, children, footer }: DrawerProps): ReactNode {
  const panelRef = useDialogFocus<HTMLElement>({ open, onClose });

  // Same ref-counted lock as Modal: the page behind the overlay must not scroll under it.
  useEffect(() => {
    if (!open) return;
    return acquireBodyScrollLock();
  }, [open]);

  if (!open) return null;

  return (
    <>
      {/* A19: same target guard as Modal — a click that started inside the panel and ended
          on the backdrop must not dismiss the drawer. */}
      <div
        className="backdrop"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
        aria-hidden
      />
      <aside
        ref={panelRef}
        className="drawer"
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
      >
        <header className="flex items-start justify-between gap-4 border-b px-5 py-4" style={{ borderColor: 'var(--border)' }}>
          <div className="min-w-0">
            <h2 className="truncate text-[15px] font-semibold tracking-tight t-fg">{title}</h2>
            {subtitle ? <div className="hint mt-0.5">{subtitle}</div> : null}
          </div>
          <IconButton label="Close" size="sm" icon={<X className="h-4 w-4" />} onClick={onClose} />
        </header>
        <div className="scroll-thin flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer ? (
          <footer className="flex flex-wrap items-center justify-end gap-2 border-t px-5 py-3.5" style={{ borderColor: 'var(--border)' }}>
            {footer}
          </footer>
        ) : null}
      </aside>
    </>
  );
}
