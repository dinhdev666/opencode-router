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
import { api, setUnauthorizedHandler } from './api';
import { authReducer, initialAuthState, type AuthStatus } from './auth-state';
import type { SessionResponse } from './types';

export type { AuthStatus } from './auth-state';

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
      const next = await api.session();
      if (!mounted.current) return;
      dispatch({ type: 'resolved', session: next, authenticated: next.authenticated });
    } catch {
      if (!mounted.current) return;
      dispatch({ type: 'resolved', session: null, authenticated: false });
    }
  }, []);

  const login = useCallback(async (password: string) => {
    await api.login(password);
    const next = await api.session();
    if (!mounted.current) return;
    dispatch({ type: 'resolved', session: next, authenticated: true });
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      if (mounted.current) dispatch({ type: 'resolved', session: null, authenticated: false });
    }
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