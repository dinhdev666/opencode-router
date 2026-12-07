import type { ReactNode } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/layout/AppShell';
import { BootScreen } from './components/BootScreen';
import { LoginPage } from './pages/Login';
import { OverviewPage } from './pages/Overview';
import { KeysPage } from './pages/Keys';
import { ProvidersPage } from './pages/Providers';
import { ModelsPage } from './pages/Models';
import { LogsPage } from './pages/Logs';
import { SettingsPage } from './pages/Settings';
import { useAuth } from './lib/auth';

/** Redirects to /login (remembering the intended path) until the session is valid. */
function RequireAuth({ children }: { children: ReactNode }): ReactNode {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <BootScreen />;
  if (status !== 'authenticated') {
    return <Navigate to="/login" replace state={{ from: `${location.pathname}${location.search}` }} />;
  }
  return children;
}

function RootRedirect(): ReactNode {
  const { status } = useAuth();
  if (status === 'loading') return <BootScreen />;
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