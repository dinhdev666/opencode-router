import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router-dom';
import { ArrowRight, Lock, ShieldCheck } from 'lucide-react';
import { AmbientBackground } from '../components/layout/AppShell';
import { BootScreen } from '../components/BootScreen';
import { Button } from '../components/ui/Button';
import { Field, PasswordInput } from '../components/ui/Input';
import { ThemeToggle } from '../components/layout/ThemeToggle';
import { useAuth } from '../lib/auth';
import { ApiError, extractErrorMessage } from '../lib/api';
import { useDocumentTitle } from '../lib/hooks';

interface LocationState {
  from?: string;
}

export function LoginPage(): ReactNode {
  const { status, login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [shake, setShake] = useState(false);

  useDocumentTitle('Sign in · OpenCode Router');

  useEffect(() => {
    if (!shake) return;
    const id = window.setTimeout(() => setShake(false), 460);
    return () => window.clearTimeout(id);
  }, [shake]);

  // W13: the probe decides between the form and a redirect; rendering the form first only
  // flashes it for anyone who already has a session.
  if (status === 'loading') return <BootScreen />;

  if (status === 'authenticated') {
    const state = location.state as LocationState | null;
    return <Navigate to={state?.from && state.from !== '/login' ? state.from : '/dashboard/overview'} replace />;
  }

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!password) {
      setError('Enter the dashboard password.');
      setShake(true);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await login(password);
      const state = location.state as LocationState | null;
      navigate(state?.from && state.from !== '/login' ? state.from : '/dashboard/overview', { replace: true });
    } catch (cause) {
      const message =
        cause instanceof ApiError && cause.status === 429
          ? 'Too many failed attempts. Try again in a few minutes.'
          : extractErrorMessage(cause, 'Sign in failed');
      setError(message);
      setShake(true);
      setPassword('');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center px-4 py-10">
      <AmbientBackground />

      <div className="absolute right-4 top-4 z-20">
        <ThemeToggle />
      </div>

      <div className={`relative z-10 w-full max-w-[26rem] ${shake ? 'shake' : ''}`}>
        <div className="mb-5 flex flex-col items-center text-center">
          <span
            className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border"
            style={{ borderColor: 'var(--border-strong)', background: 'var(--panel-2)', boxShadow: 'var(--inset-hi)' }}
            aria-hidden
          >
            <svg viewBox="0 0 24 24" className="h-5 w-5">
              <path d="M7 17V7l10 10V7" fill="none" stroke="var(--fg)" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </span>
          <h1 className="text-[24px] font-semibold tracking-[-0.035em] t-fg">OpenCode Router</h1>
          <p className="mt-1 text-[13px] t-muted">Multi-provider LLM gateway control plane</p>
        </div>

        <form className="panel-solid enter p-5" onSubmit={(event) => void submit(event)}>
          <div className="mb-4 flex items-center gap-2">
            <span
              className="flex h-7 w-7 items-center justify-center rounded-lg border"
              style={{ borderColor: 'var(--border)', background: 'var(--panel-2)', color: 'var(--fg-subtle)' }}
            >
              <Lock className="h-3.5 w-3.5" aria-hidden />
            </span>
            <div>
              <p className="text-[13px] font-medium t-fg">Dashboard sign in</p>
              <p className="hint">Session cookie · 7 day lifetime</p>
            </div>
          </div>

          <Field label="Password" htmlFor="okr-password" error={error} required>
            <PasswordInput
              id="okr-password"
              value={password}
              onChange={setPassword}
              autoFocus
              invalid={Boolean(error)}
              autoComplete="current-password"
            />
          </Field>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            className="mt-4 w-full"
            loading={submitting}
            icon={<ArrowRight className="h-4 w-4" aria-hidden />}
          >
            {submitting ? 'Signing in…' : 'Sign in'}
          </Button>

          <p className="hint mt-3 flex items-start gap-1.5">
            <ShieldCheck className="mt-0.5 h-3.5 w-3.5 flex-none" aria-hidden />
            Sign in with the dashboard password from Settings. Failed attempts are rate limited per IP.
          </p>
        </form>

        <p className="mt-4 text-center text-[11px] t-subtle">
          Dashboard at <span className="mono">/dashboard</span> · API at <span className="mono">/v1</span>
        </p>
      </div>
    </div>
  );
}