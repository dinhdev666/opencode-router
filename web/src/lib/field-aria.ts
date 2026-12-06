/**
 * Pure id/aria mapping for form fields. Dependency-free so the mapping can be unit
 * tested without a DOM; `Field` (web/src/components/ui/Input.tsx) feeds the returned
 * ids to its error/hint nodes and to the control it wraps.
 */

export interface FieldAria {
  /** Id of the control itself (also the base for the message ids). */
  controlId: string;
  errorId: string;
  hintId: string;
  /**
   * Value for `aria-describedby`. `Field` renders either the error or the hint, never
   * both, so only the visible message is referenced.
   */
  describedBy: string | undefined;
  invalid: boolean;
}

export interface FieldAriaOptions {
  hasError?: boolean;
  hasHint?: boolean;
}

export function fieldAriaIds(controlId: string, options: FieldAriaOptions = {}): FieldAria {
  const { hasError = false, hasHint = false } = options;
  const errorId = `${controlId}-error`;
  const hintId = `${controlId}-hint`;
  const describedBy = hasError ? errorId : hasHint ? hintId : undefined;
  return { controlId, errorId, hintId, describedBy, invalid: hasError };
}

/** Merges `aria-describedby` values, dropping blanks and duplicates. */
export function mergeDescribedBy(...values: ReadonlyArray<string | undefined>): string | undefined {
  const ids = values
    .flatMap((value) => (value ? value.split(/\s+/) : []))
    .filter((id) => id.length > 0);
  const unique = Array.from(new Set(ids));
  return unique.length > 0 ? unique.join(' ') : undefined;
}
