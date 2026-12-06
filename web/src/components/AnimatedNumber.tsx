import { useEffect, useRef, useState, type ReactNode } from 'react';

function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export interface AnimatedNumberProps {
  value: number;
  format?: (value: number) => string;
  durationMs?: number;
  className?: string;
}

/**
 * Counter that eases towards `value` on change. Respects `prefers-reduced-motion`
 * and never animates the initial mount beyond a short ramp from 0.
 */
export function AnimatedNumber({
  value,
  format = (current) => String(Math.round(current)),
  durationMs = 750,
  className = '',
}: AnimatedNumberProps): ReactNode {
  const [display, setDisplay] = useState(() => (prefersReducedMotion() ? value : 0));
  const fromRef = useRef(0);
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    const from = fromRef.current;
    const to = Number.isFinite(value) ? value : 0;
    if (prefersReducedMotion() || durationMs <= 0 || from === to) {
      fromRef.current = to;
      setDisplay(to);
      return;
    }
    const startedAt = performance.now();
    const tick = (now: number): void => {
      const progress = Math.min(1, (now - startedAt) / durationMs);
      const eased = 1 - Math.pow(1 - progress, 3);
      setDisplay(from + (to - from) * eased);
      if (progress < 1) {
        frameRef.current = window.requestAnimationFrame(tick);
      } else {
        fromRef.current = to;
      }
    };
    frameRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      fromRef.current = to;
    };
  }, [value, durationMs]);

  return <span className={`num ${className}`}>{format(display)}</span>;
}