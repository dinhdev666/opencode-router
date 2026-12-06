import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowUpRight,
  Check,
  Clock,
  Database,
  KeyRound,
  RefreshCw,
  Save,
  ScrollText,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  TriangleAlert,
  Users,
  Zap,
} from 'lucide-react';
import { PageHeader, SectionCard } from '../components/ui/Card';
import { Button, IconButton } from '../components/ui/Button';
import { Pill } from '../components/ui/Badge';
import { CopyButton, CopyableId, InfoRow } from '../components/ui/misc';
import { EmptyState, ErrorNote, SkeletonTable } from '../components/ui/Feedback';
import { ConfirmDialog, Modal } from '../components/ui/Modal';
import { Field, Select, Switch, TextInput } from '../components/ui/Input';
import { ReadinessChecklist } from '../components/SetupBanner';
import { useToast } from '../components/ui/Toast';
import { useReadiness, setupSteps } from '../lib/readiness';
import { useAuth } from '../lib/auth';
import { api, extractErrorMessage } from '../lib/api';
import { useDocumentTitle, useResource } from '../lib/hooks';
import { formatDateTime, formatNumber, formatRelative, formatUptime } from '../lib/format';
import type { SessionInfo, SettingsValues } from '../lib/types';

const DEFAULTS: SettingsValues = {
  rotation_strategy: 'round-robin',
  max_retries: '3',
  provider_cooldown_ms: '60000',
  request_timeout_ms: '600000',
  auto_sync_models: 'true',
  model_sync_interval_ms: '300000',
  log_retention_days: '30',
  model_allow_unknown: 'false',
};

const ROTATION_STRATEGIES: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'round-robin', label: 'Round robin' },
  { value: 'priority', label: 'Priority' },
  { value: 'random', label: 'Random' },
];

function sameValues(a: SettingsValues, b: SettingsValues): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function isTrue(value: string | undefined): boolean {
  return value === 'true' || value === '1';
}

function msToSeconds(value: string): string {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? String(Math.round(numeric / 1000)) : '';
}

function secondsToMs(value: string): string {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? String(Math.round(numeric * 1000)) : '';
}

