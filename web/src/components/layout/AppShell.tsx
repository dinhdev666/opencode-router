import { useState, type ReactNode } from 'react';
import { Outlet } from 'react-router-dom';
import { Sidebar } from './Sidebar';
import { Topbar } from './Topbar';
import { ReadinessProvider } from '../../lib/readiness';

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
            <Outlet />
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