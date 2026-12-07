import type { ReactNode } from 'react';
import { LoaderCircle } from 'lucide-react';

/**
 * Session-probe placeholder shared by the router guards and the login page, so a
 * visitor never sees a form (or a page) that the pending probe may immediately replace.
 */
export function BootScreen(): ReactNode {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3">
      <div className="ambient" aria-hidden />
      <LoaderCircle className="spin h-5 w-5 t-muted" aria-hidden />
      <p className="text-[12px] t-subtle" role="status">
        Checking dashboard session…
      </p>
    </div>
  );
}
