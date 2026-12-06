/**
 * Pure auth state machine. Kept dependency-free (the session payload is a type
 * parameter) so the 401 transition — which must drop the stale session, not just flip
 * the status — can be unit tested in the node vitest environment.
 */

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

export interface AuthState<TSession> {
  status: AuthStatus;
  session: TSession | null;
}

export type AuthAction<TSession> =
  /** A session probe/login settled; `authenticated` mirrors the server's answer. */
  | { type: 'resolved'; session: TSession | null; authenticated: boolean }
  | { type: 'unauthorized' }
  /** A successful mutation proved the session is still valid. */
  | { type: 'touch' };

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
    case 'touch':
      return state.status === 'loading' ? { status: 'authenticated', session: state.session } : state;
  }
}
