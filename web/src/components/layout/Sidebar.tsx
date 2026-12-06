import { memo, type ReactNode } from 'react';
import { NavLink, Link } from 'react-router-dom';
import { X, Zap } from 'lucide-react';
import { NAV_ITEMS } from './nav';
import { useReadiness } from '../../lib/readiness';
import { useDialogFocus } from '../../lib/useDialogFocus';
import { ReadinessChecklist } from '../SetupBanner';
import { setupSteps } from '../../lib/readiness';

function BrandMark(): ReactNode {
  return (
    <span
      className="flex h-8 w-8 flex-none items-center justify-center rounded-lg border"
      style={{ borderColor: 'var(--border-strong)', background: 'var(--panel-2)', boxShadow: 'var(--inset-hi)' }}
      aria-hidden
    >
      <svg viewBox="0 0 24 24" className="h-4 w-4">
        <path
          d="M7 17V7l10 10V7"
          fill="none"
          stroke="var(--fg)"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

function SidebarBase({ mobileOpen, onClose }: { mobileOpen: boolean; onClose: () => void }): ReactNode {
  const { bootstrap } = useReadiness();
  const steps = setupSteps(bootstrap);
  const ready = Boolean(bootstrap?.gatewayReady);
  // The drawer is the only overlay here: focus trap, Escape and focus restore.
  const mobileRef = useDialogFocus<HTMLElement>({ open: mobileOpen, onClose });

  const content = (
    <div className="flex h-full flex-col gap-4 p-3.5">
      <div className="flex items-center justify-between gap-2 px-1 pt-1">
        <Link to="/dashboard/overview" className="flex min-w-0 items-center gap-2.5" onClick={onClose}>
          <BrandMark />
          <span className="min-w-0">
            <span className="block truncate text-[13.5px] font-semibold tracking-[-0.02em] t-fg">OpenCode Router</span>
            <span className="block text-[10.5px] t-subtle num">
              v{bootstrap?.version ?? '1.0.0'} · LLM gateway
            </span>
          </span>
        </Link>
        <button
          type="button"
          className="btn btn-ghost btn-icon btn-sm lg:hidden"
          onClick={onClose}
          aria-label="Close navigation"
        >
          <X className="h-4 w-4" aria-hidden />
        </button>
      </div>

      <nav className="flex flex-col gap-0.5" aria-label="Dashboard sections">
        {NAV_ITEMS.map((item) => (
          <NavLink key={item.to} to={item.to} onClick={onClose} className="nav-item" title={item.description}>
            <item.icon className="nav-icon" aria-hidden />
            <span className="truncate">{item.label}</span>
          </NavLink>
        ))}
      </nav>

      <div className="mt-auto space-y-3">
        <div className="panel-flat p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.12em] t-subtle">Readiness</span>
            <span className={`pill ${ready ? 'pill-ok' : 'pill-warn'}`}>
              <span className="dot" aria-hidden />
              {ready ? 'Ready' : 'Setup'}
            </span>
          </div>
          <ReadinessChecklist steps={steps} variant="compact" onNavigate={onClose} />
        </div>

        <div className="flex items-center gap-2 px-1 text-[10.5px] t-subtle">
          <Zap className="h-3 w-3" aria-hidden />
          <span className="truncate">
            Port 20125 · <span className="mono">/v1</span> surface
          </span>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <aside
        className="fixed inset-y-0 left-0 z-30 hidden w-[248px] border-r lg:block"
        style={{ borderColor: 'var(--border)', background: 'color-mix(in srgb, var(--bg) 82%, transparent)', backdropFilter: 'blur(20px)' }}
      >
        {content}
      </aside>

      {mobileOpen ? (
        <>
          <div className="backdrop lg:hidden" onClick={onClose} aria-hidden />
          <aside
            ref={mobileRef}
            className="fixed inset-y-0 left-0 z-[80] w-[264px] border-r lg:hidden"
            style={{ borderColor: 'var(--border)', background: 'var(--panel-strong)', backdropFilter: 'blur(28px)' }}
            role="dialog"
            aria-modal="true"
            aria-label="Navigation"
          >
            {content}
          </aside>
        </>
      ) : null}
    </>
  );
}
/** Always-mounted navigation: memo keeps it out of page-level re-render cascades. */
export const Sidebar = memo(SidebarBase);
