import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Activity,
  ArrowUpRight,
  Check,
  Clock,
  Database,
  Download,
  HardDriveDownload,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  Upload,
  Users,
  Zap,
} from 'lucide-react';
import { PageHeader, SectionCard } from '../components/ui/Card';
import { Button, IconButton } from '../components/ui/Button';
import { Pill } from '../components/ui/Badge';
import { CopyButton, CopyableId, InfoRow } from '../components/ui/misc';
import { EmptyState, ErrorNote, SkeletonTable } from '../components/ui/Feedback';
import { ConfirmDialog, Modal } from '../components/ui/Modal';
import { Field, PasswordInput, Select, Switch, TextInput } from '../components/ui/Input';
import { ReadinessChecklist } from '../components/SetupBanner';
import { useToast } from '../components/ui/Toast';
import { useReadiness, setupSteps } from '../lib/readiness';
import { useAuth } from '../lib/auth';
import { ApiError, api, extractErrorMessage, setUnauthorizedRedirectsSuspended } from '../lib/api';
import { useDebounced, useDocumentTitle, useResource } from '../lib/hooks';
import { fieldAriaIds } from '../lib/field-aria';
import { formatDateTime, formatDuration, formatNumber, formatUptime, titleCase } from '../lib/format';
import { RelativeTime } from '../lib/relative-time.js';
import {
  settingsValues,
  type AuditQuery,
  type DiagnosticCheck,
  type DiagnosticsResponse,
  type DiagnosticStatus,
  type SessionInfo,
  type SettingsImportResult,
  type SettingsSnapshot,
  type SettingsValues,
} from '../lib/types';
import { DEFAULTS, NUMERIC_SPECS, computeDirtyKeys, validateSettings } from '../lib/settings-form';
import { sameValues, toDisplaySettings, toServerSettings } from '../lib/settings-units';
import { downloadBlob } from '../lib/download.js';
import { passwordChangeErrorField, transferErrorField } from '../lib/form-errors';
import { summariseSyncResult } from '../lib/sync-summary';
import {
  MAX_SNAPSHOT_BYTES,
  decodeBackupContent,
  snapshotDownloadFilename,
  type BackupParseResult,
} from '../lib/settings-transfer';

const ROTATION_STRATEGIES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'round-robin', label: 'Round robin' },
  { value: 'priority', label: 'Priority' },
  { value: 'random', label: 'Random' },
  { value: 'health', label: 'Health weighted' },
];

function isTrue(value: string | undefined): boolean {
  return value === 'true' || value === '1';
}

/* ------------------------------------------------ diagnostics panel (C-06, B-20) */

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The endpoint ships with the parallel admin stream, so an older server answers 404
 * or an unexpected body. Both must hide the panel rather than break the page, and an
 * unknown check status is downgraded to `warn` so it can never look healthy by accident.
 */
function parseDiagnostics(payload: unknown): DiagnosticsResponse | null {
  const root = asRecord(payload);
  const scheduler = asRecord(root?.scheduler);
  const storage = asRecord(root?.storage);
  if (!root || !scheduler || !storage || !Array.isArray(root.checks)) return null;

  const checks: DiagnosticCheck[] = [];
  for (const entry of root.checks) {
    const check = asRecord(entry);
    if (!check || typeof check.id !== 'string' || typeof check.detail !== 'string') continue;
    const status: DiagnosticStatus = check.status === 'ok' || check.status === 'fail' ? check.status : 'warn';
    checks.push({ id: check.id, status, detail: check.detail });
  }

  return {
    scheduler: {
      running: scheduler.running === true,
      lastSyncAt: asNumber(scheduler.lastSyncAt),
      lastSyncError: typeof scheduler.lastSyncError === 'string' ? scheduler.lastSyncError : null,
      nextSyncInMs: asNumber(scheduler.nextSyncInMs),
      lastRecoveryAt: asNumber(scheduler.lastRecoveryAt),
    },
    storage: {
      dbPath: typeof storage.dbPath === 'string' ? storage.dbPath : '—',
      walSizeBytes: asNumber(storage.walSizeBytes),
      dbSizeBytes: asNumber(storage.dbSizeBytes),
      busyTimeoutMs: asNumber(storage.busyTimeoutMs),
      logRows: asNumber(storage.logRows),
      attemptRows: asNumber(storage.attemptRows),
      sessionRows: asNumber(storage.sessionRows),
      oldestLogTs: asNumber(storage.oldestLogTs),
    },
    checks,
  };
}

