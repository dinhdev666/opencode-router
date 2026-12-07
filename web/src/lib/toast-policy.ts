/**
 * Toast lifecycle policy (A19): at most four toasts are visible and the oldest is evicted
 * so its dismissal timer can be cleared instead of firing on an id that is no longer
 * rendered. Pure so eviction can be unit tested in the node vitest environment.
 */

export const MAX_VISIBLE_TOASTS = 4;

export type ToastTone = 'success' | 'error' | 'info' | 'warning';

/** Auto-dismiss delay per tone; errors stay longest because they carry the only failure text. */
export const TOAST_LIFETIME: Record<ToastTone, number> = {
  success: 4200,
  info: 4200,
  warning: 6000,
  error: 8000,
};

export interface ToastLike {
  id: number;
}

/**
 * Appends `incoming` and returns both the capped visible list and the ids evicted by the
 * cap, so the caller can cancel their pending timers.
 */
export function nextToasts<T extends ToastLike>(
  current: ReadonlyArray<T>,
  incoming: T,
  max = MAX_VISIBLE_TOASTS,
): { visible: T[]; evicted: number[] } {
  const all = [...current, incoming];
  const overflow = Math.max(0, all.length - max);
  return {
    visible: all.slice(overflow),
    evicted: all.slice(0, overflow).map((toast) => toast.id),
  };
}