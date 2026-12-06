import { memo, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowUpRight, Check, ShieldCheck, Sparkles, TriangleAlert } from 'lucide-react';
import { setupSteps, useReadiness, type SetupStep } from '../lib/readiness';

export function ReadinessChecklist({
  steps,
  variant = 'full',
  onNavigate,
}: {
  steps: SetupStep[];
  variant?: 'full' | 'compact';
  onNavigate?: () => void;
}): ReactNode {
  if (variant === 'compact') {
    return (
      <ul className="space-y-1.5">
        {steps.map((step) => (
          <li key={step.key} className="flex items-center gap-2">
            <span
              className="flex h-4 w-4 flex-none items-center justify-center rounded-full border"
              style={{
                borderColor: step.done ? 'var(--ok-border)' : 'var(--border-strong)',
                background: step.done ? 'var(--ok-bg)' : 'transparent',
              }}
              aria-hidden
            >
              {step.done ? <Check className="h-2.5 w-2.5" style={{ color: 'var(--ok)' }} strokeWidth={3} /> : null}
            </span>
            <span className={`min-w-0 flex-1 truncate text-[12px] ${step.done ? 't-subtle line-through' : 't-muted'}`}>
              {step.label}
            </span>
            {step.done ? (
              <span className="text-[11px] t-subtle num">{step.count}</span>
            ) : (
              <Link
                to={step.to}
                onClick={onNavigate}
                className="flex items-center gap-0.5 text-[11px] font-medium t-fg hover:underline"
              >
                Fix <ArrowUpRight className="h-3 w-3" aria-hidden />
              </Link>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ol className="grid gap-2.5 sm:grid-cols-3">
      {steps.map((step, index) => (
        <li key={step.key} className="panel-flat flex flex-col gap-2 p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-2">
              <span
                className="flex h-5 w-5 items-center justify-center rounded-full border text-[10px] font-semibold"
                style={{
                  borderColor: step.done ? 'var(--ok-border)' : 'var(--border-strong)',
                  background: step.done ? 'var(--ok-bg)' : 'var(--panel-2)',
                  color: step.done ? 'var(--ok)' : 'var(--fg-subtle)',
                }}
              >
                {step.done ? <Check className="h-3 w-3" strokeWidth={3} aria-hidden /> : index + 1}
              </span>
              <span className="text-[12.5px] font-medium t-fg">{step.label}</span>
            </span>
            {step.done ? <span className="pill pill-ok">Ready</span> : null}
          </div>
          <p className="hint flex-1">{step.description}</p>
          <Link
            to={step.to}
            onClick={onNavigate}
            className="inline-flex items-center gap-1 text-[12px] font-medium t-fg hover:underline"
          >
            {step.done ? 'Review' : 'Configure'}
            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
          </Link>
        </li>
      ))}
    </ol>
  );
}

/** Prominent "Setup needed" banner shown on every dashboard page until the gateway is ready. */
function SetupBannerBase({ onNavigate }: { onNavigate?: () => void }): ReactNode {
  const { bootstrap, loading } = useReadiness();
  if (loading || !bootstrap || bootstrap.gatewayReady) return null;

  const steps = setupSteps(bootstrap);

  return (
    <section
      className="panel enter mb-5 overflow-hidden"
      style={{ borderColor: 'var(--warn-border)' }}
      aria-label="Setup needed"
    >
      <div
        className="flex flex-wrap items-start gap-3 px-4 py-3.5"
        style={{ background: 'linear-gradient(90deg, var(--warn-bg), transparent 65%)' }}
      >
        <span
          className="mt-0.5 flex h-7 w-7 flex-none items-center justify-center rounded-lg border"
          style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-bg)', color: 'var(--warn)' }}
        >
          <TriangleAlert className="h-4 w-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[13.5px] font-semibold tracking-tight t-fg">Setup needed</p>
          <p className="mt-0.5 text-[12.5px] t-muted">
            The gateway is reachable but not ready to serve <code className="mono">/v1</code> traffic yet. Finish the
            checklist below — each step links to the right tab.
          </p>
        </div>
        <Link to="/dashboard/settings" onClick={onNavigate} className="btn btn-secondary btn-sm">
          <ShieldCheck className="h-3.5 w-3.5" aria-hidden />
          Readiness
        </Link>
      </div>
      <div className="px-4 pb-4">
        <ReadinessChecklist steps={steps} onNavigate={onNavigate} />
      </div>
    </section>
  );
}

/** Renders on every page: memo so it only re-renders when readiness actually changes. */
export const SetupBanner = memo(SetupBannerBase);

/** Small ready-state counterpart used at the top of the Overview page. */
export function ReadyBanner(): ReactNode {
  const { bootstrap } = useReadiness();
  if (!bootstrap?.gatewayReady) return null;
  return (
    <div className="panel enter mb-5 flex flex-wrap items-center gap-3 px-4 py-3">
      <span
        className="flex h-7 w-7 flex-none items-center justify-center rounded-lg border"
        style={{ borderColor: 'var(--ok-border)', background: 'var(--ok-bg)', color: 'var(--ok)' }}
      >
        <Sparkles className="h-4 w-4" aria-hidden />
      </span>
      <p className="text-[12.5px] t-muted">
        Gateway ready — <span className="num t-fg">{bootstrap.providerCount}</span> providers,{' '}
        <span className="num t-fg">{bootstrap.modelCount}</span> models and{' '}
        <span className="num t-fg">{bootstrap.keyCount}</span> active keys.
      </p>
    </div>
  );
}