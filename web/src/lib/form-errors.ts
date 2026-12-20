/**
 * B-22: where an admin API failure belongs in the Settings forms. `invalid_password`
 * means the confirmation field is wrong (current password on change, dashboard password
 * on backup/restore); every other failure is a form-level problem, not a field typo.
 * DOM-free so the mapping is unit tested.
 */

function codeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

export function isInvalidPasswordError(error: unknown): boolean {
  return codeOf(error) === 'invalid_password';
}

/** Which field the password-change form should mark for an API failure. */
export function passwordChangeErrorField(error: unknown): 'current' | 'form' {
  return isInvalidPasswordError(error) ? 'current' : 'form';
}

/** Which control the backup/restore modal should mark for an API failure. */
export function transferErrorField(error: unknown): 'password' | 'form' {
  return isInvalidPasswordError(error) ? 'password' : 'form';
}
