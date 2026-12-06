import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { CircleCheck, CircleX, Info, TriangleAlert, X } from 'lucide-react';

export type ToastTone = 'success' | 'error' | 'info' | 'warning';

interface ToastItem {
  id: number;
  tone: ToastTone;
  title: string;
  message?: string;
}

interface ToastApi {
  push: (tone: ToastTone, title: string, message?: string) => void;
  success: (title: string, message?: string) => void;
  error: (title: string, message?: string) => void;
  info: (title: string, message?: string) => void;
  warning: (title: string, message?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

const LIFETIME: Record<ToastTone, number> = {
  success: 4200,
  info: 4200,
  warning: 6000,
  error: 8000,
};

const ICONS: Record<ToastTone, ReactNode> = {
  success: <CircleCheck className="h-4 w-4" style={{ color: 'var(--ok)' }} aria-hidden />,
  error: <CircleX className="h-4 w-4" style={{ color: 'var(--err)' }} aria-hidden />,
  warning: <TriangleAlert className="h-4 w-4" style={{ color: 'var(--warn)' }} aria-hidden />,
  info: <Info className="h-4 w-4" style={{ color: 'var(--fg-muted)' }} aria-hidden />,
};

export function ToastProvider({ children }: { children: ReactNode }): ReactNode {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, number>());

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
    const timer = timers.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  const push = useCallback(
    (tone: ToastTone, title: string, message?: string) => {
      const id = nextId.current++;
      setToasts((current) => [...current, { id, tone, title, message }].slice(-4));
      const timer = window.setTimeout(() => dismiss(id), LIFETIME[tone]);
      timers.current.set(id, timer);
    },
    [dismiss],
  );

  useEffect(
    () => () => {
      for (const timer of timers.current.values()) window.clearTimeout(timer);
      timers.current.clear();
    },
    [],
  );

  const api = useMemo<ToastApi>(
    () => ({
      push,
      success: (title, message) => push('success', title, message),
      error: (title, message) => push('error', title, message),
      info: (title, message) => push('info', title, message),
      warning: (title, message) => push('warning', title, message),
    }),
    [push],
  );

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className="toast-stack" role="region" aria-live="polite" aria-label="Notifications">
        {toasts.map((toast) => (
          <div key={toast.id} className="toast" role="status">
            <span className="mt-0.5 flex-none">{ICONS[toast.tone]}</span>
            <div className="min-w-0 flex-1">
              <p className="text-[12.5px] font-medium leading-snug t-fg">{toast.title}</p>
              {toast.message ? <p className="mt-0.5 text-[11.5px] leading-snug t-muted">{toast.message}</p> : null}
            </div>
            <button
              type="button"
              aria-label="Dismiss notification"
              className="flex-none rounded p-0.5 t-subtle hover:t-fg"
              onClick={() => dismiss(toast.id)}
            >
              <X className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const api = useContext(ToastContext);
  if (!api) throw new Error('useToast must be used inside <ToastProvider>');
  return api;
}