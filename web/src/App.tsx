import { useState, type ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { CircleAlert } from 'lucide-react';
import { AmbientBackground, AppShell } from './components/layout/AppShell';
import { BootScreen } from './components/BootScreen';
import { LoginPage } from './pages/Login';
import { OverviewPage } from './pages/Overview';
import { KeysPage } from './pages/Keys';
import { ProvidersPage } from './pages/Providers';
import { ModelsPage } from './pages/Models';
import { LogsPage } from './pages/Logs';
import { SettingsPage } from './pages/Settings';
import { Button } from './components/ui/Button';
import { useAuth } from './lib/auth';

/**
 * P08: the boot session probe could not reach the gateway (network failure, timeout or
 * 5xx). Rendering the login form — or redirecting to it — would claim the operator was
 * signed out; instead the boot route stays retryable.
 */
function GatewayUnavailable(): ReactNode {
  const { refresh } = useAuth();
  const [retrying, setRetrying] = useState(false);

  const retry = async (): Promise<void> => {
    setRetrying(true);
    try {
      await refresh();
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center px-4 py-10">
      <AmbientBackground />
      <div className="panel-solid enter relative z-10 w-full max-w-[26rem] p-5 text-center" role="alert">
        <div
          className="mx-auto mb-3 flex h-9 w-9 items-center justify-center rounded-xl border"
          style={{ borderColor: 'var(--border)', background: 'var(--panel-2)', color: 'var(--fg-subtle)' }}
        >
          <CircleAlert className="h-4 w-4" aria-hidden />
        </div>
        <p className="text-[14px] font-medium t-fg">Cannot reach the gateway</p>
        <p className="mt-1 text-[12px] t-muted">
          The dashboard session could not be checked, so you have not been signed out. The gateway may be restarting —
          retry in a moment.
        </p>
        <Button className="mt-4" variant="primary" loading={retrying} onClick={() => void retry()}>
          Retry
        </Button>
      </div>
    </div>
  );
}

/** Redirects to /login (remembering the intended path) until the session is valid. */
function RequireAuth({ children }: { children: ReactNode }): ReactNode {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <BootScreen />;
  if (status === 'unavailable') return <GatewayUnavailable />;
  if (status !== 'authenticated') {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }
  return children;
}

function RootRedirect(): ReactNode {
  const { status } = useAuth();
  if (status === 'loading') return <BootScreen />;
  // P08: an unreachable gateway is not a signed-out operator, so do not bounce to /login.
  if (status === 'unavailable') return <GatewayUnavailable />;
  return <Navigate to={status === 'authenticated' ? '/dashboard/overview' : '/login'} replace />;
}

export function App(): ReactNode {
  return (
    <Routes>
      <Route path="/" element={<RootRedirect />} />
      <Route path="/login" element={<LoginPage />} />
      <Route
        path="/dashboard"
        element={
          <RequireAuth>
            <AppShell />
          </RequireAuth>
        }
      >
        <Route index element={<Navigate to="overview" replace />} />
        <Route path="overview" element={<OverviewPage />} />
        <Route path="keys" element={<KeysPage />} />
        <Route path="providers" element={<ProvidersPage />} />
        <Route path="models" element={<ModelsPage />} />
        <Route path="logs" element={<LogsPage />} />
        <Route path="settings" element={<SettingsPage />} />
        <Route path="*" element={<Navigate to="overview" replace />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}