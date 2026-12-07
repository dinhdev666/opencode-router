/**
 * Unit conversion between the values the server stores (milliseconds) and the unit the
 * Settings form edits them in (seconds). Dependency-free so the rounding rules can be
 * unit tested in the node vitest environment.
 */

// Explicit `.js` extension: this module is also type-checked by the NodeNext test
// config, where extensionless relative imports are rejected.
import type { SettingsValues } from './types.js';

/** Settings edited in seconds while the server stores milliseconds. */
export const SECOND_SETTINGS: ReadonlySet<string> = new Set([
  'provider_cooldown_ms',
  'request_timeout_ms',
  'model_sync_interval_ms',
  'stream_idle_timeout_ms',
]);

export function msToSeconds(value: string): string {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? String(Math.round(numeric / 1000)) : '';
}

export function secondsToMs(value: string): string {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? String(Math.round(numeric * 1000)) : '';
}

/** Server units (ms) → the unit the field is edited in (seconds). */
export function toDisplaySettings(values: SettingsValues): SettingsValues {
  const out: SettingsValues = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = SECOND_SETTINGS.has(key) ? msToSeconds(value) : value;
  }
  return out;
}

/** Edited units (seconds) → the unit the server stores (ms). */
export function toServerSettings(values: SettingsValues): SettingsValues {
  const out: SettingsValues = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = SECOND_SETTINGS.has(key) ? secondsToMs(value) : value;
  }
  return out;
}

/** Key-by-key comparison with no key-set assumption (a server key outside the mirror is fine). */
export function sameValues(a: SettingsValues, b: SettingsValues): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}
