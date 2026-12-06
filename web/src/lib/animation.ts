/**
 * Pure animation planning for `AnimatedNumber`. Dependency-free so the snap/anim/skip
 * decision can be unit tested without a DOM or requestAnimationFrame.
 */

export interface AnimationInput {
  /** Currently displayed value. */
  from: number;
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
  const from = Number.isFinite(input.from) ? input.from : 0;
  const animate =
    validTarget && !input.resetKeyChanged && !input.reducedMotion && input.durationMs > 0 && from !== to;
  return { animate, from: animate ? from : to, to };
}