export function SettingsPage(): ReactNode {
  useDocumentTitle('Settings · OpenCode Router');
  const toast = useToast();
  const navigate = useNavigate();
  const { bootstrap, refresh: refreshReadiness } = useReadiness();
  const { refresh: refreshAuth } = useAuth();
  const resource = useResource((signal) => api.settings.get(signal), []);
  const audit = useResource((signal) => api.settings.audit(60, signal), []);

  const [draft, setDraft] = useState<SettingsValues | null>(null);
  const [baseline, setBaseline] = useState<SettingsValues | null>(null);
  const [confirmReload, setConfirmReload] = useState(false);
  const [saving, setSaving] = useState(false);
  const [passwordForm, setPasswordForm] = useState({ current: '', next: '', confirm: '' });
  const [passwordError, setPasswordError] = useState<string | null>(null);
  const [changingPassword, setChangingPassword] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [newSecret, setNewSecret] = useState<string | null>(null);
  const [secretInfo, setSecretInfo] = useState<{ sessionsRevoked: number | boolean; notes: string } | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [revokeTarget, setRevokeTarget] = useState<SessionInfo | null>(null);
  const [revokingSession, setRevokingSession] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);

  const serverSettings = resource.data?.settings ?? null;
  const settings = serverSettings ?? DEFAULTS;

  // Hydrate only while the draft is untouched: background refreshes (password
  // change, session revoke, secret rotation) must not discard unsaved edits.
  const draftDirty = draft !== null && baseline !== null && !sameValues(draft, baseline);
  useEffect(() => {
    if (!serverSettings) return;
    if (draft !== null && draftDirty) return;
    setDraft(serverSettings);
    setBaseline(serverSettings);
  }, [serverSettings, draft, draftDirty]);

  const dirtyKeys = useMemo(() => {
    if (!draft) return [] as string[];
    return Object.keys(draft).filter((key) => draft[key] !== settings[key]);
  }, [draft, settings]);

  const rotationOptions = useMemo(() => {
    const current = draft?.rotation_strategy ?? settings.rotation_strategy ?? 'round-robin';
    if (ROTATION_STRATEGIES.some((option) => option.value === current)) return ROTATION_STRATEGIES;
    // Keep an unexpected server value selectable instead of silently dropping it.
    return [...ROTATION_STRATEGIES, { value: current, label: current }];
  }, [draft?.rotation_strategy, settings.rotation_strategy]);

  const patch = (key: string, value: string): void => {
    setDraft((current) => ({ ...(current ?? settings), [key]: value }));
  };

  const save = async (): Promise<void> => {
    if (!draft || dirtyKeys.length === 0) return;
    const payload: SettingsValues = {};
    for (const key of dirtyKeys) payload[key] = draft[key] ?? '';
    setSaving(true);
    try {
      const result = await api.settings.patch(payload);
      setDraft(result.settings);
      setBaseline(result.settings);
      resource.setData((current) => (current ? { ...current, settings: result.settings } : current));
      refreshReadiness();
      toast.success('Settings saved', `${dirtyKeys.length} value${dirtyKeys.length === 1 ? '' : 's'} updated.`);
    } catch (cause) {
      toast.error('Save failed', extractErrorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const changePassword = async (): Promise<void> => {
    const { current, next, confirm } = passwordForm;
    if (next.length < 4) {
      setPasswordError('New password must be at least 4 characters.');
      return;
    }
    if (next !== confirm) {
      setPasswordError('The confirmation does not match.');
      return;
    }
    setChangingPassword(true);
    try {
      await api.settings.password(current, next);
      setPasswordForm({ current: '', next: '', confirm: '' });
      setPasswordError(null);
      refreshAuth();
      resource.refresh();
      toast.success('Password updated', 'Other dashboard sessions were invalidated.');
    } catch (cause) {
      setPasswordError(extractErrorMessage(cause));
    } finally {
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
    setRevoking(true);
    try {
      const result = await api.settings.revokeSessions();
      setConfirmRevoke(false);
      resource.refresh();
      toast.success('Sessions revoked', `${formatNumber(result.revoked)} session(s) signed out.`);
    } catch (cause) {
      toast.error('Could not revoke sessions', extractErrorMessage(cause));
    } finally {
      setRevoking(false);
    }
  };

  const rotateSecret = async (): Promise<void> => {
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
      toast.error('Rotation failed', extractErrorMessage(cause));
    } finally {
      setRotating(false);
    }
  };

  const acknowledgeSecret = async (): Promise<void> => {
    setNewSecret(null);
    setSecretInfo(null);
    // Re-check auth only after the operator confirmed the secret is stored.
    await refreshAuth();
    navigate('/login', { replace: true });
  };

  const syncNow = async (): Promise<void> => {
    setSyncing(true);
    try {
      const result = await api.models.sync();
      refreshReadiness();
      toast.success(
        'Model sync complete',
        `${formatNumber(result.added)} added · ${formatNumber(result.updated)} updated · ${formatNumber(result.removed)} removed`,
      );
    } catch (cause) {
      toast.error('Sync failed', extractErrorMessage(cause));
    } finally {
      setSyncing(false);
    }
  };

  const steps = setupSteps(bootstrap);
  const counts = resource.data?.counts ?? {};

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
            <Button
              variant="primary"
              icon={<Save className="h-4 w-4" aria-hidden />}
              loading={saving}
              disabled={dirtyKeys.length === 0}
              onClick={() => void save()}
            >
              {dirtyKeys.length === 0 ? 'Saved' : `Save ${dirtyKeys.length} change${dirtyKeys.length === 1 ? '' : 's'}`}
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
            Last sync {bootstrap?.syncedAt ? formatRelative(bootstrap.syncedAt) : 'never'}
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
        <SectionCard title="Routing" description="Rotation strategy, retries, cooldown and upstream timeout" icon={<SlidersHorizontal className="h-4 w-4" aria-hidden />}>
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
                <Field label="Max attempts" htmlFor="set-retries" hint="Providers tried per request, including the first.">
                  <TextInput
                    id="set-retries"
                    className="num"
                    inputMode="numeric"
                    value={draft.max_retries ?? '3'}
                    onChange={(event) => patch('max_retries', event.target.value)}
                  />
                </Field>
                <Field label="Cooldown after failure" htmlFor="set-cooldown" hint="Seconds a failing provider is skipped.">
                  <TextInput
                    id="set-cooldown"
                    className="num"
                    inputMode="numeric"
                    value={msToSeconds(draft.provider_cooldown_ms ?? '60000')}
                    onChange={(event) => patch('provider_cooldown_ms', secondsToMs(event.target.value))}
                  />
                </Field>
                <Field label="Upstream timeout" htmlFor="set-timeout" hint="Seconds before an upstream call is aborted.">
                  <TextInput
                    id="set-timeout"
                    className="num"
                    inputMode="numeric"
                    value={msToSeconds(draft.request_timeout_ms ?? '600000')}
                    onChange={(event) => patch('request_timeout_ms', secondsToMs(event.target.value))}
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
              <Field label="Sync interval" htmlFor="set-sync-interval" hint="Seconds between automatic catalog syncs (minimum 30s).">
                <TextInput
                  id="set-sync-interval"
                  className="num"
                  inputMode="numeric"
                  value={msToSeconds(draft.model_sync_interval_ms ?? '300000')}
                  onChange={(event) => patch('model_sync_interval_ms', secondsToMs(event.target.value))}
                />
              </Field>
              <div className="panel-flat px-3.5 py-2.5">
                <InfoRow label="Models in catalog" value={formatNumber(counts.models ?? bootstrap?.modelCount ?? 0)} />
                <InfoRow label="Enabled models" value={formatNumber(counts.modelsEnabled ?? 0)} />
                <InfoRow label="Last sync" value={bootstrap?.syncedAt ? formatRelative(bootstrap.syncedAt) : 'never'} />
              </div>
            </div>
          ) : (
            <SkeletonTable rows={3} cols={2} />
          )}
        </SectionCard>

        <SectionCard title="Logging" description="Retention and table sizes" icon={<ScrollText className="h-4 w-4" aria-hidden />}>
          {draft ? (
            <div className="space-y-4">
              <Field label="Retention" htmlFor="set-retention" hint="Days of request logs kept by the scheduler.">
                <TextInput
                  id="set-retention"
                  className="num"
                  inputMode="numeric"
                  value={draft.log_retention_days ?? '30'}
                  onChange={(event) => patch('log_retention_days', event.target.value)}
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
            <div className="space-y-3">
              <Field label="Current password" htmlFor="pw-current" required>
                <TextInput
                  id="pw-current"
                  type="password"
                  autoComplete="current-password"
                  value={passwordForm.current}
                  onChange={(event) => setPasswordForm({ ...passwordForm, current: event.target.value })}
                />
              </Field>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="New password" htmlFor="pw-next" required error={passwordError}>
                  <TextInput
                    id="pw-next"
                    type="password"
                    autoComplete="new-password"
                    value={passwordForm.next}
                    invalid={Boolean(passwordError)}
                    onChange={(event) => setPasswordForm({ ...passwordForm, next: event.target.value })}
                  />
                </Field>
                <Field label="Confirm new password" htmlFor="pw-confirm" required>
                  <TextInput
                    id="pw-confirm"
                    type="password"
                    autoComplete="new-password"
                    value={passwordForm.confirm}
                    onChange={(event) => setPasswordForm({ ...passwordForm, confirm: event.target.value })}
                  />
                </Field>
              </div>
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
                      <td className="t-muted">{formatRelative(session.createdAt)}</td>
                      <td className="t-muted">{formatRelative(session.lastSeenAt)}</td>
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
              onClick={resource.refresh}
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
              <Zap className="h-3 w-3" aria-hidden /> port 20125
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

      <SectionCard
        title="Audit log"
        description="Every mutating dashboard action"
        icon={<ScrollText className="h-4 w-4" aria-hidden />}
        bodyClassName="p-0"
        action={
          <IconButton label="Refresh audit log" size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} onClick={audit.refresh} />
        }
      >
        {audit.loading && !audit.data ? (
          <SkeletonTable rows={5} cols={4} />
        ) : (audit.data?.items ?? []).length === 0 ? (
          <EmptyState icon={<ScrollText className="h-5 w-5" aria-hidden />} title="No audit entries yet" description="Creating keys, editing providers and changing settings are recorded here." />
        ) : (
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
                      {formatRelative(item.ts)}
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