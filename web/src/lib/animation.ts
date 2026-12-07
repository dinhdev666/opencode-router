/**
 * Pure animation planning for `AnimatedNumber`. Dependency-free so the snap/anim/skip
 * decision can be unit tested without a DOM or requestAnimationFrame.
 */

export interface AnimationInput {
  /** Last targeted value; used only when the on-screen value is unknown. */
  from: number;
  /**
   * Value actually on screen. A target that changes mid-flight must continue from here:
   * restarting from the previous *target* makes the counter jump past a number it never
   * displayed.
   */
  displayed?: number;
  /** Target value. */
  to: number;
  /** True when the series/window changed: the counter must jump, not ease from stale data. */
  resetKeyChanged?: boolean;
  durationMs: number;
  reducedMotion?: boolean;
}

export interface AnimationPlan {
  /** `false` means: set the new value immediately, no rAF loop. */
  animate: boolean;
  from: number;
  to: number;
}

export function planAnimation(input: AnimationInput): AnimationPlan {
  // A non-finite target is not a real series value: snap to 0 instead of easing into it.
  const validTarget = Number.isFinite(input.to);
  const to = validTarget ? input.to : 0;
  // An interrupted animation continues from the value on screen, not from its old target.
  const current = input.displayed !== undefined && Number.isFinite(input.displayed) ? input.displayed : input.from;
  const from = Number.isFinite(current) ? current : 0;
  const animate =
    validTarget && !input.resetKeyChanged && !input.reducedMotion && input.durationMs > 0 && from !== to;
  return { animate, from: animate ? from : to, to };
}
