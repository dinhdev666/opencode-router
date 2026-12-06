import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api, setUnauthorizedHandler } from './api';
import type { SessionResponse } from './types';

export type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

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
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [session, setSession] = useState<SessionResponse | null>(null);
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
      setSession(next);
      setStatus(next.authenticated ? 'authenticated' : 'anonymous');
    } catch {
      if (!mounted.current) return;
      setSession(null);
      setStatus('anonymous');
    }
  }, []);

  const login = useCallback(async (password: string) => {
    await api.login(password);
    const next = await api.session();
    if (!mounted.current) return;
    setSession(next);
    setStatus('authenticated');
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } finally {
      if (mounted.current) {
        setSession(null);
        setStatus('anonymous');
      }
    }
  }, []);

  const touch = useCallback(() => {
    setStatus((current) => (current === 'loading' ? 'authenticated' : current));
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    setUnauthorizedHandler(() => setStatus('anonymous'));
    return () => setUnauthorizedHandler(null);
  }, []);

  const value = useMemo<AuthValue>(
    () => ({ status, session, refresh, login, logout, touch }),
    [status, session, refresh, login, logout, touch],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside <AuthProvider>');
  return value;
}