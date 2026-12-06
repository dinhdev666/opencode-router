/**
 * Reference-counted scroll lock for stacked overlays.
 *
 * Saving/restoring `overflow` per overlay instance breaks as soon as two are open:
 * the second instance captures `hidden` as its "original" value, so closing it (or the
 * first one) leaves the page permanently unscrollable. The shared count restores the
 * value captured by the first lock only when the last holder releases.
 *
 * Dependency-free and DOM-free (the target is injected) so it is unit testable in the
 * node vitest environment.
 */

/** Minimal surface of `document.body` the lock needs. */
export interface ScrollLockTarget {
  style: { overflow: string };
}

export interface ScrollLock {
  /** Hides overflow and returns the matching release; safe to call more than once. */
  acquire(): () => void;
  /** Number of unreleased holders. */
  count(): number;
}

export function createScrollLock(target: ScrollLockTarget): ScrollLock {
  let holders = 0;
  let original: string | null = null;

  return {
    acquire(): () => void {
      if (holders === 0) {
        original = target.style.overflow;
        target.style.overflow = 'hidden';
      }
      holders += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holders = Math.max(0, holders - 1);
        if (holders === 0) {
          target.style.overflow = original ?? '';
          original = null;
        }
      };
    },
    count(): number {
      return holders;
    },
  };
}
