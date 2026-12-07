import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { Button } from './ui/Button';

interface ErrorBoundaryProps {
  children: ReactNode;
  /**
   * `page` (default) fills the viewport — used by the last-resort boundary in main.tsx.
   * `section` renders inside the shell so the per-route boundary (WEB-12) keeps the
   * sidebar, topbar and live connection available while a single page is broken.
   */
  layout?: 'page' | 'section';
}

interface ErrorBoundaryState {
  message: string | null;
}

/**
 * W4: a single unexpected payload used to unmount the whole dashboard with no message
 * (e.g. a model row whose `capabilities.input` is not an array). A render throw is caught
 * here and replaced by an alert panel that keeps a way back: reload or go to Overview.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { message: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Render failures must stay diagnosable with the console only (no error-reporting dep).
    console.error('[dashboard] render failed', error, info.componentStack);
  }

  private reload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    const { message } = this.state;
    if (message === null) return this.props.children;
    const section = this.props.layout === 'section';
    return (
      <div className={section ? 'flex justify-center py-6' : 'flex min-h-screen items-center justify-center px-4 py-10'}>
        <div
          className="panel-solid w-full max-w-[32rem] p-5"
          role="alert"
          style={{ borderColor: 'var(--err-border)', background: 'var(--err-bg)' }}
        >
          <div className="flex items-start gap-2.5">
            <span
              className="mt-0.5 flex h-8 w-8 flex-none items-center justify-center rounded-lg border"
              style={{ borderColor: 'var(--err-border)', background: 'var(--panel-2)', color: 'var(--err)' }}
            >
              <TriangleAlert className="h-4 w-4" aria-hidden />
            </span>
            <div className="min-w-0">
              <p className="text-[13px] font-medium t-fg">The dashboard hit an unexpected error</p>
              <p className="hint mt-1 break-words">{message}</p>
            </div>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            <Button variant="primary" icon={<RefreshCw className="h-4 w-4" aria-hidden />} onClick={this.reload}>
              Reload dashboard
            </Button>
            <a className="btn btn-secondary" href="/dashboard/overview">
              Go to Overview
            </a>
          </div>
        </div>
      </div>
    );
  }
}
