import type { ReactNode } from 'react';
import { useNow } from './hooks.js';
import { formatRelative } from './format.js';

/**
 * C-10: a relative timestamp that advances on its own slow interval. Scoping the ticker
 * to this component keeps the per-interval re-render out of the page that renders it.
 *
 * Consolidates the four page-local copies (Overview/Logs 30 s, Providers/Settings 60 s
 * with a custom fallback); every former call site passed its own `intervalMs`, so the
 * default here only applies to callers that omit it.
 */
export function RelativeTime({
  ts,
  intervalMs = 30_000,
  fallback = '—',
}: {
  ts: number | null | undefined;
  intervalMs?: number;
  fallback?: string;
}): ReactNode {
  const now = useNow(intervalMs);
  if (!ts) return <>{fallback}</>;
  return <>{formatRelative(ts, now)}</>;
}
