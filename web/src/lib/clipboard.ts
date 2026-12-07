/**
 * Clipboard copy policy (A16). Pure and dependency-injected so the failure semantics can
 * be unit tested in the node vitest environment: a one-time secret (gateway key, signing
 * secret) must never be reported as copied when neither path actually wrote it.
 */

export interface ClipboardWriter {
  writeText: (text: string) => Promise<void>;
}

export interface CopyEnvironment {
  /** `navigator.clipboard` when the browser exposes it (secure context only). */
  clipboard?: ClipboardWriter | null;
  /**
   * Legacy selection + `document.execCommand('copy')` path. Returns whether the browser
   * reported a successful copy; must not throw (a throw is treated as `false`).
   */
  legacyCopy?: ((text: string) => boolean) | null;
}

/**
 * Copies `text`, resolving `true` only when a path actually copied it. The async Clipboard
 * API is preferred; a rejection (Safari permission policy, unfocused document, non-secure
 * context) falls back to the legacy path and never throws, so callers cannot show "Copied"
 * for a refused copy.
 */
export async function copyWithFallback(text: string, env: CopyEnvironment): Promise<boolean> {
  const clipboard = env.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the legacy path */
    }
  }
  if (!env.legacyCopy) return false;
  try {
    return env.legacyCopy(text) === true;
  } catch {
    return false;
  }
}
