/** Number / time / token formatting helpers. All output is intentionally compact. */

const numberFormat = new Intl.NumberFormat('en-US');
const compactFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const dateTimeFormat = new Intl.DateTimeFormat('en-GB', {
  year: 'numeric',
  month: 'short',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const dateFormat = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: 'short', day: '2-digit' });
const axisTimeFormat = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
const axisDateFormat = new Intl.DateTimeFormat('en-GB', { month: 'short', day: '2-digit' });

export function formatNumber(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0';
  return numberFormat.format(value);
}

export function formatCompact(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '0';
  if (Math.abs(value) < 1000) return numberFormat.format(value);
  return compactFormat.format(value);
}

export function formatTokens(value: number | null | undefined): string {
  return formatCompact(value);
}

/**
 * Formats a **fraction** (0.42 → `42.0%`). Callers must pass the raw ratio, never a
 * value already multiplied by 100; `StatsTotals.successRate` is a fraction.
 */
export function formatPercent(fraction: number | null | undefined, digits = 1): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return '—';
  return `${(fraction * 100).toFixed(digits)}%`;
}

/** Human duration from milliseconds: `820ms`, `1.4s`, `2m 05s`, `3h 12m`, `4d 6h`. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  if (Math.abs(ms) < 1) return '0ms';
  // WEB-10: round before branching. Branching on the unrounded value printed `1000ms`
  // for 999.6 — the one value the sub-second branch promises never to emit — and made a
  // value that rounds onto a boundary disagree with the boundary itself. `totalSeconds`
  // below already rounds, so every branch now shares the same rounded magnitude.
  const rounded = Math.round(ms);
  const magnitude = Math.abs(rounded);
  if (magnitude < 1000) return `${rounded}ms`;
  if (magnitude < 60_000) return `${(ms / 1000).toFixed(magnitude < 10_000 ? 2 : 1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

export function formatUptime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—';
  return formatDuration(ms);
}

/** Countdown for cooldowns: `1m 20s`, `now`. */
export function formatCountdown(until: number | null | undefined, now = Date.now()): string {
  if (!until) return '—';
  const remaining = until - now;
  if (remaining <= 0) return 'now';
  return formatDuration(remaining);
}

export function formatRelative(ts: number | null | undefined, now = Date.now()): string {
  if (!ts) return '—';
  const diff = now - ts;
  if (diff < 0) return 'in a moment';
  if (diff < 5_000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
  return dateFormat.format(new Date(ts));
}

export function formatDateTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  return dateTimeFormat.format(new Date(ts));
}

/** Timestamp for chart axes: `14:05` inside a day, `Mar 04` beyond it. */
export function formatAxisTime(ts: number, spanMs: number): string {
  const format = spanMs <= 36 * 3_600_000 ? axisTimeFormat : axisDateFormat;
  return format.format(new Date(ts));
}

export function titleCase(value: string): string {
  return value
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
    .trim();
}

export function surfaceLabel(surface: string | null | undefined): string {
  switch (surface) {
    case 'chat':
      return 'Chat';
    case 'responses':
      return 'Responses';
    case 'messages':
      return 'Messages';
    case 'embeddings':
      return 'Embeddings';
    default:
      return titleCase(surface ?? 'unknown');
  }
}

export function statusTone(status: number | null | undefined): 'ok' | 'warn' | 'err' | 'neutral' {
  if (status === null || status === undefined) return 'neutral';
  if (status >= 200 && status < 300) return 'ok';
  if (status >= 300 && status < 400) return 'neutral';
  if (status === 429) return 'warn';
  if (status >= 400 && status < 500) return 'warn';
  if (status >= 500) return 'err';
  return 'neutral';
}
