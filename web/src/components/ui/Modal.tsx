import { useEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Button } from './Button';
import { IconButton } from './Button';
import { useDialogFocus } from '../../lib/useDialogFocus';
import { createScrollLock, type ScrollLock } from '../../lib/scroll-lock';

export type ModalSize = 'sm' | 'md' | 'lg' | 'xl';

/**
 * One lock shared by every modal: a second stacked modal must not capture `hidden` as
 * its "original" overflow, and the page only scrolls again when the last one closes.
 */
let bodyScrollLock: ScrollLock | null = null;

function acquireBodyScrollLock(): () => void {
  if (typeof document === 'undefined') return () => {};
  bodyScrollLock ??= createScrollLock(document.body);
  return bodyScrollLock.acquire();
}

const widthFor: Record<ModalSize, string> = {
  sm: '26rem',
  md: '32rem',
  lg: '42rem',
  xl: '54rem',
};

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: ModalSize;
  /** Blocks Escape/backdrop dismissal while a mutation is in flight. */
  busy?: boolean;
}

export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  size = 'md',
  busy = false,
}: ModalProps): ReactNode {
  const cardRef = useDialogFocus<HTMLDivElement>({
    open,
    onClose,
    escapeEnabled: !busy,
  });

  useEffect(() => {
    if (!open) return;
    return acquireBodyScrollLock();
  }, [open]);

  if (!open) return null;

  return (
    <>
      <div className="backdrop" onClick={() => (busy ? undefined : onClose())} aria-hidden />
      <div className="modal">
        <div
          ref={cardRef}
          className="modal-card"
          style={{ maxWidth: widthFor[size] }}
          role="dialog"
          aria-modal="true"
          aria-label={typeof title === 'string' ? title : undefined}
        >
          <header className="flex items-start justify-between gap-4 border-b px-5 py-4" style={{ borderColor: 'var(--border)' }}>
            <div className="min-w-0">
              <h2 className="truncate text-[15px] font-semibold tracking-tight t-fg">{title}</h2>
              {description ? <p className="hint mt-1">{description}</p> : null}
            </div>
            <IconButton label="Close" size="sm" icon={<X className="h-4 w-4" />} onClick={onClose} disabled={busy} />
          </header>
          <div className="scroll-thin max-h-[70vh] overflow-y-auto px-5 py-4">{children}</div>
          {footer ? (
            <footer className="flex items-center justify-end gap-2 border-t px-5 py-3.5" style={{ borderColor: 'var(--border)' }}>
              {footer}
            </footer>
          ) : null}
        </div>
      </div>
    </>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  message: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'default';
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'danger',
  loading = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps): ReactNode {
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title={title}
      size="sm"
      busy={loading}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button variant={tone === 'danger' ? 'danger' : 'primary'} onClick={onConfirm} loading={loading}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="text-[13px] leading-relaxed t-muted">{message}</div>
    </Modal>
  );
}