/** Local byte formatter for diagnostics storage figures. */
function formatBytesLocal(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

function checkTone(status: DiagnosticStatus): 'ok' | 'warn' | 'err' {
  return status === 'ok' ? 'ok' : status === 'warn' ? 'warn' : 'err';
}

/**
 * WEB-7: `PORT` is configurable and the dashboard is commonly reverse-proxied, so the
 * System card derives the port it is actually served on instead of printing 20125.
 */
function currentPortLabel(): string {
  return window.location.port || (window.location.protocol === 'https:' ? '443' : '80');
}

/** WEB-21: per-field reset to the client-side mirror of the server defaults. */
function ResetFieldButton({
  label,
  onReset,
  disabled,
}: {
  label: string;
  onReset: () => void;
  disabled?: boolean;
}): ReactNode {
  return (
    <IconButton
      label={`Reset ${label} to default`}
      size="sm"
      icon={<RotateCcw className="h-3.5 w-3.5" />}
      disabled={disabled}
      onClick={onReset}
    />
  );
}

/** Saves the export as a local file through the shared delayed-revocation download helper. */
function downloadSnapshotFile(text: string, filename: string): void {
  downloadBlob(new Blob([text], { type: 'application/json' }), filename);
}

function auditEpoch(value: string): number | undefined {
  if (!value) return undefined;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function SettingsPage(): ReactNode {
  useDocumentTitle('Settings · OpenCode Router');
  const toast = useToast();
  const navigate = useNavigate();
  const { bootstrap, refresh: refreshReadiness } = useReadiness();
  const { refresh: refreshAuth } = useAuth();
  const resource = useResource((signal) => api.settings.get(signal), []);
  const [auditParams, setAuditParams] = useSearchParams();
  const [auditAction, setAuditAction] = useState(() => auditParams.get('auditAction') ?? '');
  const [auditActor, setAuditActor] = useState(() => auditParams.get('auditActor') ?? '');
  const [auditFrom, setAuditFrom] = useState(() => auditParams.get('auditFrom') ?? '');
  const [auditUntil, setAuditUntil] = useState(() => auditParams.get('auditUntil') ?? '');
  const [auditOffset, setAuditOffset] = useState(() => {
    const parsed = Number(auditParams.get('auditOffset'));
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  });
  useEffect(() => {
    const params = new URLSearchParams(auditParams);
    const values: Array<[string, string]> = [
      ['auditAction', auditAction],
      ['auditActor', auditActor],
      ['auditFrom', auditFrom],
      ['auditUntil', auditUntil],
    ];
    for (const [key, value] of values) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    if (auditOffset > 0) params.set('auditOffset', String(auditOffset));
    else params.delete('auditOffset');
    if (params.toString() !== auditParams.toString()) setAuditParams(params, { replace: true });
    // Only local filter state drives the URL write; reading auditParams here would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auditAction, auditActor, auditFrom, auditUntil, auditOffset]);
  const [auditExporting, setAuditExporting] = useState<'json' | 'csv' | null>(null);
  const debouncedAuditAction = useDebounced(auditAction, 300);
  const debouncedAuditActor = useDebounced(auditActor, 300);
  const auditFilterQuery = useMemo<AuditQuery>(
    () => ({
      action: debouncedAuditAction.trim() || undefined,
      actor: debouncedAuditActor.trim() || undefined,
      since: auditEpoch(auditFrom),
      until: auditEpoch(auditUntil),
    }),
    [debouncedAuditAction, debouncedAuditActor, auditFrom, auditUntil],
  );
  const auditLimit = 50;
  const audit = useResource(
    (signal) => api.settings.audit({ ...auditFilterQuery, limit: auditLimit, offset: auditOffset }, signal),
    [JSON.stringify(auditFilterQuery), auditOffset],
  );
  // C-06/I-06: optional endpoint through the typed API layer. A 404 (older server) hides
  // the panel; every other failure is surfaced with a Retry action instead of swallowed.
  const diagnostics = useResource(async (signal) => {
    try {
      return parseDiagnostics(await api.diagnostics(signal));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) return null;
      throw cause;
    }
  }, []);
  const diagnosticsPayload = diagnostics.data;

  const [draft, setDraft] = useState<SettingsValues | null>(null);
  const [baseline, setBaseline] = useState<SettingsValues | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  const [saving, setSaving] = useState(false);
  const [passwordForm, setPasswordForm] = useState({ current: '', next: '', confirm: '' });
  // B-22: field-level vs form-level errors are kept apart so a wrong current password no
  // longer renders under "New password" (and only that field is marked invalid).
  const [passwordErrors, setPasswordErrors] = useState<{
    current?: string;
    next?: string;
    confirm?: string;
    form?: string;
  }>({});
  const [changingPassword, setChangingPassword] = useState(false);
  /** WEB-4: in-flight ref so a same-tick double submit cannot send two password changes. */
  const changingPasswordRef = useRef(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [secretInfo, setSecretInfo] = useState<{ sessionsRevoked: number | boolean; notes: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [revoking, setRevoking] = useState(false);
  /** A19: same-tick double dispatch guard for "revoke every other session". */
  const revokingRef = useRef(false);
  const [revokeTarget, setRevokeTarget] = useState<SessionInfo | null>(null);
  const [revokingSession, setRevokingSession] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  /** A19: same-tick double dispatch guard for the catalog sync (render state lags a tick). */
  const syncingRef = useRef(false);
  const [transferAction, setTransferAction] = useState<'export' | 'import' | null>(null);
  const [transferPassword, setTransferPassword] = useState('');
  const [transferError, setTransferError] = useState<string | null>(null);
  const [transferFormError, setTransferFormError] = useState<string | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferEncrypt, setTransferEncrypt] = useState(false);
  const [transferFile, setTransferFile] = useState<
    | { name: string; size: number; encrypted: false; snapshot: SettingsSnapshot }
    | { name: string; size: number; encrypted: true; envelope: Record<string, unknown> }
    | null
  >(null);
  const [transferParseError, setTransferParseError] = useState<string | null>(null);
  /** WEB-14: typed confirmation for the destructive restore. */
  const [transferConfirm, setTransferConfirm] = useState('');
  const [transferResult, setTransferResult] = useState<SettingsImportResult | null>(null);
  const transferFileRef = useRef<HTMLInputElement>(null);

  const settingsView = resource.data?.settings ?? null;
  // Never leave 401 redirects suspended behind if this page unmounts mid-flow.
  useEffect(() => () => setUnauthorizedRedirectsSuspended(false), []);

  // The server returns milliseconds; the fields edit seconds. Convert on the way in
  // and on the way out so a cleared field never becomes `0`.
  const serverSettings = useMemo(
    () => (settingsView ? toDisplaySettings(settingsValues(settingsView)) : null),
    [settingsView],
  );
  // A14: `settings` stays a *display* fallback for the untouched form (defaults shown while
  // the payload is missing). It must never become the baseline of an editable draft, so
  // `patch`/`dirtyKeys`/`save` below are gated on `serverSettings !== null`.
  const settings = serverSettings ?? DEFAULTS;
  const passwordSet = settingsView?.passwordSet === true;
  const passwordState: 'unknown' | 'set' | 'default' =
    settingsView === null ? 'unknown' : passwordSet ? 'set' : 'default';
  const fieldErrors = useMemo(() => validateSettings(draft ?? settings), [draft, settings]);
  const invalidKeys = useMemo(() => Object.keys(fieldErrors), [fieldErrors]);

  // Hydrate only while the draft is untouched: background refreshes (password
  // change, session revoke, secret rotation) must not discard unsaved edits.
  const draftDirty = draft !== null && baseline !== null && !sameValues(draft, baseline);
  useEffect(() => {
    if (!serverSettings) return;
    if (draft !== null && draftDirty) return;
    setDraft(serverSettings);
    setBaseline(serverSettings);
  }, [serverSettings, draft, draftDirty]);

  const dirtyKeys = useMemo(() => computeDirtyKeys(draft, serverSettings), [draft, serverSettings]);

  // WEB-6: only *changed* keys may block Save. An untouched stored value outside the
  // client mirror is surfaced as information (and can be reset per field, WEB-21) instead
  // of locking every other edit.
  const invalidDirtyKeys = useMemo(() => dirtyKeys.filter((key) => fieldErrors[key]), [dirtyKeys, fieldErrors]);
  const transferConfirmValid = transferConfirm.trim().toLowerCase() === 'restore';

  const rotationOptions = useMemo(() => {
    const current = draft?.rotation_strategy ?? settings.rotation_strategy ?? 'round-robin';
    if (ROTATION_STRATEGIES.some((option) => option.value === current)) return ROTATION_STRATEGIES;
    // Keep an unexpected server value selectable instead of silently dropping it.
    return [...ROTATION_STRATEGIES, { value: current, label: current }];
  }, [draft?.rotation_strategy, settings.rotation_strategy]);

  const patch = (key: string, value: string): void => {
    // A14: a draft may only exist once the server payload has been seeded into it. Seeding
    // from the client `DEFAULTS` here would make every untouched key "dirty" and PATCH the
    // client defaults over the live configuration on the next Save.
    setDraft((current) => (current === null || serverSettings === null ? current : { ...current, [key]: value }));
  };

  const save = async (): Promise<void> => {
    if (!draft || !serverSettings || dirtyKeys.length === 0) return;
    if (invalidDirtyKeys.length > 0) {
      toast.error(
        'Check the highlighted values',
        `${invalidDirtyKeys.length} changed setting(s) are outside the accepted range.`,
      );
      return;
    }
    const payload: SettingsValues = {};
    for (const key of dirtyKeys) payload[key] = toServerSettings({ [key]: draft[key] ?? '' })[key] ?? '';
    setSaving(true);
    try {
      const result = await api.settings.patch(payload);
      const nextDisplay = toDisplaySettings(settingsValues(result.settings));
      setDraft(nextDisplay);
      setBaseline(nextDisplay);
      resource.setData((current) => (current ? { ...current, settings: result.settings } : current));
      refreshReadiness();
      if (result.ignored.length > 0) {
        // The server validates and reports per key: never claim success for a value
        // it dropped, otherwise the UI shows a state the router does not have.
        toast.warning('Some settings were ignored', `Not applied: ${result.ignored.join(', ')}`);
      } else {
        toast.success('Settings saved', `${result.changed.length} value${result.changed.length === 1 ? '' : 's'} updated.`);
      }
    } catch (cause) {
      toast.error('Save failed', extractErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const changePassword = async (): Promise<void> => {
    // WEB-4: a second dispatch in the same tick would report "current password is
    // incorrect" right after a success because the first call already rotated it.
    if (changingPasswordRef.current) return;
    const { current, next, confirm } = passwordForm;
    const nextErrors: { next?: string; confirm?: string } = {};
    if (next.length < 4) nextErrors.next = 'New password must be at least 4 characters.';
    if (next !== confirm) nextErrors.confirm = 'The confirmation does not match.';
    if (Object.keys(nextErrors).length > 0) {
      setPasswordErrors(nextErrors);
      return;
    }
    changingPasswordRef.current = true;
    setChangingPassword(true);
    try {
      await api.settings.password(current, next);
      setPasswordForm({ current: '', next: '', confirm: '' });
      setPasswordErrors({});
      refreshAuth();
      resource.refresh();
      toast.success('Password updated', 'Other dashboard sessions were invalidated.');
    } catch (cause) {
      const message = extractErrorMessage(cause);
      setPasswordErrors(passwordChangeErrorField(cause) === 'current' ? { current: message } : { form: message });
    } finally {
      changingPasswordRef.current = false;
      setChangingPassword(false);
    }
  };

  const revokeSession = async (): Promise<void> => {
    if (!revokeTarget) return;
    setRevokingSession(revokeTarget.id);
    try {
      await api.settings.revokeSession(revokeTarget.id);
      setRevokeTarget(null);
      resource.refresh();
      toast.success('Session revoked', 'That browser has to sign in again.');
    } catch (cause) {
      toast.error('Could not revoke session', extractErrorMessage(cause));
    } finally {
      setRevokingSession(null);
    }
  };

  const reloadSettings = (): void => {
    if (dirtyKeys.length > 0) {
      setConfirmReload(true);
      return;
    }
    resource.refresh();
    audit.refresh();
  };

  const discardAndReload = (): void => {
    setConfirmReload(false);
    setDraft(null);
    setBaseline(null);
    resource.refresh();
    audit.refresh();
  };

  const revokeSessions = async (): Promise<void> => {
    if (revokingRef.current) return;
    revokingRef.current = true;
    setRevoking(true);
    try {
      const result = await api.settings.revokeSessions();
      setConfirmRevoke(false);
      resource.refresh();
      toast.success('Sessions revoked', `${formatNumber(result.revoked)} session(s) signed out.`);
    } catch (cause) {
      toast.error('Could not revoke sessions', extractErrorMessage(cause));
    } finally {
      revokingRef.current = false;
      setRevoking(false);
    }
  };

  const rotateSecret = async (): Promise<void> => {
    // Rotating invalidates every dashboard session, this one included. Suspend the
    // 401 redirect and the readiness polling before the call so the one-time secret
    // stays on screen until it is acknowledged.
    setUnauthorizedRedirectsSuspended(true);
    setRotating(true);
    try {
      const result = await api.settings.rotateSecret();
      setConfirmRotate(false);
      setNewSecret(result.secret);
      setSecretInfo({ sessionsRevoked: result.sessionsRevoked, notes: result.notes });
      // No auth refresh or settings reload here: both would answer 401 (every
      // session, including this one, is invalidated) and unmount the page before
      // the one-time secret is acknowledged.
      toast.warning('Secret rotated', 'Every dashboard session was signed out. Store the secret, then sign in again.');
    } catch (cause) {
      setUnauthorizedRedirectsSuspended(false);
      toast.error('Rotation failed', extractErrorMessage(cause));
    } finally {
      setRotating(false);
    }
  };

  const acknowledgeSecret = async (): Promise<void> => {
    // Re-enable normal 401 handling before re-checking auth: the next probe must sign
    // the dashboard out so the operator can log in with the rotated secret.
    setUnauthorizedRedirectsSuspended(false);
    setNewSecret(null);
    setSecretInfo(null);
    await refreshAuth();
    navigate('/login', { replace: true });
  };

  const syncNow = async (): Promise<void> => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    try {
      const result = await api.models.sync();
      refreshReadiness();
      resource.refresh();
      diagnostics.refresh();
      // B-21: a 200 with failed providers / an unrecognized catalog is not a success.
      const summary = summariseSyncResult(result);
      toast[summary.tone](summary.title, summary.message);
    } catch (cause) {
      toast.error('Sync failed', extractErrorMessage(cause));
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  };

  const testAlert = async (): Promise<void> => {
    try {
      await api.settings.testAlert();
      toast.success('Test alert sent', 'Check the webhook receiver.');
    } catch (cause) {
      toast.error('Test alert failed', extractErrorMessage(cause));
    }
  };

  const exportAudit = async (format: 'json' | 'csv'): Promise<void> => {
    setAuditExporting(format);
    try {
      const result = await api.settings.auditExport(format, auditFilterQuery);
      if (result.truncated) {
        toast.warning(
          'Audit export truncated',
          'Only the first 5000 matching entries were written — narrow the filters.',
        );
      } else {
        toast.success('Audit export ready', result.filename);
      }
    } catch (cause) {
      toast.error('Audit export failed', extractErrorMessage(cause));
    } finally {
      setAuditExporting(null);
    }
  };

  /* ------------------------------------------------- backup & restore (settings transfer) */

  const openTransfer = (action: 'export' | 'import'): void => {
    setTransferAction(action);
    setTransferPassword('');
    setTransferError(null);
    setTransferFormError(null);
    setTransferFile(null);
    setTransferParseError(null);
    setTransferConfirm('');
    setTransferEncrypt(false);
    if (action === 'export') setTransferResult(null);
  };

  const closeTransfer = (): void => {
    setTransferAction(null);
    setTransferPassword('');
    setTransferError(null);
    setTransferFormError(null);
    setTransferFile(null);
    setTransferParseError(null);
    setTransferConfirm('');
    if (transferFileRef.current) transferFileRef.current.value = '';
  };

  /** Reads the picked file. The body is parsed and dropped: only the envelope is kept. */
  const pickTransferFile = async (file: File | null): Promise<void> => {
    setTransferParseError(null);
    setTransferFile(null);
    if (!file) return;
    if (file.size > MAX_SNAPSHOT_BYTES) {
      setTransferParseError('The file is larger than the 16 MiB backup limit.');
      return;
    }
    let content: string;
    try {
      // Read as a data URL so a truncated read fails here rather than as a server-side 400.
      content = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(reader.error ?? new Error('unreadable'));
        reader.readAsDataURL(file);
      });
    } catch {
      setTransferParseError('The selected file could not be read.');
      return;
    }
    const parsed: BackupParseResult = decodeBackupContent(content);
    if (!parsed.ok) {
      setTransferParseError(parsed.error);
      return;
    }
    setTransferFile(
      parsed.encrypted
        ? { name: file.name, size: file.size, encrypted: true, envelope: parsed.envelope }
        : { name: file.name, size: file.size, encrypted: false, snapshot: parsed.snapshot },
    );
  };

  const exportSnapshot = async (): Promise<void> => {
    setTransferBusy(true);
    setTransferError(null);
    setTransferFormError(null);
    try {
      const result = await api.settings.exportSnapshot(transferPassword, transferEncrypt);
      // The server names the file; the body's `exportedAt` is only the fallback and is
      // never parsed again, so the snapshot itself stays out of the UI.
      const filename = snapshotDownloadFilename(result.filename, result.snapshot, Date.now());
      downloadSnapshotFile(JSON.stringify(result.snapshot, null, 2), filename);
      closeTransfer();
      toast.success('Backup downloaded', `${filename} — store it somewhere safe.`);
    } catch (cause) {
      const message = extractErrorMessage(cause);
      if (transferErrorField(cause) === 'password') setTransferError(message);
      else setTransferFormError(message);
    } finally {
      setTransferBusy(false);
    }
  };

  const importSnapshot = async (): Promise<void> => {
    // WEB-14: overwriting the live router needs the typed confirmation, not just a click.
    if (!transferFile || !transferConfirmValid) return;
    setTransferBusy(true);
    setTransferError(null);
    setTransferFormError(null);
    try {
      const result = await api.settings.importSnapshot(
        transferPassword,
        transferFile.encrypted ? transferFile.envelope : transferFile.snapshot,
      );
      setTransferResult(result);
      // The restored configuration is authoritative; discard any unsaved pre-import draft
      // so it cannot be saved over the snapshot on the next render.
      setDraft(null);
      setBaseline(null);
      closeTransfer();
      refreshReadiness();
      resource.refresh();
      audit.refresh();
      toast.success(
        'Backup restored',
        `${formatNumber(result.imported.providers)} provider(s) · ${formatNumber(result.imported.models)} model(s) · ` +
          `${formatNumber(result.imported.apiKeys)} key(s) · ${formatNumber(result.imported.settings)} setting(s) restored`,
      );
    } catch (cause) {
      const message = extractErrorMessage(cause);
      if (transferErrorField(cause) === 'password') setTransferError(message);
      else setTransferFormError(message);
      return;
    } finally {
      setTransferBusy(false);
    }
    // The snapshot was applied: the picked file is stale and a retry would re-apply it.
    setTransferFile(null);
    if (transferFileRef.current) transferFileRef.current.value = '';
  };

  const steps = setupSteps(bootstrap);
  const counts = resource.data?.counts ?? {};
  // I-06: "Refresh system info" also reloads diagnostics so both panels agree.
  const refreshSystem = (): void => {
    resource.refresh();
    diagnostics.refresh();
  };
  // An empty check list must not summarise as healthy.
  const diagnosticsWorst: DiagnosticStatus | null =
    diagnosticsPayload && diagnosticsPayload.checks.length > 0
      ? diagnosticsPayload.checks.some((check) => check.status === 'fail')
        ? 'fail'
        : diagnosticsPayload.checks.some((check) => check.status === 'warn')
          ? 'warn'
          : 'ok'
      : null;

  return (
    <div>
      <PageHeader
        eyebrow="Administration"
        title="Settings"
        description="Routing policy, retention, security and diagnostics. Changes apply to new requests immediately."
        actions={
          <>
            <IconButton
              label="Reload settings"
              icon={<RefreshCw className={`h-4 w-4 ${resource.refreshing ? 'spin' : ''}`} />}
              onClick={reloadSettings}
            />
            {invalidKeys.length > invalidDirtyKeys.length ? (
              // WEB-6: untouched stored values outside the client bounds are informational;
              // they no longer block saving the fields the operator actually changed.
              <Pill tone="warn">
                {invalidKeys.length - invalidDirtyKeys.length} stored value
                {invalidKeys.length - invalidDirtyKeys.length === 1 ? '' : 's'} out of range
              </Pill>
            ) : null}
            <Button
              variant="primary"
              icon={<Save className="h-4 w-4" aria-hidden />}
              loading={saving}
              disabled={draft === null || dirtyKeys.length === 0 || invalidDirtyKeys.length > 0}
              title={
                draft === null
                  ? 'Waiting for the current settings to load.'
                  : invalidDirtyKeys.length > 0
                    ? 'Fix the highlighted values before saving.'
                    : undefined
              }
              onClick={() => void save()}
            >
              {draft === null
                ? 'Loading settings'
                : invalidDirtyKeys.length > 0
                  ? `${invalidDirtyKeys.length} invalid`
                  : dirtyKeys.length === 0
                    ? 'Saved'
                    : `Save ${dirtyKeys.length} change${dirtyKeys.length === 1 ? '' : 's'}`}
            </Button>
          </>
        }
      />

      {resource.error ? <ErrorNote className="mb-4" message={resource.error.message} onRetry={resource.refresh} /> : null}

      <SectionCard
        className="mb-4"
        title="Gateway readiness"
        description="The gateway needs a provider, an enabled model and an API key before /v1 traffic is accepted."
        icon={<ShieldCheck className="h-4 w-4" aria-hidden />}
        action={
          <Pill tone={bootstrap?.gatewayReady ? 'ok' : 'warn'}>
            {bootstrap?.gatewayReady ? 'Gateway ready' : 'Setup needed'}
          </Pill>
        }
      >
        <ReadinessChecklist steps={steps} />
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" icon={<Zap className="h-3.5 w-3.5" aria-hidden />} loading={syncing} onClick={() => void syncNow()}>
            Sync models now
          </Button>
          <span className="hint">
            Last sync <RelativeTime ts={bootstrap?.syncedAt} fallback="never" intervalMs={60_000} />
            {bootstrap?.syncProviderId ? ` · ${bootstrap.syncProviderId}` : ''}
          </span>
          <Link to="/dashboard/providers" className="btn btn-ghost btn-sm">
            Providers <ArrowUpRight className="h-3 w-3" aria-hidden />
          </Link>
          <Link to="/dashboard/keys" className="btn btn-ghost btn-sm">
            API keys <ArrowUpRight className="h-3 w-3" aria-hidden />
          </Link>
        </div>
      </SectionCard>

      <div className="mb-4 grid gap-3 xl:grid-cols-2">
        <SectionCard title="Routing" description="Rotation, retries, timeouts and the upstream request identity" icon={<SlidersHorizontal className="h-4 w-4" aria-hidden />}>
          {draft ? (
            <div className="space-y-4">
              <Field label="Rotation strategy" htmlFor="set-rotation" hint="How providers are ordered for each request.">
                <Select id="set-rotation" value={draft.rotation_strategy ?? 'round-robin'} onChange={(event) => patch('rotation_strategy', event.target.value)}>
                  {rotationOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </Field>

              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field
                  label="Max attempts"
                  htmlFor="set-retries"
                  error={fieldErrors.max_retries}
                  hint={NUMERIC_SPECS.max_retries?.hint}
                  action={
                    <ResetFieldButton
                      label="Max attempts"
                      disabled={draft.max_retries === DEFAULTS.max_retries}
                      onReset={() => patch('max_retries', DEFAULTS.max_retries ?? '')}
                    />
                  }
                >
                  <TextInput
                    id="set-retries"
                    className="num"
                    inputMode="numeric"
                    value={draft.max_retries ?? ''}
                    invalid={Boolean(fieldErrors.max_retries)}
                    onChange={(event) => patch('max_retries', event.target.value)}
                  />
                </Field>
                <Field
                  label="Cooldown after failure"
                  htmlFor="set-cooldown"
                  error={fieldErrors.provider_cooldown_ms}
                  hint={NUMERIC_SPECS.provider_cooldown_ms?.hint}
                  action={
                    <ResetFieldButton
                      label="Cooldown after failure"
                      disabled={draft.provider_cooldown_ms === DEFAULTS.provider_cooldown_ms}
                      onReset={() => patch('provider_cooldown_ms', DEFAULTS.provider_cooldown_ms ?? '')}
                    />
                  }
                >
                  <TextInput
                    id="set-cooldown"
                    className="num"
                    inputMode="numeric"
                    value={draft.provider_cooldown_ms ?? ''}
                    invalid={Boolean(fieldErrors.provider_cooldown_ms)}
                    onChange={(event) => patch('provider_cooldown_ms', event.target.value)}
                  />
                </Field>
                <Field
                  label="Upstream timeout"
                  htmlFor="set-timeout"
                  error={fieldErrors.request_timeout_ms}
                  hint={NUMERIC_SPECS.request_timeout_ms?.hint}
                  action={
                    <ResetFieldButton
                      label="Upstream timeout"
                      disabled={draft.request_timeout_ms === DEFAULTS.request_timeout_ms}
                      onReset={() => patch('request_timeout_ms', DEFAULTS.request_timeout_ms ?? '')}
                    />
                  }
                >
                  <TextInput
                    id="set-timeout"
                    className="num"
                    inputMode="numeric"
                    value={draft.request_timeout_ms ?? ''}
                    invalid={Boolean(fieldErrors.request_timeout_ms)}
                    onChange={(event) => patch('request_timeout_ms', event.target.value)}
                  />
                </Field>
                <div className="flex items-end pb-1">
                  <Switch
                    checked={isTrue(draft.model_allow_unknown)}
                    onChange={(next) => patch('model_allow_unknown', next ? 'true' : 'false')}
                    label="Allow unknown models"
                    description="Pass through models missing from the catalog."
                  />
                </div>
              </div>

              <Field
                label="Stream idle timeout"
                htmlFor="set-stream-idle"
                error={fieldErrors.stream_idle_timeout_ms}
                hint={NUMERIC_SPECS.stream_idle_timeout_ms?.hint}
                action={
                  <ResetFieldButton
                    label="Stream idle timeout"
                    disabled={draft.stream_idle_timeout_ms === DEFAULTS.stream_idle_timeout_ms}
                    onReset={() => patch('stream_idle_timeout_ms', DEFAULTS.stream_idle_timeout_ms ?? '')}
                  />
                }
              >
                <TextInput
                  id="set-stream-idle"
                  className="num"
                  inputMode="numeric"
                  value={draft.stream_idle_timeout_ms ?? ''}
                  invalid={Boolean(fieldErrors.stream_idle_timeout_ms)}
                  onChange={(event) => patch('stream_idle_timeout_ms', event.target.value)}
                />
              </Field>

              {/* W14: the cap exists server-side (`upstream_response_max_bytes`); without a
                  field here the only way to set it was to call the admin API directly. */}
              <Field
                label="Max upstream response size"
                htmlFor="set-upstream-max-bytes"
                error={fieldErrors.upstream_response_max_bytes}
                hint={NUMERIC_SPECS.upstream_response_max_bytes?.hint}
                action={
                  <ResetFieldButton
                    label="Max upstream response size"
                    disabled={draft.upstream_response_max_bytes === DEFAULTS.upstream_response_max_bytes}
                    onReset={() => patch('upstream_response_max_bytes', DEFAULTS.upstream_response_max_bytes ?? '')}
                  />
                }
              >
                <TextInput
                  id="set-upstream-max-bytes"
                  className="num"
                  inputMode="numeric"
                  value={draft.upstream_response_max_bytes ?? ''}
                  invalid={Boolean(fieldErrors.upstream_response_max_bytes)}
                  onChange={(event) => patch('upstream_response_max_bytes', event.target.value)}
                />
              </Field>

              <Field
                label="Upstream User-Agent"
                htmlFor="set-user-agent"
                error={fieldErrors.upstream_user_agent}
                hint="User-Agent the gateway sends upstream. At most 200 characters, no line breaks."
                action={
                  <ResetFieldButton
                    label="Upstream User-Agent"
                    disabled={draft.upstream_user_agent === DEFAULTS.upstream_user_agent}
                    onReset={() => patch('upstream_user_agent', DEFAULTS.upstream_user_agent ?? '')}
                  />
                }
              >
                <TextInput
                  id="set-user-agent"
                  mono
                  maxLength={200}
                  value={draft.upstream_user_agent ?? ''}
                  invalid={Boolean(fieldErrors.upstream_user_agent)}
                  placeholder="opencode-router/1.0"
                  onChange={(event) => patch('upstream_user_agent', event.target.value)}
                />
              </Field>

              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field
                  label="Alert webhook URL"
                  htmlFor="set-alert-url"
                  hint="Optional outbound incident webhook. Empty disables alerts."
                >
                  <TextInput
                    id="set-alert-url"
                    mono
                    value={draft.alert_webhook_url ?? ''}
                    placeholder="https://alerts.example.com/hook"
                    onChange={(event) => patch('alert_webhook_url', event.target.value)}
                  />
                </Field>
                <Field
                  label="Alert webhook secret"
                  htmlFor="set-alert-secret"
                  hint="Leave blank to keep the stored secret; enter a new one to replace it."
                >
                  <TextInput
                    id="set-alert-secret"
                    mono
                    type="password"
                    value={draft.alert_webhook_secret ?? ''}
                    autoComplete="new-password"
                    onChange={(event) => patch('alert_webhook_secret', event.target.value)}
                  />
                </Field>
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <Field label="Minimum alert severity" htmlFor="set-alert-severity">
                  <Select
                    id="set-alert-severity"
                    value={draft.alert_min_severity ?? 'warn'}
                    onChange={(event) => patch('alert_min_severity', event.target.value)}
                  >
                    <option value="info">Info</option>
                    <option value="warn">Warn</option>
                    <option value="error">Error</option>
                  </Select>
                </Field>
                <Button variant="secondary" onClick={() => void testAlert()}>
                  Send test alert
                </Button>
              </div>
            </div>
          ) : (
            <SkeletonTable rows={4} cols={2} />
          )}
        </SectionCard>

        <SectionCard title="Model catalog" description="Automatic sync from the first enabled provider" icon={<Database className="h-4 w-4" aria-hidden />}>
          {draft ? (
            <div className="space-y-4">
              <Switch
                checked={isTrue(draft.auto_sync_models)}
                onChange={(next) => patch('auto_sync_models', next ? 'true' : 'false')}
                label="Auto sync models"
                description="Refresh the catalog on the scheduler interval."
              />
              <Field
                label="Sync interval"
                htmlFor="set-sync-interval"
                error={fieldErrors.model_sync_interval_ms}
                hint={NUMERIC_SPECS.model_sync_interval_ms?.hint}
                action={
                  <ResetFieldButton
                    label="Sync interval"
                    disabled={draft.model_sync_interval_ms === DEFAULTS.model_sync_interval_ms}
                    onReset={() => patch('model_sync_interval_ms', DEFAULTS.model_sync_interval_ms ?? '')}
                  />
                }
              >
                <TextInput
                  id="set-sync-interval"
                  className="num"
                  inputMode="numeric"
                  value={draft.model_sync_interval_ms ?? ''}
                  invalid={Boolean(fieldErrors.model_sync_interval_ms)}
                  onChange={(event) => patch('model_sync_interval_ms', event.target.value)}
                />
              </Field>
              <div className="panel-flat px-3.5 py-2.5">
                <InfoRow label="Models in catalog" value={formatNumber(counts.models ?? bootstrap?.modelCount ?? 0)} />
                <InfoRow label="Enabled models" value={formatNumber(counts.modelsEnabled ?? 0)} />
                <InfoRow label="Last sync" value={<RelativeTime ts={bootstrap?.syncedAt} fallback="never" intervalMs={60_000} />} />
              </div>
            </div>
          ) : (
            <SkeletonTable rows={3} cols={2} />
          )}
        </SectionCard>

        <SectionCard title="Logging" description="Retention and table sizes" icon={<ScrollText className="h-4 w-4" aria-hidden />}>
          {draft ? (
            <div className="space-y-4">
              <Field
                label="Retention"
                htmlFor="set-retention"
                error={fieldErrors.log_retention_days}
                hint={NUMERIC_SPECS.log_retention_days?.hint}
                action={
                  <ResetFieldButton
                    label="Retention"
                    disabled={draft.log_retention_days === DEFAULTS.log_retention_days}
                    onReset={() => patch('log_retention_days', DEFAULTS.log_retention_days ?? '')}
                  />
                }
              >
                <TextInput
                  id="set-retention"
                  className="num"
                  inputMode="numeric"
                  value={draft.log_retention_days ?? ''}
                  invalid={Boolean(fieldErrors.log_retention_days)}
                  onChange={(event) => patch('log_retention_days', event.target.value)}
                />
              </Field>
              <Field
                label="Audit retention"
                htmlFor="set-audit-retention"
                error={fieldErrors.audit_retention_days}
                hint={NUMERIC_SPECS.audit_retention_days?.hint}
                action={
                  <ResetFieldButton
                    label="Audit retention"
                    disabled={draft.audit_retention_days === DEFAULTS.audit_retention_days}
                    onReset={() => patch('audit_retention_days', DEFAULTS.audit_retention_days ?? '')}
                  />
                }
              >
                <TextInput
                  id="set-audit-retention"
                  className="num"
                  inputMode="numeric"
                  value={draft.audit_retention_days ?? ''}
                  invalid={Boolean(fieldErrors.audit_retention_days)}
                  onChange={(event) => patch('audit_retention_days', event.target.value)}
                />
              </Field>
              <div className="panel-flat px-3.5 py-2.5">
                <InfoRow label="Log rows" value={formatNumber(counts.logs ?? 0)} />
                <InfoRow label="Audit entries" value={formatNumber(counts.audit ?? 0)} />
              </div>
              <Link to="/dashboard/logs" className="btn btn-secondary btn-sm">
                Open logs <ArrowUpRight className="h-3 w-3" aria-hidden />
              </Link>
            </div>
          ) : (
            <SkeletonTable rows={3} cols={2} />
          )}
        </SectionCard>

        <SectionCard title="Security" description="Dashboard password and signing secret" icon={<KeyRound className="h-4 w-4" aria-hidden />}>
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12.5px] font-medium t-fg">Dashboard password</span>
              {/* A18: never advertise the built-in default before the security payload is
                  known — a router whose password was changed must not be told otherwise. */}
              <Pill tone={passwordState === 'set' ? 'ok' : passwordState === 'default' ? 'warn' : 'neutral'}>
                {passwordState === 'set' ? (
                  <Check className="h-3 w-3" aria-hidden />
                ) : passwordState === 'default' ? (
                  <TriangleAlert className="h-3 w-3" aria-hidden />
                ) : null}
                {passwordState === 'set'
                  ? 'Password set'
                  : passwordState === 'default'
                    ? 'Default password'
                    : resource.error
                      ? 'Password state unavailable'
                      : 'Checking password state'}
              </Pill>
            </div>
            {passwordState === 'default' ? (
              <p className="hint">No dashboard password is stored yet — the built-in default is active until you change it.</p>
            ) : null}
            <div className="space-y-3">
              <Field label="Current password" htmlFor="pw-current" required error={passwordErrors.current}>
                <TextInput
                  id="pw-current"
                  type="password"
                  autoComplete="current-password"
                  value={passwordForm.current}
                  invalid={Boolean(passwordErrors.current)}
                  onChange={(event) => {
                    setPasswordForm({ ...passwordForm, current: event.target.value });
                    setPasswordErrors((current) => ({ ...current, current: undefined, form: undefined }));
                  }}
                />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="New password" htmlFor="pw-next" required error={passwordErrors.next}>
                  <TextInput
                    id="pw-next"
                    type="password"
                    autoComplete="new-password"
                    value={passwordForm.next}
                    invalid={Boolean(passwordErrors.next)}
                    onChange={(event) => {
                      setPasswordForm({ ...passwordForm, next: event.target.value });
                      setPasswordErrors((current) => ({ ...current, next: undefined, form: undefined }));
                    }}
                  />
                </Field>
                <Field label="Confirm new password" htmlFor="pw-confirm" required error={passwordErrors.confirm}>
                  <TextInput
                    id="pw-confirm"
                    type="password"
                    autoComplete="new-password"
                    value={passwordForm.confirm}
                    invalid={Boolean(passwordErrors.confirm)}
                    onChange={(event) => {
                      setPasswordForm({ ...passwordForm, confirm: event.target.value });
                      setPasswordErrors((current) => ({ ...current, confirm: undefined, form: undefined }));
                    }}
                  />
                </Field>
              </div>
              {passwordErrors.form ? (
                <p className="field-error" role="alert">
                  {passwordErrors.form}
                </p>
              ) : null}
              <Button
                variant="secondary"
                icon={<ShieldCheck className="h-3.5 w-3.5" aria-hidden />}
                loading={changingPassword}
                onClick={() => void changePassword()}
              >
                Update password
              </Button>
            </div>

            <div className="hair-t pt-4">
              <p className="text-[12.5px] font-medium t-fg">Rotate signing secret</p>
              <p className="hint mt-1">
                Signs dashboard session cookies. Gateway API keys are hashed independently and keep working. Rotating signs
                every dashboard session out.
              </p>
              <Button
                className="mt-2.5"
                variant="danger"
                icon={<TriangleAlert className="h-3.5 w-3.5" aria-hidden />}
                onClick={() => setConfirmRotate(true)}
              >
                Rotate secret
              </Button>
            </div>
          </div>
        </SectionCard>
      </div>

      <div className="mb-4 grid gap-3 xl:grid-cols-2">
        <SectionCard
          title="Dashboard sessions"
          description="Active cookies for /admin/api"
          icon={<Users className="h-4 w-4" aria-hidden />}
          action={
            <Button
              size="sm"
              variant="secondary"
              icon={<Trash2 className="h-3.5 w-3.5" aria-hidden />}
              onClick={() => setConfirmRevoke(true)}
            >
              Revoke others
            </Button>
          }
          bodyClassName="p-0"
        >
          {resource.loading && !resource.data ? (
            <SkeletonTable rows={3} cols={4} />
          ) : (resource.data?.sessions ?? []).length === 0 ? (
            <EmptyState icon={<Users className="h-5 w-5" aria-hidden />} title="No sessions stored" description="Sessions appear here after signing in." />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>Created</th>
                    <th>Last seen</th>
                    <th>Expires</th>
                    <th>Client</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {(resource.data?.sessions ?? []).map((session) => (
                    <tr key={session.id}>
                      <td>
                        <div className="flex items-center gap-2">
                          <CopyableId value={session.id} truncateAt={16} />
                          {session.current ? <Pill tone="ok">current</Pill> : null}
                        </div>
                      </td>
                      <td className="t-muted">
                        <RelativeTime ts={session.createdAt} intervalMs={60_000} />
                      </td>
                      <td className="t-muted">
                        <RelativeTime ts={session.lastSeenAt} intervalMs={60_000} />
                      </td>
                      <td className="t-muted">{formatDateTime(session.expiresAt)}</td>
                      <td className="mono t-subtle">
                        <span className="truncate" title={session.userAgent ?? undefined}>
                          {session.clientIp ?? '—'}
                        </span>
                      </td>
                      <td className="text-right">
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={<Trash2 className="h-3.5 w-3.5" aria-hidden />}
                          disabled={session.current}
                          title={session.current ? 'The current session cannot be revoked here.' : 'Revoke this session'}
                          onClick={() => setRevokeTarget(session)}
                        >
                          Revoke
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>

        <SectionCard
          title="System"
          description="Runtime diagnostics"
          icon={<Clock className="h-4 w-4" aria-hidden />}
          action={
            <IconButton
              label="Refresh system info"
              size="sm"
              icon={<RefreshCw className="h-3.5 w-3.5" />}
              onClick={refreshSystem}
            />
          }
        >
          <div className="panel-flat px-3.5 py-1">
            <InfoRow label="Version" value={<span className="num">v{resource.data?.version ?? bootstrap?.version ?? '1.0.0'}</span>} />
            <InfoRow label="Uptime" value={formatUptime(resource.data?.uptimeMs ?? bootstrap?.uptimeMs ?? 0)} />
            <InfoRow label="Started" value={formatDateTime(bootstrap?.startedAt ?? 0)} />
            <InfoRow label="Active requests" value={<span className="num">{formatNumber(bootstrap?.activeRequests ?? 0)}</span>} />
            <InfoRow label="Database" value={<span className="mono break-all text-[11.5px]">{resource.data?.dbPath ?? '—'}</span>} />
            <InfoRow label="Data directory" value={<span className="mono break-all text-[11.5px]">{resource.data?.dataDir ?? '—'}</span>} />
            <InfoRow label="Providers" value={formatNumber(counts.providers ?? bootstrap?.providerCount ?? 0)} />
            <InfoRow label="Models" value={formatNumber(counts.models ?? 0)} />
            <InfoRow label="Keys" value={formatNumber(counts.keys ?? bootstrap?.keyCount ?? 0)} />
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            <Pill tone="neutral">
              <Zap className="h-3 w-3" aria-hidden /> port {currentPortLabel()}
            </Pill>
            <Pill tone="neutral">
              <ShieldCheck className="h-3 w-3" aria-hidden /> cookie auth
            </Pill>
            <Pill tone={bootstrap?.gatewayReady ? 'ok' : 'warn'}>
              {bootstrap?.gatewayReady ? <Check className="h-3 w-3" aria-hidden /> : <TriangleAlert className="h-3 w-3" aria-hidden />}
              {bootstrap?.gatewayReady ? 'gateway ready' : 'setup needed'}
            </Pill>
          </div>
        </SectionCard>
      </div>

      {/* C-06: renders only when the server exposes GET /admin/api/diagnostics. */}
      {diagnosticsPayload ? (
        <SectionCard
          className="mb-4"
          title="Diagnostics"
          description="Server self-checks, scheduler state and storage facts"
          icon={<Activity className="h-4 w-4" aria-hidden />}
          action={
            <div className="flex items-center gap-2">
              {diagnosticsWorst ? (
                <Pill tone={checkTone(diagnosticsWorst)}>{diagnosticsWorst}</Pill>
              ) : null}
              <IconButton
                label="Refresh diagnostics"
                size="sm"
                icon={<RefreshCw className={`h-3.5 w-3.5 ${diagnostics.refreshing ? 'spin' : ''}`} />}
                onClick={diagnostics.refresh}
              />
            </div>
          }
        >
          <div className="space-y-4">
            {diagnosticsPayload.checks.length === 0 ? (
              <p className="hint">The server reported no self-checks.</p>
            ) : (
              <ul className="space-y-1.5">
                {diagnosticsPayload.checks.map((check) => (
                  <li
                    key={check.id}
                    className="flex items-start gap-2.5 rounded-lg px-2.5 py-2"
                    style={{ background: 'var(--panel-2)' }}
                  >
                    <Pill tone={checkTone(check.status)} className="flex-none">
                      {check.status === 'ok' ? (
                        <Check className="h-3 w-3" aria-hidden />
                      ) : (
                        <TriangleAlert className="h-3 w-3" aria-hidden />
                      )}
                      {check.status}
                    </Pill>
                    <div className="min-w-0">
                      <p className="text-[12.5px] font-medium t-fg">{titleCase(check.id)}</p>
                      <p className="hint mt-0.5">{check.detail}</p>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <div className="panel-flat px-3.5 py-1">
              <InfoRow label="Scheduler" value={diagnosticsPayload.scheduler.running ? 'running' : 'stopped'} />
              <InfoRow
                label="Last sync"
                value={<RelativeTime ts={diagnosticsPayload.scheduler.lastSyncAt} fallback="never" intervalMs={60_000} />}
              />
              <InfoRow
                label="Next sync in"
                value={
                  diagnosticsPayload.scheduler.nextSyncInMs === null
                    ? '—'
                    : formatDuration(diagnosticsPayload.scheduler.nextSyncInMs)
                }
              />
              <InfoRow
                label="Last recovery"
                value={<RelativeTime ts={diagnosticsPayload.scheduler.lastRecoveryAt} fallback="never" intervalMs={60_000} />}
              />
              {diagnosticsPayload.scheduler.lastSyncError ? (
                <InfoRow
                  label="Last sync error"
                  value={<span style={{ color: 'var(--err)' }}>{diagnosticsPayload.scheduler.lastSyncError}</span>}
                />
              ) : null}
              <InfoRow label="Log rows" value={<span className="num">{formatNumber(diagnosticsPayload.storage.logRows ?? 0)}</span>} />
              <InfoRow label="Attempt rows" value={<span className="num">{formatNumber(diagnosticsPayload.storage.attemptRows ?? 0)}</span>} />
              <InfoRow label="Sessions" value={<span className="num">{formatNumber(diagnosticsPayload.storage.sessionRows ?? 0)}</span>} />
              <InfoRow
                label="Oldest log"
                value={<RelativeTime ts={diagnosticsPayload.storage.oldestLogTs} fallback="no logs" intervalMs={60_000} />}
              />
              <InfoRow label="Database size" value={<span className="num">{formatBytesLocal(diagnosticsPayload.storage.dbSizeBytes)}</span>} />
              <InfoRow label="WAL size" value={<span className="num">{formatBytesLocal(diagnosticsPayload.storage.walSizeBytes)}</span>} />
              <InfoRow
                label="Busy timeout"
                value={
                  <span className="num">
                    {diagnosticsPayload.storage.busyTimeoutMs === null
                      ? '—'
                      : formatDuration(diagnosticsPayload.storage.busyTimeoutMs)}
                  </span>
                }
              />
              <InfoRow
                label="Database"
                value={<span className="mono break-all text-[11.5px]">{diagnosticsPayload.storage.dbPath}</span>}
              />
            </div>
          </div>
        </SectionCard>
      ) : diagnostics.error ? (
        <SectionCard
          className="mb-4"
          title="Diagnostics"
          description="Server self-checks, scheduler state and storage facts"
          icon={<Activity className="h-4 w-4" aria-hidden />}
          action={
            <IconButton
              label="Refresh diagnostics"
              size="sm"
              icon={<RefreshCw className={`h-3.5 w-3.5 ${diagnostics.refreshing ? 'spin' : ''}`} />}
              onClick={diagnostics.refresh}
            />
          }
        >
          <ErrorNote message={diagnostics.error.message} onRetry={diagnostics.refresh} />
        </SectionCard>
      ) : null}

      {/* Backup & restore: both directions are password-gated by the admin API, so the
          snapshot only ever crosses the wire as the response/request body of one call. */}
      <SectionCard
        className="mb-4"
        title="Backup & restore"
        description="Move every setting between routers through one password-protected JSON file"
        icon={<HardDriveDownload className="h-4 w-4" aria-hidden />}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              icon={<Download className="h-3.5 w-3.5" aria-hidden />}
              disabled={transferBusy}
              onClick={() => openTransfer('export')}
            >
              Export
            </Button>
            <Button
              size="sm"
              variant="secondary"
              icon={<Upload className="h-3.5 w-3.5" aria-hidden />}
              disabled={transferBusy}
              onClick={() => openTransfer('import')}
            >
              Import
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          <div
            className="flex items-start gap-2.5 rounded-xl border px-3.5 py-3"
            style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-bg)' }}
          >
            <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" style={{ color: 'var(--warn)' }} aria-hidden />
            <p className="text-[12.5px] t-muted">
              The backup file contains secrets: provider API keys, gateway key hashes and the dashboard password hash.
              Request logs are not included. Treat the file like a password and delete it once it is restored.
            </p>
          </div>

          {transferResult ? (
            <div className="panel-flat px-3.5 py-1">
              <InfoRow label="Providers restored" value={formatNumber(transferResult.imported.providers)} />
              <InfoRow label="Models restored" value={formatNumber(transferResult.imported.models)} />
              <InfoRow label="Gateway keys restored" value={formatNumber(transferResult.imported.apiKeys)} />
              <InfoRow label="Settings restored" value={formatNumber(transferResult.imported.settings)} />
              <InfoRow label="Other sessions signed out" value={formatNumber(transferResult.sessionsRevoked)} />
            </div>
          ) : (
            <p className="hint">
              Export the current providers, models, gateway keys and settings — the dashboard password included — into
              one JSON download. Import replaces them on this router and signs out every other dashboard session; the
              browser you are using stays signed in.
            </p>
          )}
        </div>
      </SectionCard>

      <SectionCard
        title="Audit log"
        description={`Every mutating dashboard action${audit.data ? ` · ${formatNumber(audit.data.total)} matching` : ''}`}
        icon={<ScrollText className="h-4 w-4" aria-hidden />}
        bodyClassName="p-0"
        action={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="ghost"
              icon={<Download className="h-3.5 w-3.5" aria-hidden />}
              loading={auditExporting === 'json'}
              disabled={auditExporting !== null}
              onClick={() => void exportAudit('json')}
            >
              JSON
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Download className="h-3.5 w-3.5" aria-hidden />}
              loading={auditExporting === 'csv'}
              disabled={auditExporting !== null}
              onClick={() => void exportAudit('csv')}
            >
              CSV
            </Button>
            <IconButton label="Refresh audit log" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={audit.refresh} />
          </div>
        }
      >
        <div className="grid gap-3 border-b p-4 md:grid-cols-2 xl:grid-cols-4" style={{ borderColor: 'var(--border)' }}>
          <Field label="Action prefix" htmlFor="audit-action">
            <TextInput
              id="audit-action"
              mono
              placeholder="provider."
              value={auditAction}
              onChange={(event) => {
                setAuditAction(event.target.value);
                setAuditOffset(0);
              }}
            />
          </Field>
          <Field label="Actor" htmlFor="audit-actor">
            <TextInput
              id="audit-actor"
              mono
              placeholder="session:…"
              value={auditActor}
              onChange={(event) => {
                setAuditActor(event.target.value);
                setAuditOffset(0);
              }}
            />
          </Field>
          <Field label="From" htmlFor="audit-from">
            <TextInput
              id="audit-from"
              type="datetime-local"
              value={auditFrom}
              onChange={(event) => {
                setAuditFrom(event.target.value);
                setAuditOffset(0);
              }}
            />
          </Field>
          <Field label="Until" htmlFor="audit-until">
            <TextInput
              id="audit-until"
              type="datetime-local"
              value={auditUntil}
              onChange={(event) => {
                setAuditUntil(event.target.value);
                setAuditOffset(0);
              }}
            />
          </Field>
        </div>
        {audit.error ? <ErrorNote className="m-4" message={audit.error.message} onRetry={audit.refresh} /> : null}
        {audit.loading && !audit.data ? (
          <SkeletonTable rows={5} cols={5} />
        ) : (audit.data?.items ?? []).length === 0 ? (
          <EmptyState
            icon={<ScrollText className="h-5 w-5" aria-hidden />}
            title={
              auditAction || auditActor || auditFrom || auditUntil
                ? 'No matching audit entries'
                : 'No audit entries yet'
            }
            description={
              auditAction || auditActor || auditFrom || auditUntil
                ? 'Widen or clear the audit filters to see more history.'
                : 'Creating keys, editing providers and changing settings are recorded here.'
            }
          />
        ) : (
          <>
            <div className="table-wrap max-h-[420px]">
              <table className="table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Actor</th>
                    <th>Action</th>
                    <th>Target</th>
                    <th>Detail</th>
                  </tr>
                </thead>
                <tbody>
                  {(audit.data?.items ?? []).map((item) => (
                    <tr key={item.id}>
                      <td className="whitespace-nowrap t-muted num" title={formatDateTime(item.ts)}>
                        <RelativeTime ts={item.ts} intervalMs={60_000} />
                      </td>
                      <td>
                        <Pill tone="neutral">{item.actor}</Pill>
                      </td>
                      <td className="mono t-fg">{item.action}</td>
                      <td className="mono t-muted">{item.target ?? '—'}</td>
                      <td className="t-subtle">
                        <span className="line-clamp-1" title={item.detail ?? undefined}>
                          {item.detail ?? '—'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between gap-3 border-t px-4 py-3" style={{ borderColor: 'var(--border)' }}>
              <span className="hint">
                Page {Math.floor(auditOffset / auditLimit) + 1} of{' '}
                {Math.max(1, Math.ceil((audit.data?.total ?? 0) / auditLimit))}
              </span>
              <div className="flex gap-1.5">
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={auditOffset === 0}
                  onClick={() => setAuditOffset((value) => Math.max(0, value - auditLimit))}
                >
                  Previous
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={auditOffset + auditLimit >= (audit.data?.total ?? 0)}
                  onClick={() => setAuditOffset((value) => value + auditLimit)}
                >
                  Next
                </Button>
              </div>
            </div>
          </>
        )}
      </SectionCard>

      <ConfirmDialog
        open={confirmRotate}
        title="Rotate the signing secret?"
        message="Every dashboard session is signed out immediately and the new secret is written to <dataDir>/.secret. Gateway API keys keep working. Make sure you can store the new secret before continuing."
        confirmLabel="Rotate secret"
        loading={rotating}
        onCancel={() => setConfirmRotate(false)}
        onConfirm={() => void rotateSecret()}
      />

      <ConfirmDialog
        open={confirmRevoke}
        title="Revoke all other sessions?"
        message="Every dashboard session except this one is deleted. Other browsers must sign in again."
        confirmLabel="Revoke sessions"
        loading={revoking}
        onCancel={() => setConfirmRevoke(false)}
        onConfirm={() => void revokeSessions()}
      />

      <ConfirmDialog
        open={revokeTarget !== null}
        title="Revoke this session?"
        message={`The browser holding session ${revokeTarget?.id ?? ''} is signed out immediately.`}
        confirmLabel="Revoke session"
        loading={revokingSession === revokeTarget?.id}
        onCancel={() => setRevokeTarget(null)}
        onConfirm={() => void revokeSession()}
      />

      <ConfirmDialog
        open={confirmReload}
        title="Discard unsaved changes?"
        message={`Reloading replaces ${dirtyKeys.length} unsaved change${dirtyKeys.length === 1 ? '' : 's'} with the values stored on the server.`}
        confirmLabel="Discard and reload"
        onCancel={() => setConfirmReload(false)}
        onConfirm={discardAndReload}
      />

      <Modal
        open={transferAction !== null}
        onClose={closeTransfer}
        title={transferAction === 'import' ? 'Restore from a backup file' : 'Export settings backup'}
        description={
          transferAction === 'import'
            ? 'Import replaces the providers, models, gateway keys and settings stored on this router.'
            : 'The admin API returns one JSON file with every stored setting.'
        }
        size="md"
        busy={transferBusy}
        footer={
          <>
            <Button variant="ghost" onClick={closeTransfer} disabled={transferBusy}>
              Cancel
            </Button>
            {transferAction === 'import' ? (
              <Button
                variant="primary"
                icon={<Upload className="h-3.5 w-3.5" aria-hidden />}
                loading={transferBusy}
                // WEB-14: an unreadable/invalid file, or a missing typed confirmation,
                // blocks the submit instead of sending a 400 or overwriting the router.
                disabled={transferFile === null || transferParseError !== null || !transferConfirmValid}
                onClick={() => void importSnapshot()}
              >
                Restore settings
              </Button>
            ) : (
              <Button
                variant="primary"
                icon={<Download className="h-3.5 w-3.5" aria-hidden />}
                loading={transferBusy}
                onClick={() => void exportSnapshot()}
              >
                Download backup
              </Button>
            )}
          </>
        }
      >
        <div className="space-y-3.5">
          <div
            className="flex items-start gap-2.5 rounded-xl border px-3.5 py-3"
            style={{ borderColor: 'var(--err-border)', background: 'var(--err-bg)' }}
          >
            <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" style={{ color: 'var(--err)' }} aria-hidden />
            <p className="text-[12.5px] t-muted">
              This file is a credential: it carries provider API keys, gateway key hashes and the dashboard password
              hash. Anyone holding it can read them. It contains no request logs.
            </p>
          </div>

          {transferAction === 'export' ? (
            <Switch
              checked={transferEncrypt}
              onChange={setTransferEncrypt}
              label="Encrypt backup"
              description="AES-256-GCM with a key derived from the dashboard password."
            />
          ) : null}

          {transferFormError ? (
            <div
              className="flex items-start gap-2.5 rounded-xl border px-3.5 py-3"
              style={{ borderColor: 'var(--err-border)', background: 'var(--err-bg)' }}
              role="alert"
            >
              <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" style={{ color: 'var(--err)' }} aria-hidden />
              <p className="text-[12.5px] t-muted">{transferFormError}</p>
            </div>
          ) : null}

          <Field
            label="Dashboard password"
            htmlFor="transfer-password"
            required
            error={transferError}
            hint="Required by the admin API for both export and import."
          >
            <PasswordInput
              id="transfer-password"
              value={transferPassword}
              autoFocus
              invalid={Boolean(transferError)}
              autoComplete="current-password"
              onChange={(next) => {
                setTransferPassword(next);
                setTransferError(null);
                setTransferFormError(null);
              }}
            />
          </Field>

          {transferAction === 'import' ? (
            <div className="space-y-2.5">
              <Field
                label="Backup file"
                htmlFor="transfer-file"
                error={transferParseError}
                hint="A JSON file produced by “Export” on this or another router."
              >
                <input
                  ref={transferFileRef}
                  id="transfer-file"
                  className="input"
                  type="file"
                  accept="application/json,.json"
                  disabled={transferBusy}
                  aria-invalid={
                    fieldAriaIds('transfer-file', {
                      hasError: Boolean(transferParseError),
                      hasHint: true,
                    }).invalid || undefined
                  }
                  aria-describedby={
                    fieldAriaIds('transfer-file', {
                      hasError: Boolean(transferParseError),
                      hasHint: true,
                    }).describedBy
                  }
                  onChange={(event) => void pickTransferFile(event.target.files?.[0] ?? null)}
                />
              </Field>
              {transferFile ? (
                <>
                  {transferFile.encrypted ? (
                    <div className="panel-flat px-3.5 py-3">
                      <p className="text-[12.5px] t-muted">
                        Encrypted backup. Contents stay hidden until the dashboard password decrypts it during restore.
                      </p>
                    </div>
                  ) : (
                    <div className="panel-flat px-3.5 py-1">
                      <InfoRow
                        label="File exported"
                        value={<span className="num">{formatDateTime(transferFile.snapshot.exportedAt)}</span>}
                      />
                      <InfoRow
                        label="Providers"
                        value={`${formatNumber(transferFile.snapshot.providers.length)} in file · ${formatNumber(counts.providers ?? 0)} on this router`}
                      />
                      <InfoRow
                        label="Models"
                        value={`${formatNumber(transferFile.snapshot.models.length)} in file · ${formatNumber(counts.models ?? 0)} on this router`}
                      />
                      <InfoRow
                        label="Gateway keys"
                        value={`${formatNumber(transferFile.snapshot.apiKeys.length)} in file · ${formatNumber(counts.keys ?? 0)} on this router`}
                      />
                      <InfoRow
                        label="Settings"
                        value={`${formatNumber(Object.keys(transferFile.snapshot.settings).length)} in file · ${formatNumber(
                          settingsView ? Object.keys(settingsValues(settingsView)).length : 0,
                        )} on this router`}
                      />
                    </div>
                  )}
                  <p className="hint">
                    Restoring deletes every provider, model and gateway key that is not in {transferFile.name}. This
                    cannot be undone. Every other dashboard session is signed out; this one stays valid.
                  </p>
                  <Field
                    label="Type restore to confirm"
                    htmlFor="transfer-confirm"
                    required
                    hint="The restore replaces the live router's providers, models, keys and settings."
                  >
                    <TextInput
                      id="transfer-confirm"
                      value={transferConfirm}
                      autoComplete="off"
                      placeholder="restore"
                      onChange={(event) => setTransferConfirm(event.target.value)}
                    />
                  </Field>
                </>
              ) : null}
            </div>
          ) : null}
        </div>
      </Modal>

      <Modal
        open={newSecret !== null}
        // The one-time secret must be acknowledged: busy blocks Escape and backdrop
        // dismissal so the value cannot be lost by an accidental close.
        onClose={() => undefined}
        title="New signing secret"
        description="Shown once. Store it in your deployment environment as ROUTER_SECRET."
        size="md"
        busy
        footer={
          <Button variant="primary" onClick={() => void acknowledgeSecret()}>
            I stored it
          </Button>
        }
      >
        <div className="space-y-3">
          <div className="flex items-start gap-2.5 rounded-xl border px-3.5 py-3" style={{ borderColor: 'var(--err-border)', background: 'var(--err-bg)' }}>
            <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" style={{ color: 'var(--err)' }} aria-hidden />
            <p className="text-[12.5px] t-muted">
              Sessions signed with the previous secret are invalid. Persist this value to <code className="mono">ROUTER_SECRET</code> or
              restarting the router may invalidate sessions again.
            </p>
          </div>
          <div className="code-block">{newSecret}</div>
          <CopyButton value={newSecret ?? ''} label="Copy secret" size="md" />
          {secretInfo ? (
            <p className="hint">
              {typeof secretInfo.sessionsRevoked === 'number'
                ? `${formatNumber(secretInfo.sessionsRevoked)} session(s) signed out.`
                : secretInfo.sessionsRevoked
                  ? 'Every dashboard session was signed out.'
                  : 'No stored sessions were signed out.'}
              {secretInfo.notes ? ` ${secretInfo.notes}` : ''}
            </p>
          ) : null}
        </div>
      </Modal>
    </div>
  );
}
