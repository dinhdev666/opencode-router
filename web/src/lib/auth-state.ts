/**
 * Pure auth state machine. Kept dependency-free (the session payload is a type
 * parameter) so the 401 transition — which must drop the stale session, not just flip
 * the status — can be unit tested in the node vitest environment.
 */

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous' | 'unavailable';

export interface AuthState<TSession> {
  status: AuthStatus;
  session: TSession | null;
}

export type AuthAction<TSession> =
  /** A session probe/login settled; `authenticated` mirrors the server's answer. */
  | { type: 'resolved'; session: TSession | null; authenticated: boolean }
  | { type: 'unauthorized' }
  /** The probe could not reach the gateway; the answer is unknown, not "signed out". */
  | { type: 'unavailable' }
  /** A successful mutation proved the session is still valid. */
  | { type: 'touch' };

/**
 * P08: a probe failure is only "not signed in" when the gateway actually answered. A
 * network failure (`ApiError.status === 0`, which the timeout abort also produces) or a
 * 5xx means the answer is unknown, so the operator must get a retry affordance instead of
 * a login form that implies their session was dropped. `null` is a failure with no HTTP
 * status at all — equally unknown.
 */
export function isGatewayUnavailable(status: number | null): boolean {
  return status === null || status === 0 || status >= 500;
}

export function initialAuthState<TSession>(): AuthState<TSession> {
  return { status: 'loading', session: null };
}

export function authReducer<TSession>(state: AuthState<TSession>, action: AuthAction<TSession>): AuthState<TSession> {
  switch (action.type) {
    case 'resolved':
      return {
        status: action.authenticated && action.session !== null ? 'authenticated' : 'anonymous',
        session: action.session,
      };
    case 'unauthorized':
      // The expired payload must not survive: components read `session` for identity.
      return { status: 'anonymous', session: null };
    case 'unavailable':
      // Retryable: the boot probe never got an answer, so no session payload may be assumed.
      return { status: 'unavailable', session: null };
    case 'touch':
      return state.status === 'loading' ? { status: 'authenticated', session: state.session } : state;
  }
}
