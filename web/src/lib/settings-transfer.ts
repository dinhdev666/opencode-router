/**
 * Pure policy for the dashboard settings backup/restore flow: the download filename and
 * the client-side envelope check applied to a file picked by the operator. Dependency-free
 * so the node vitest environment can exercise it without a DOM.
 *
 * Nothing in this module may log the password or the snapshot: the snapshot carries
 * provider API keys, gateway key hashes and the dashboard password hash.
 */

// Explicit `.js` extension: this module is also type-checked by the NodeNext test
// config, where extensionless relative imports are rejected.
import type { SettingsSnapshot } from './types.js';

/** The server always emits v1 of the envelope; importing anything else is refused client-side. */
export const SNAPSHOT_KIND = 'opencode-router.settings';
export const SNAPSHOT_VERSION = 1;
export const ENCRYPTED_SNAPSHOT_KIND = 'opencode-router.settings.encrypted';

/**
 * Local ceiling for a picked file. The admin route rejects a larger body with 413, but
 * reading a multi-hundred-megabyte file into memory first would already hurt the tab.
 */
export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;

/** Server filename shape, mirrored client-side when the response omits `content-disposition`. */
export function snapshotFilename(exportedAt: number): string {
  const date = new Date(exportedAt);
  const stamp = Number.isFinite(exportedAt) ? date : new Date(0);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const year = stamp.getFullYear();
  const month = pad(stamp.getMonth() + 1);
  const day = pad(stamp.getDate());
  const hours = pad(stamp.getHours());
  const minutes = pad(stamp.getMinutes());
  const seconds = pad(stamp.getSeconds());
  return `opencode-router-settings-${year}${month}${day}-${hours}${minutes}${seconds}.json`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Validated snapshot, or the operator-facing reason the file was refused. */
export type SnapshotParseResult =
  | { ok: true; snapshot: SettingsSnapshot }
  | { ok: false; error: string };

export type BackupParseResult =
  | { ok: true; snapshot: SettingsSnapshot; encrypted: false }
  | { ok: true; envelope: Record<string, unknown>; encrypted: true }
  | { ok: false; error: string };

/**
 * Validates the envelope the admin API accepts. Only the fields the server actually
 * requires are checked: a snapshot round-tripped through a newer router must still import.
 */
export function parseSnapshot(value: unknown): SnapshotParseResult {
  const root = asRecord(value);
  if (!root) return { ok: false, error: 'The file does not contain a settings snapshot object.' };
  if (root.kind !== SNAPSHOT_KIND || root.version !== SNAPSHOT_VERSION) {
    return { ok: false, error: 'The file is not an OpenCode Router settings snapshot (or a version this dashboard cannot read).' };
  }
  if (asRecord(root.settings) === null) {
    return { ok: false, error: 'The snapshot is malformed: “settings” must be an object.' };
  }
  for (const field of ['providers', 'models', 'apiKeys'] as const) {
    if (!Array.isArray(root[field])) {
      return { ok: false, error: `The snapshot is malformed: “${field}” must be an array.` };
    }
  }
  if (typeof root.exportedAt !== 'number' || !Number.isFinite(root.exportedAt)) {
    return { ok: false, error: 'The snapshot is malformed: “exportedAt” must be a valid timestamp.' };
  }
  // The arrays are passed on untouched: the dashboard must not normalise the snapshot it
  // is about to hand to the server.
  return { ok: true, snapshot: root as unknown as SettingsSnapshot };
}

/**
 * Accepts a raw JSON body or a response body that is already parsed. Every failure is
 * reported as copy, so no caller has to special-case a `SyntaxError`.
 */
export function readSnapshotBody(body: string | unknown): SnapshotParseResult {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      return { ok: false, error: 'The selected file is not valid JSON.' };
    }
  }
  return parseSnapshot(parsed);
}

export function parseBackup(value: unknown): BackupParseResult {
  const root = asRecord(value);
  if (root?.kind === ENCRYPTED_SNAPSHOT_KIND) {
    return { ok: true, envelope: root, encrypted: true };
  }
  const parsed = parseSnapshot(value);
  return parsed.ok ? { ...parsed, encrypted: false } : parsed;
}

/**
 * Decodes the snapshot out of a picked file. `readAsDataURL` is used instead of
 * `readAsText` so a truncated read fails loudly here rather than as a server-side 400.
 */
export function decodeSnapshotContent(content: string): SnapshotParseResult {
  const comma = content.indexOf(',');
  const payload = content.startsWith('data:') && comma >= 0 ? content.slice(comma + 1) : content;
  let binary: string;
  try {
    binary = atob(payload);
  } catch {
    return { ok: false, error: 'The selected file could not be decoded.' };
  }
  // `FileReader.readAsDataURL` base64-encodes the file's UTF-8 bytes; `atob` yields a
  // Latin-1/binary string, so non-ASCII provider names would become mojibake. Decode the
  // bytes as strict UTF-8 instead, preferring an explicit error over silently mangled copy.
  let text: string;
  try {
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, error: 'The selected file could not be decoded as UTF-8.' };
  }
  return readSnapshotBody(text);
}

export function decodeBackupContent(content: string): BackupParseResult {
  const comma = content.indexOf(',');
  const payload = content.startsWith('data:') && comma >= 0 ? content.slice(comma + 1) : content;
  let binary: string;
  try {
    binary = atob(payload);
  } catch {
    return { ok: false, error: 'The selected file could not be decoded.' };
  }
  let text: string;
  try {
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, error: 'The selected file could not be decoded as UTF-8.' };
  }
  try {
    return parseBackup(JSON.parse(text) as unknown);
  } catch {
    return { ok: false, error: 'The selected file is not valid JSON.' };
  }
}

/** The server filename, or the same shape derived from the snapshot's own `exportedAt`. */
export function snapshotDownloadFilename(
  headerFilename: string | null | undefined,
  snapshot: unknown,
  now: number,
): string {
  const fromServer = headerFilename?.trim();
  if (fromServer) return fromServer;
  const exportedAt = asRecord(snapshot)?.exportedAt;
  return snapshotFilename(typeof exportedAt === 'number' && Number.isFinite(exportedAt) ? exportedAt : now);
}
