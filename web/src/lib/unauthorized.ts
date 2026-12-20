/**
 * B-19: a 401 only means "the dashboard session expired" when the admin API says so with
 * `code: 'unauthorized'`. Password-confirmation routes answer `401 invalid_password` for
 * a typo; treating that as session expiry signed the operator out mid-transfer and threw
 * away the inline error. Pure so the decision can be tested without a DOM.
 */

function errorCode(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as { code?: unknown; error?: unknown };
  if (record.error && typeof record.error === 'object') {
    const nested = (record.error as { code?: unknown }).code;
    if (typeof nested === 'string') return nested;
  }
  return typeof record.code === 'string' ? record.code : null;
}

/** True only for a 401 whose envelope identifies an expired/missing session. */
export function shouldRedirectOnUnauthorized(status: number, payload: unknown): boolean {
  return status === 401 && errorCode(payload) === 'unauthorized';
}
