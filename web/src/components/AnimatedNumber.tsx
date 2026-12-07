import { useEffect, useRef, useState, type ReactNode } from 'react';
import { planAnimation } from '../lib/animation';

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
  /**
   * Identifies the series the value belongs to (e.g. the stats window). A change snaps
   * to the new value instead of easing from a number that belongs to another series.
   */
  resetKey?: string | number;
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
  resetKey,
}: AnimatedNumberProps): ReactNode {
  const [display, setDisplay] = useState(() => (prefersReducedMotion() ? value : 0));
  // W12: the value actually on screen. A target that changes mid-animation must ease from
  // here; using the previous *target* makes the counter jump past a number it never showed.
  const displayRef = useRef(display);
  const resetRef = useRef(resetKey);
  const frameRef = useRef<number | null>(null);

  useEffect(() => {
    const resetKeyChanged = resetRef.current !== resetKey;
    resetRef.current = resetKey;
    const plan = planAnimation({
      from: displayRef.current,
      displayed: displayRef.current,
      to: value,
      resetKeyChanged,
      durationMs,
      reducedMotion: prefersReducedMotion(),
    });
    if (frameRef.current !== null) {
      window.cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    if (!plan.animate) {
      displayRef.current = plan.to;
      setDisplay(plan.to);
      return;
    }
    const { from, to } = plan;
    const startedAt = performance.now();
    const tick = (now: number): void => {
      const progress = Math.min(1, (now - startedAt) / durationMs);
      const eased = 1 - Math.pow(1 - progress, 3);
      const next = from + (to - from) * eased;
      displayRef.current = next;
      setDisplay(next);
      if (progress < 1) {
        frameRef.current = window.requestAnimationFrame(tick);
      } else {
        displayRef.current = to;
        frameRef.current = null;
      }
    };
    frameRef.current = window.requestAnimationFrame(tick);
    return () => {
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
    };
  }, [value, durationMs, resetKey]);

  return <span className={`num ${className}`}>{format(display)}</span>;
}