import type { ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { LogOut, Menu, ShieldCheck } from 'lucide-react';
import { navItemForPath } from './nav';
import { ThemeToggle } from './ThemeToggle';
import { LiveIndicator } from './LiveIndicator';
import { IconButton } from '../ui/Button';
import { useReadiness } from '../../lib/readiness';
import { useAuth } from '../../lib/auth';
import { useToast } from '../ui/Toast';

export function Topbar({ onOpenMobile }: { onOpenMobile: () => void }): ReactNode {
  const location = useLocation();
  const navigate = useNavigate();
  const toast = useToast();
  const { logout } = useAuth();
  const { bootstrap, realtime } = useReadiness();
  const item = navItemForPath(location.pathname);
  const ready = Boolean(bootstrap?.gatewayReady);

  return (
    <header
      className="sticky top-0 z-40 border-b"
      style={{
        borderColor: 'var(--border)',
        background: 'color-mix(in srgb, var(--bg) 78%, transparent)',
        backdropFilter: 'blur(18px) saturate(150%)',
        WebkitBackdropFilter: 'blur(18px) saturate(150%)',
      }}
    >
      <div className="mx-auto flex w-full max-w-[1440px] items-center gap-3 px-4 py-2.5 sm:px-6">
        <IconButton
          label="Open navigation"
          icon={<Menu className="h-4 w-4" />}
          onClick={onOpenMobile}
          className="lg:hidden"
        />

        <div className="min-w-0 flex-1">
          <h1 className="truncate text-[14px] font-semibold tracking-[-0.02em] t-fg">
            {item?.label ?? 'Dashboard'}
          </h1>
          <p className="hint hidden truncate sm:block">{item?.description ?? 'OpenCode Router control plane'}</p>
        </div>

        <Link
          to="/dashboard/settings"
          className={`pill ${ready ? 'pill-ok' : 'pill-warn'} hidden sm:inline-flex`}
          title={ready ? 'Gateway is ready to serve /v1 traffic' : 'Finish setup to serve /v1 traffic'}
        >
          {ready ? <span className="dot" aria-hidden /> : <ShieldCheck className="h-3 w-3" aria-hidden />}
          {ready ? 'Gateway ready' : 'Setup needed'}
        </Link>

        <LiveIndicator
          mode={realtime.mode}
          activeRequests={realtime.stats?.activeRequests ?? bootstrap?.activeRequests ?? 0}
          requestsLast60s={realtime.stats?.requestsLast60s}
          className="hidden md:flex"
        />

        <ThemeToggle />

        <IconButton
          label="Sign out"
          icon={<LogOut className="h-4 w-4" />}
          onClick={() => {
            void logout().then(() => {
              toast.info('Signed out', 'Your dashboard session was cleared.');
              navigate('/login', { replace: true });
            });
          }}
        />
      </div>
    </header>
  );
}