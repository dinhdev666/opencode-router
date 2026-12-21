/**
 * Pure settings-form policy for the dashboard: the client-side mirror of the server's
 * `INT_SETTINGS` bounds and the text validation applied to a draft. Dependency-free so
 * the bounds can be unit tested against `src/admin/settings.ts` in the node vitest
 * environment.
 */

// Explicit `.js` extension: this module is also type-checked by the NodeNext test
// config, where extensionless relative imports are rejected.
import type { SettingsValues } from './types.js';

export interface NumericSpec {
  min: number;
  max: number;
  /** When set, values below it are only valid as exactly `0` (an "off" sentinel). */
  zeroOrMin?: number;
  hint: string;
}

/**
 * Client-side mirror of the server's `INT_SETTINGS` bounds, expressed in the unit the
 * field is edited in. Keeps `ignored[]`/400s from being the first feedback the operator gets.
 */
export const NUMERIC_SPECS: Record<string, NumericSpec> = {
  max_retries: { min: 1, max: 10, hint: 'Providers tried per request, including the first.' },
  provider_cooldown_ms: { min: 0, max: 3600, hint: 'Seconds a failing provider is skipped (0–3600).' },
  request_timeout_ms: { min: 1, max: 3600, hint: 'Seconds before an upstream call is aborted (1–3600).' },
  request_total_timeout_ms: { min: 0, max: 86400, hint: 'Whole-request deadline in seconds (0 = unlimited).' },
  model_sync_interval_ms: { min: 30, max: 86400, hint: 'Seconds between automatic catalog syncs (default 3 hours; 30–86400).' },
  log_retention_days: { min: 1, max: 3650, hint: 'Request logs are kept 3 days by default (1–3650).' },
  log_max_rows: { min: 0, max: 100_000_000, hint: 'Keep at most this many request logs (0 = no row cap).' },
  rollup_retention_days: { min: 1, max: 3650, hint: 'Days of archived log rollups kept for long-window stats.' },
  audit_retention_days: { min: 1, max: 3650, hint: 'Days of audit entries kept, independently of log retention (1–3650).' },
  stream_idle_timeout_ms: { min: 1, max: 3600, hint: 'Seconds of upstream silence before a streaming response is aborted (1–3600).' },
  // Mirrors `upstream_response_max_bytes` in src/admin/settings.ts: 0 is unlimited, any
  // real cap is at least 1 KiB so a normal response still fits.
  upstream_response_max_bytes: {
    min: 0,
    max: 1_073_741_824,
    zeroOrMin: 1_024,
    hint: 'Bytes buffered from one upstream response (0 = unlimited, otherwise 1 KiB–1 GiB).',
  },
};

export const DEFAULTS: SettingsValues = {
  rotation_strategy: 'round-robin',
  max_retries: '3',
  provider_cooldown_ms: '60',
  request_timeout_ms: '600',
  request_total_timeout_ms: '900',
  auto_sync_models: 'false',
  model_sync_interval_ms: '10800',
  log_retention_days: '3',
  log_max_rows: '0',
  rollup_retention_days: '90',
  audit_retention_days: '90',
  model_allow_unknown: 'false',
  upstream_user_agent: 'opencode-router/1.0',
  stream_idle_timeout_ms: '120',
  upstream_response_max_bytes: '0',
  alert_webhook_url: '',
  alert_min_severity: 'warn',
};

/**
 * Keys whose draft value differs from the loaded server baseline. A null draft or a null
 * baseline yields no keys: before `GET /admin/api/settings` resolves there is nothing the
 * form could legitimately PATCH, so a client-side default can never overwrite the live
 * configuration (A14).
 */
export function computeDirtyKeys(
  draft: SettingsValues | null,
  baseline: SettingsValues | null,
): string[] {
  if (!draft || !baseline) return [];
  return Object.keys(draft).filter((key) => draft[key] !== baseline[key]);
}

/** Empty drafts are rejected instead of coerced: `Number('') === 0` used to send 0 to the server. */
export function validateSettings(draft: SettingsValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const [key, spec] of Object.entries(NUMERIC_SPECS)) {
    const raw = (draft[key] ?? '').trim();
    if (raw === '') {
      errors[key] = 'A value is required.';
      continue;
    }
    if (!/^\d+$/.test(raw)) {
      errors[key] = 'Enter a whole number.';
      continue;
    }
    const numeric = Number(raw);
    if (spec.zeroOrMin !== undefined && numeric !== 0 && numeric < spec.zeroOrMin) {
      errors[key] = `Enter 0 for unlimited, or a value between ${spec.zeroOrMin} and ${spec.max}.`;
      continue;
    }
    if (numeric < spec.min || numeric > spec.max) {
      errors[key] = `Enter a value between ${spec.min} and ${spec.max}.`;
    }
  }
  const userAgent = (draft.upstream_user_agent ?? '').trim();
  if (!userAgent) errors.upstream_user_agent = 'A value is required.';
  else if (userAgent.length > 200) errors.upstream_user_agent = 'At most 200 characters.';
  else if (/[\r\n]/.test(userAgent)) errors.upstream_user_agent = 'Must not contain line breaks.';
  return errors;
}
