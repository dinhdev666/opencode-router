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
const timeFormat = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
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

export function formatBytes(bytes: number | null | undefined, digits = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : digits)} ${units[unit]}`;
}

/** Human duration from milliseconds: `820ms`, `1.4s`, `2m 05s`, `3h 12m`, `4d 6h`. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  const abs = Math.abs(ms);
  if (abs < 1) return '0ms';
  if (abs < 1000) return `${Math.round(ms)}ms`;
  if (abs < 60_000) return `${(ms / 1000).toFixed(abs < 10_000 ? 2 : 1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

export function formatLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms <= 0) return '—';
  return formatDuration(ms);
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

export function formatDate(ts: number | null | undefined): string {
  if (!ts) return '—';
  return dateFormat.format(new Date(ts));
}

export function formatTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  return timeFormat.format(new Date(ts));
}

/** Timestamp for chart axes: `14:05` inside a day, `Mar 04` beyond it. */
export function formatAxisTime(ts: number, spanMs: number): string {
  const format = spanMs <= 36 * 3_600_000 ? axisTimeFormat : axisDateFormat;
  return format.format(new Date(ts));
}

export function formatSettingsNumber(key: string, value: string | number | null | undefined): string {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return String(value ?? '—');
  if (key.endsWith('_ms')) return formatDuration(numeric);
  if (key.endsWith('_days')) return `${numeric} days`;
  return formatNumber(numeric);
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
    default:
      return titleCase(surface ?? 'unknown');
  }
}

export function truncate(value: string | null | undefined, max = 80): string {
  if (!value) return '';
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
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

export function cooldownTone(remainingMs: number): 'ok' | 'warn' | 'err' {
  if (remainingMs <= 0) return 'ok';
  if (remainingMs < 30_000) return 'warn';
  return 'err';
}

export function maskSecret(value: string | null | undefined): string {
  if (!value) return '—';
  if (value.length <= 8) return '••••••••';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}
