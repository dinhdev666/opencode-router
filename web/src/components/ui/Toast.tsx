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
import {
  TOAST_LIFETIME,
  isToastPaused,
  nextToastInteraction,
  nextToasts,
  type ToastInteractionSource,
  type ToastTone,
} from '../../lib/toast-policy';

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

interface TimerEntry {
  timer: number | null;
  /** Wall-clock deadline of the pending auto-dismiss while it is running. */
  expiresAt: number;
  /** Time left when the toast was paused (used to resume without restarting the delay). */
  remainingMs: number;
  lifetimeMs: number;
  /** I-06: hover and focus are independent pause sources. */
  hovered: boolean;
  focused: boolean;
}

const ToastContext = createContext<ToastApi | null>(null);

const ICONS: Record<ToastTone, ReactNode> = {
  success: <CircleCheck className="h-4 w-4" style={{ color: 'var(--ok)' }} aria-hidden />,
  error: <CircleX className="h-4 w-4" style={{ color: 'var(--err)' }} aria-hidden />,
  warning: <TriangleAlert className="h-4 w-4" style={{ color: 'var(--warn)' }} aria-hidden />,
  info: <Info className="h-4 w-4" style={{ color: 'var(--fg-muted)' }} aria-hidden />,
};

export function ToastProvider({ children }: { children: ReactNode }): ReactNode {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const timers = useRef(new Map<number, TimerEntry>());

  const clearTimer = useCallback((id: number): void => {
    const entry = timers.current.get(id);
    if (entry?.timer != null) window.clearTimeout(entry.timer);
    timers.current.delete(id);
  }, []);

  const dismiss = useCallback(
    (id: number) => {
      setToasts((current) => current.filter((toast) => toast.id !== id));
      clearTimer(id);
    },
    [clearTimer],
  );

  // `scheduleDismiss` must not close over a stale `dismiss`; the ref keeps it current.
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  const scheduleDismiss = useCallback((id: number, tone: ToastTone): void => {
    const lifetimeMs = TOAST_LIFETIME[tone];
    const timer = window.setTimeout(() => dismissRef.current(id), lifetimeMs);
    timers.current.set(id, {
      timer,
      expiresAt: Date.now() + lifetimeMs,
      remainingMs: lifetimeMs,
      lifetimeMs,
      hovered: false,
      focused: false,
    });
  }, []);

  /** Pausing keeps the remaining delay so the operator can read a long error message. */
  const pauseTimer = useCallback((entry: TimerEntry): void => {
    if (entry.timer === null) return;
    window.clearTimeout(entry.timer);
    entry.timer = null;
    entry.remainingMs = Math.max(0, entry.expiresAt - Date.now());
  }, []);

  const resumeTimer = useCallback((id: number, entry: TimerEntry): void => {
    if (entry.timer !== null || entry.hovered || entry.focused) return;
    const remaining = entry.remainingMs > 0 ? entry.remainingMs : entry.lifetimeMs;
    entry.expiresAt = Date.now() + remaining;
    entry.timer = window.setTimeout(() => dismissRef.current(id), remaining);
  }, []);

  /**
   * I-06: track pointer hover and keyboard focus separately. Leaving with the mouse while
   * focus is still inside the toast must keep it paused, and blurring while hovered must
   * not restart the countdown either.
   */
  const hold = useCallback(
    (id: number, source: ToastInteractionSource, active: boolean): void => {
      const entry = timers.current.get(id);
      if (!entry) return;
      const next = nextToastInteraction({ hovered: entry.hovered, focused: entry.focused }, source, active);
      entry.hovered = next.hovered;
      entry.focused = next.focused;
      if (isToastPaused(next)) pauseTimer(entry);
      else resumeTimer(id, entry);
    },
    [pauseTimer, resumeTimer],
  );

  const push = useCallback(
    (tone: ToastTone, title: string, message?: string) => {
      const id = nextId.current++;
      setToasts((current) => nextToasts(current, { id, tone, title, message }).visible);
      scheduleDismiss(id, tone);
    },
    [scheduleDismiss],
  );

  // A19: an evicted toast (or one dismissed by its own timer) owns no rendered element, so
  // its timer map entry must not linger until the 8 s error lifetime expires.
  useEffect(() => {
    const present = new Set(toasts.map((toast) => toast.id));
    for (const id of [...timers.current.keys()]) {
      if (present.has(id)) continue;
      const entry = timers.current.get(id);
      if (entry?.timer != null) window.clearTimeout(entry.timer);
      timers.current.delete(id);
    }
  }, [toasts]);

  useEffect(
    () => () => {
      for (const entry of timers.current.values()) {
        if (entry.timer !== null) window.clearTimeout(entry.timer);
      }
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
          <div
            key={toast.id}
            className="toast"
            role="status"
            onMouseEnter={() => hold(toast.id, 'hover', true)}
            onMouseLeave={() => hold(toast.id, 'hover', false)}
            onFocus={() => hold(toast.id, 'focus', true)}
            onBlur={(event) => {
              // Moving focus between the toast body and its dismiss button is not a leave.
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                hold(toast.id, 'focus', false);
              }
            }}
          >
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
