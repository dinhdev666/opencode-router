import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  type ReactNode,
} from 'react';
import { ApiError, api, setUnauthorizedHandler } from './api';
import {
  authReducer,
  initialAuthState,
  isGatewayUnavailable,
  type AuthAction,
  type AuthStatus,
} from './auth-state';
import type { SessionResponse } from './types';


/** P08: a stalled boot probe must not pin the dashboard on the boot screen forever. */
const SESSION_PROBE_TIMEOUT_MS = 8_000;

/**
 * P08: every probe carries a deadline. `AbortSignal.timeout` aborts with a `TimeoutError`,
 * which the API layer surfaces as `ApiError.status === 0`, so a hung socket is classified
 * like an unreachable gateway (retryable) rather than as a signed-out operator.
 */
function probeSession(): Promise<SessionResponse> {
  return api.session(AbortSignal.timeout(SESSION_PROBE_TIMEOUT_MS));
}

/** Maps a probe failure to its HTTP status, or `null` when the gateway never answered. */
function probeStatus(error: unknown): number | null {
  return error instanceof ApiError ? error.status : null;
}

/**
 * P08: the server's `/session` answer decides both the status and the stored payload, so a
 * login that did not actually store a cookie cannot enter the shell.
 */
function resolvedSession(next: SessionResponse): AuthAction<SessionResponse> {
  return { type: 'resolved', session: next.authenticated ? next : null, authenticated: next.authenticated };
}

export interface AuthValue {
  status: AuthStatus;
  session: SessionResponse | null;
  /** Re-checks the session cookie against the admin API. */
  refresh: () => Promise<void>;
  login: (password: string) => Promise<void>;
  logout: () => Promise<void>;
  /** Called after a successful mutation that proves the session is valid. */
  touch: () => void;
}

const AuthContext = createContext<AuthValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }): ReactNode {
  const [state, dispatch] = useReducer(authReducer<SessionResponse>, initialAuthState<SessionResponse>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await probeSession();
      if (!mounted.current) return;
      dispatch(resolvedSession(next));
    } catch (cause) {
      if (!mounted.current) return;
      // P08: only an answer from the gateway may sign the operator out. A transient 502 or a
      // timeout (status 0) leaves the session unknown, so the guard shows a retry screen
      // instead of the login form.
      dispatch(
        isGatewayUnavailable(probeStatus(cause))
          ? { type: 'unavailable' }
          : { type: 'resolved', session: null, authenticated: false },
      );
    }
  }, []);

  const login = useCallback(async (password: string) => {
    await api.login(password);
    const next = await probeSession();
    if (!mounted.current) return;
    dispatch(resolvedSession(next));
    if (!next.authenticated) {
      // The re-probe is authoritative: entering the shell here only deferred the 401.
      throw new Error('Signed in, but no session cookie was stored. Allow cookies for this site and try again.');
    }
  }, []);

  const logout = useCallback(async () => {
    // Only a confirmed server logout may clear the local session; the HttpOnly cookie is
    // still valid if the request failed, so the UI must not pretend it was signed out.
    await api.logout();
    if (mounted.current) dispatch({ type: 'resolved', session: null, authenticated: false });
  }, []);

  const touch = useCallback(() => dispatch({ type: 'touch' }), []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    // A 401 must clear the stale session payload, not only the status: otherwise
    // components keep rendering the expired operator's identity.
    setUnauthorizedHandler(() => dispatch({ type: 'unauthorized' }));
    return () => setUnauthorizedHandler(null);
  }, []);

  const value = useMemo<AuthValue>(
    () => ({ status: state.status, session: state.session, refresh, login, logout, touch }),
    [state.status, state.session, refresh, login, logout, touch],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>');
  return value;
}
