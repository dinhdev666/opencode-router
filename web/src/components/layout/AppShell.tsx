import { useState, type ReactNode } from 'react';
import { Outlet, useLocation } from 'react-router-dom';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { ErrorBoundary } from '../ErrorBoundary';
import { ReadinessProvider } from '../../lib/readiness';
import { routeBoundaryKey } from '../../lib/route-key';

/** Ambient background layers shared by every authenticated page. */
export function AmbientBackground(): ReactNode {
  return (
    <>
      <div className="ambient" aria-hidden />
      <div className="grain" aria-hidden />
    </>
  );
}

export function AppShell(): ReactNode {
  const [mobileOpen, setMobileOpen] = useState(false);
  const location = useLocation();

  return (
    <ReadinessProvider>
      <div className="relative min-h-screen">
        <AmbientBackground />
        <Sidebar mobileOpen={mobileOpen} onClose={() => setMobileOpen(false)} />

        <div className="relative z-10 flex min-h-screen flex-col lg:pl-[248px]">
          {/* W10: keyboard users must be able to jump the sidebar/topbar chrome. */}
          <a className="skip-link" href="#main">
            Skip to content
          </a>
          <Topbar onOpenMobile={() => setMobileOpen(true)} />
          <main
            id="main"
            tabIndex={-1}
            className="mx-auto w-full max-w-[1440px] flex-1 px-4 pb-20 pt-5 sm:px-6"
          >
            {/* WEB-12: a crash inside one page must not blank the shell. B-18: key the
                boundary by route identity (pathname), not `location.key` — every `replace`
                query update mints a new key and remounted the whole page, dropping Logs
                input focus and local state. The outer boundary in main.tsx stays as the
                last resort for the shell. */}
            <ErrorBoundary key={routeBoundaryKey(location)} layout="section">
              <Outlet />
            </ErrorBoundary>
          </main>
          <footer className="mx-auto w-full max-w-[1440px] px-4 pb-8 sm:px-6">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] t-subtle">
              <span>OpenCode Router · dashboard served from web/dist</span>
              <span className="mono">/admin/api · /v1/chat/completions · /v1/messages</span>
            </div>
          </footer>
        </div>
      </div>
    </ReadinessProvider>
  );
}
