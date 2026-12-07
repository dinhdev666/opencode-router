import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(',');

export type DialogInitialFocus = 'content' | 'cancel';

export interface DialogFocusOptions {
  /** Trap/initialise focus only while the dialog is mounted and open. */
  open: boolean;
  /** Called for Escape; omit to leave Escape unhandled. */
  onClose?: () => void;
  /** Keep the focus trap active but ignore Escape (e.g. busy mutations). */
  escapeEnabled?: boolean;
  /**
   * Where focus lands when the dialog opens.
   *
   * `content` (default) prefers the first text field and otherwise the first focusable
   * element — dialogs without form controls therefore open on the header close button.
   * `cancel` prefers the control marked `data-dialog-initial-focus="cancel"`, so a
   * destructive confirmation never opens with focus on Close, where a blind Enter would
   * dismiss it (WEB-8). Both modes fall back to the content rule and keep the trap,
   * Escape routing and focus restore intact.
   */
  initialFocus?: DialogInitialFocus;
}

function isVisible(element: HTMLElement): boolean {
  if (element.hasAttribute('disabled')) return false;
  if (element.getAttribute('aria-hidden') === 'true') return false;
  return element.offsetParent !== null || element.getClientRects().length > 0;
}

const NON_INTERACTIVE_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META']);

/**
 * Live regions (the toast stack) must stay announceable and dismissable while a dialog is
 * open: `inert` would also hide a failure raised by the action the dialog just ran.
 */
function isLiveRegion(element: HTMLElement): boolean {
  if (element.classList.contains('toast-stack')) return true;
  if (element.hasAttribute('aria-live')) return true;
  return element.querySelector('[aria-live]') !== null;
}

/**
 * `aria-modal` alone leaves the page behind the dialog reachable by Tab and by
 * pointer; `inert` removes it from both. The dialog's own ancestors must stay live
 * (they contain the container), so only siblings are inerted, walking up to <body>.
 * Elements already inerted by a parent overlay are left to that overlay's cleanup.
 */
function inertBackground(container: HTMLElement): () => void {
  const inerted: HTMLElement[] = [];
  let node: HTMLElement | null = container;
  while (node && node !== document.body) {
    const parent: HTMLElement | null = node.parentElement;
    if (!parent) break;
    for (const child of Array.from(parent.children)) {
      if (child === node || !(child instanceof HTMLElement)) continue;
      // The dismiss backdrop must stay clickable even though it sits outside the dialog.
      if (child.classList.contains('backdrop')) continue;
      if (NON_INTERACTIVE_TAGS.has(child.tagName) || child.hasAttribute('inert')) continue;
      if (isLiveRegion(child)) continue;
      child.setAttribute('inert', '');
      inerted.push(child);
    }
    node = parent;
  }
  return () => {
    for (const element of inerted) element.removeAttribute('inert');
  };
}

/**
 * Shared dialog behaviour: autofocus the first focusable element, cycle Tab and
 * Shift+Tab inside the container, restore the previously focused element on close
 * and route Escape to the caller. Used by Modal, Drawer and the mobile sidebar so
 * every overlay behaves the same for keyboard and screen-reader users.
 */
export function useDialogFocus<T extends HTMLElement>({
  open,
  onClose,
  escapeEnabled = true,
  initialFocus = 'content',
}: DialogFocusOptions): RefObject<T | null> {
  const containerRef = useRef<T | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const escapeRef = useRef(escapeEnabled);
  escapeRef.current = escapeEnabled;

  useEffect(() => {
    if (!open) return;
    const container = containerRef.current;
    if (!container) return;

    const active = document.activeElement;
    restoreRef.current = active instanceof HTMLElement ? active : null;

    const focusable = (): HTMLElement[] => {
      const nodes = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
      return nodes.filter(isVisible);
    };

    const initial = (): HTMLElement | null => {
      const nodes = focusable();
      if (initialFocus === 'cancel') {
        const cancel = nodes.find((element) => element.dataset.dialogInitialFocus === 'cancel');
        if (cancel) return cancel;
      }
      const field = nodes.find((element) => /^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName));
      if (field) return field;
      return nodes[0] ?? null;
    };

    // Focus after the browser paints so newly mounted content is laid out.
    const frame = window.requestAnimationFrame(() => initial()?.focus({ preventScroll: true }));

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && escapeRef.current) {
        // Stop here so stacked overlays do not also react to the same Escape.
        event.stopPropagation();
        closeRef.current?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const nodes = focusable();
      if (nodes.length === 0) {
        event.preventDefault();
        return;
      }
      const first = nodes[0]!;
      const last = nodes[nodes.length - 1]!;
      const current = document.activeElement;
      const inside = current instanceof HTMLElement && container.contains(current);
      if (event.shiftKey) {
        if (!inside || current === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (!inside || current === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    const releaseBackground = inertBackground(container);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener('keydown', onKeyDown, true);
      releaseBackground();
      const restore = restoreRef.current;
      restoreRef.current = null;
      if (restore && document.contains(restore)) restore.focus({ preventScroll: true });
    };
  }, [open, initialFocus]);

  return containerRef;
}
