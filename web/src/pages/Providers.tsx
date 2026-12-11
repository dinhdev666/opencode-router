import { useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Activity,
  FlaskConical,
  Gauge,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  TriangleAlert,
  Zap,
} from 'lucide-react';
import { PageHeader, SectionCard } from '../components/ui/Card';
import { Button, IconButton } from '../components/ui/Button';
import { Pill, ProviderStatusPill } from '../components/ui/Badge';
import { CopyButton, CopyableId } from '../components/ui/misc';
import { EmptyState, ErrorNote, SkeletonTable } from '../components/ui/Feedback';
import { ConfirmDialog, Modal } from '../components/ui/Modal';
import { Field, Switch, TextInput } from '../components/ui/Input';
import { SetupBanner } from '../components/SetupBanner';
import { useToast } from '../components/ui/Toast';
import { useReadiness } from '../lib/readiness';
import { ApiError, api, extractErrorMessage } from '../lib/api';
import { useDocumentTitle, useNow, useResource } from '../lib/hooks';
import { formatCountdown, formatDuration, formatNumber, formatPercent, formatRelative } from '../lib/format';
import type { Provider, TestResult } from '../lib/types';

interface ProviderForm {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  priority: string;
  enabled: boolean;
}

const EMPTY_FORM: ProviderForm = { id: '', name: '', baseUrl: '', apiKey: '', priority: '0', enabled: true };

function toForm(provider: Provider): ProviderForm {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: '',
    priority: String(provider.priority),
    enabled: provider.enabled,
  };
}

interface ProviderAction {
  id: string;
  kind: 'toggle' | 'test' | 'sync' | 'delete';
}

export function ProvidersPage(): ReactNode {
  useDocumentTitle('Providers · OpenCode Router');
  const toast = useToast();
  const { refresh: refreshReadiness } = useReadiness();
  const resource = useResource((signal) => api.providers.list(signal), [], { pollMs: 20_000 });

  const [editingId, setEditingId] = useState<string | null>(null);
  const [form, setForm] = useState<ProviderForm | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [busy, setBusy] = useState<ProviderAction | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Provider | null>(null);
  /** WEB-4: in-flight ref so a same-tick double submit cannot PATCH/POST twice. */
  const savingRef = useRef(false);
  /**
   * A19: same-tick double dispatch guard keyed by provider + action. A single boolean made
   * an unrelated row action (e.g. Delete while Test runs) silently do nothing, while a
   * per-row guard still rejects the second click that would re-send the same stale PATCH.
   */
  const actionRef = useRef<string | null>(null);

  const providers = resource.data?.providers ?? [];
  const sorted = useMemo(
    () => [...providers].sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt),
    [providers],
  );

  const openCreate = (): void => {
    setEditingId(null);
    setForm({ ...EMPTY_FORM });
    setErrors({});
    setTestResult(null);
  };

  const openEdit = (provider: Provider): void => {
    setEditingId(provider.id);
    setForm(toForm(provider));
    setErrors({});
    setTestResult(null);
  };

  const closeForm = (): void => {
    setForm(null);
    setEditingId(null);
    setErrors({});
    setTestResult(null);
  };

  const validate = (draft: ProviderForm): boolean => {
    const next: Record<string, string> = {};
    if (!draft.name.trim()) next.name = 'Name is required.';
    if (!draft.baseUrl.trim()) next.baseUrl = 'Base URL is required.';
    else if (!/^https?:\/\//i.test(draft.baseUrl.trim())) next.baseUrl = 'Base URL must start with http:// or https://';
    if (!editingId && !draft.apiKey.trim()) next.apiKey = 'API key is required.';
    if (draft.priority.trim() !== '' && !Number.isFinite(Number(draft.priority))) next.priority = 'Priority must be a number.';
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const runDraftTest = async (): Promise<void> => {
    if (!form) return;
    const baseUrl = form.baseUrl.trim();
    if (!/^https?:\/\//i.test(baseUrl)) {
      setErrors((current) => ({ ...current, baseUrl: 'Base URL must start with http:// or https://' }));
      return;
    }
    const apiKey = form.apiKey.trim();
    const stored = editingId ? providers.find((provider) => provider.id === editingId) ?? null : null;
    if (!apiKey && !editingId) {
      setErrors((current) => ({ ...current, apiKey: 'Enter the API key to test the connection.' }));
      return;
    }
    // The draft base URL can only be probed with the stored key when one exists.
    if (!apiKey && !stored?.hasApiKey) {
      setErrors((current) => ({
        ...current,
        apiKey: 'No API key is stored for this provider. Enter a key to test the draft base URL.',
      }));
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.providers.testDraft({
        baseUrl,
        ...(apiKey ? { apiKey } : {}),
        ...(!apiKey && editingId ? { id: editingId } : {}),
      });
      setTestResult(result);
      if (result.ok) toast.success('Connection OK', `${result.models} models · ${formatDuration(result.latencyMs)}`);
      else toast.error('Connection failed', result.error ?? `HTTP ${result.status ?? 'error'}`);
    } catch (cause) {
      toast.error('Test failed', extractErrorMessage(cause));
    } finally {
      setTesting(false);
    }
  };

  const save = async (): Promise<void> => {
    // WEB-4: a click plus Enter (or a double click) in one tick must not send two PATCHes.
    if (savingRef.current) return;
    if (!form) return;
    if (!validate(form)) return;
    savingRef.current = true;
    setSaving(true);
    try {
      if (editingId) {
        await api.providers.update(editingId, {
          name: form.name.trim(),
          baseUrl: form.baseUrl.trim(),
          priority: Number(form.priority || '0'),
          enabled: form.enabled,
          ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        });
        toast.success('Provider updated', form.name.trim());
      } else {
        await api.providers.create({
          id: form.id.trim() || undefined,
          name: form.name.trim(),
          baseUrl: form.baseUrl.trim(),
          apiKey: form.apiKey.trim(),
          priority: Number(form.priority || '0'),
          enabled: form.enabled,
        });
        toast.success('Provider added', 'Sync models to populate the catalog.');
      }
      closeForm();
      resource.refresh();
      refreshReadiness();
    } catch (cause) {
      // The server rejects a duplicate id with 409 provider_exists: surface it on the field.
      if (cause instanceof ApiError && cause.code === 'provider_exists') {
        setErrors((current) => ({
          ...current,
          id: cause.message || 'A provider with this id already exists.',
        }));
        toast.error('Provider id already exists', cause.message);
        return;
      }
      toast.error('Save failed', extractErrorMessage(cause));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const toggleEnabled = async (provider: Provider): Promise<void> => {
    // The render closure can hold a stale `provider.enabled` while a PATCH is in flight, so
    // the next state is derived from the last confirmed payload (falling back to the row).
    const confirmed = resource.data?.providers.find((row) => row.id === provider.id);
    const current = confirmed ?? provider;
    const next = !current.enabled;
    if (actionRef.current === `toggle:${provider.id}`) return;
    actionRef.current = `toggle:${provider.id}`;
    setBusy({ id: provider.id, kind: 'toggle' });
    try {
      await api.providers.update(provider.id, { enabled: next });
      resource.refresh();
      refreshReadiness();
      toast.success(next ? 'Provider enabled' : 'Provider disabled', current.name);
    } catch (cause) {
      toast.error('Update failed', extractErrorMessage(cause));
    } finally {
      actionRef.current = null;
      setBusy(null);
    }
  };

  const testProvider = async (provider: Provider): Promise<void> => {
    if (actionRef.current === `test:${provider.id}`) return;
    actionRef.current = `test:${provider.id}`;
    setBusy({ id: provider.id, kind: 'test' });
    try {
      const result = await api.providers.test(provider.id);
      resource.refresh();
      if (result.ok) toast.success(`${provider.name} reachable`, `${result.models} models · ${formatDuration(result.latencyMs)}`);
      else toast.error(`${provider.name} failed`, result.error ?? `HTTP ${result.status ?? 'error'}`);
    } catch (cause) {
      toast.error('Test failed', extractErrorMessage(cause));
    } finally {
      actionRef.current = null;
      setBusy(null);
    }
  };

  const syncModels = async (provider: Provider): Promise<void> => {
    if (actionRef.current === `sync:${provider.id}`) return;
    actionRef.current = `sync:${provider.id}`;
    setBusy({ id: provider.id, kind: 'sync' });
    try {
      const result = await api.providers.syncModels(provider.id);
      resource.refresh();
      refreshReadiness();
      toast.success(
        `Synced ${provider.name}`,
        `${formatNumber(result.added)} added · ${formatNumber(result.updated)} updated · ${formatNumber(result.removed)} removed`,
      );
    } catch (cause) {
      toast.error('Sync failed', extractErrorMessage(cause));
    } finally {
      actionRef.current = null;
      setBusy(null);
    }
  };

  const remove = async (): Promise<void> => {
    if (!pendingDelete) return;
    if (actionRef.current === `delete:${pendingDelete.id}`) return;
    actionRef.current = `delete:${pendingDelete.id}`;
    setBusy({ id: pendingDelete.id, kind: 'delete' });
    try {
      await api.providers.remove(pendingDelete.id);
      toast.success('Provider removed', pendingDelete.name);
      setPendingDelete(null);
      resource.refresh();
      refreshReadiness();
    } catch (cause) {
      toast.error('Delete failed', extractErrorMessage(cause));
    } finally {
      actionRef.current = null;
      setBusy(null);
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Routing"
        title="Providers"
        description="Upstream OpenAI / Anthropic compatible endpoints. Requests rotate by priority and fail over automatically; failing providers enter cooldown."
        actions={
          <>
            <IconButton
              label="Refresh providers"
              icon={<RefreshCw className={`h-4 w-4 ${resource.refreshing ? 'spin' : ''}`} />}
              onClick={resource.refresh}
            />
            <Button variant="primary" icon={<Plus className="h-4 w-4" aria-hidden />} onClick={openCreate}>
              Add provider
            </Button>
          </>
        }
      />

      <SetupBanner />

      {resource.error ? <ErrorNote className="mb-4" message={resource.error.message} onRetry={resource.refresh} /> : null}

      <div className="grid gap-3 lg:grid-cols-2 xl:grid-cols-3">
        {resource.loading && sorted.length === 0 ? (
          <div className="panel lg:col-span-2 xl:col-span-3">
            <SkeletonTable rows={4} cols={4} />
          </div>
        ) : sorted.length === 0 ? (
          <div className="panel lg:col-span-2 xl:col-span-3">
            <EmptyState
              icon={<Server className="h-5 w-5" aria-hidden />}
              title="No providers configured"
              description="Add your first upstream endpoint — for example https://api.example.com/v1 with its API key."
              action={
                <Button variant="primary" icon={<Plus className="h-4 w-4" aria-hidden />} onClick={openCreate}>
                  Add provider
                </Button>
              }
            />
          </div>
        ) : (
          sorted.map((provider, index) => {
            const total = provider.successCount + provider.failureCount;
            const successRate = total > 0 ? provider.successCount / total : 1;
            const isBusy = busy?.id === provider.id;
            const testBusy = isBusy && busy?.kind === 'test';
            return (
              <section
                key={provider.id}
                className="panel panel-hover enter p-4"
                style={{ ['--i' as string]: index } as CSSProperties}
              >
                <header className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate text-[14px] font-semibold tracking-tight t-fg">{provider.name}</h2>
                    <div className="mt-1 flex items-center gap-1.5">
                      <CopyableId value={provider.id} truncateAt={16} className="t-subtle" />
                    </div>
                  </div>
                  <ProviderStatusPill status={provider.status} enabled={provider.enabled} />
                </header>

                <div className="mt-3 flex items-center gap-1.5">
                  <code className="mono min-w-0 flex-1 truncate t-muted" title={provider.baseUrl}>
                    {provider.baseUrl}
                  </code>
                  <CopyButton value={provider.baseUrl} label="Copy base URL" />
                </div>

                <div className="mt-1 flex items-center gap-1.5">
                  <code className="mono min-w-0 flex-1 truncate t-subtle">
                    {provider.hasApiKey ? provider.apiKeyMasked : 'no api key'}
                  </code>
                  <Pill tone="neutral" className="num">
                    priority {provider.priority}
                  </Pill>
                </div>

                <dl className="mt-3.5 grid grid-cols-3 gap-2">
                  <div className="panel-flat px-2.5 py-2">
                    <dt className="text-[10px] uppercase tracking-[0.1em] t-subtle">Latency</dt>
                    <dd className="mt-0.5 text-[13px] t-fg num">{formatDuration(provider.lastLatencyMs)}</dd>
                  </div>
                  <div className="panel-flat px-2.5 py-2">
                    <dt className="text-[10px] uppercase tracking-[0.1em] t-subtle">Success</dt>
                    <dd className="mt-0.5 text-[13px] t-fg num">{formatPercent(successRate)}</dd>
                  </div>
                  <div className="panel-flat px-2.5 py-2">
                    <dt className="text-[10px] uppercase tracking-[0.1em] t-subtle">Attempts</dt>
                    <dd className="mt-0.5 text-[13px] t-fg num">{formatNumber(total)}</dd>
                  </div>
                </dl>

                <ProviderStatusNote
                  cooldownUntil={provider.cooldownUntil}
                  lastError={provider.lastError}
                  lastCheckedAt={provider.lastCheckedAt}
                />

                <footer className="mt-4 flex flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<FlaskConical className="h-3.5 w-3.5" aria-hidden />}
                    loading={testBusy}
                    disabled={isBusy}
                    onClick={() => void testProvider(provider)}
                  >
                    Test
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={<Zap className="h-3.5 w-3.5" aria-hidden />}
                    onClick={() => void syncModels(provider)}
                    disabled={isBusy}
                  >
                    Sync models
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={<Pencil className="h-3.5 w-3.5" aria-hidden />}
                    disabled={isBusy}
                    onClick={() => openEdit(provider)}
                  >
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => void toggleEnabled(provider)}
                    disabled={isBusy}
                  >
                    {provider.enabled ? 'Disable' : 'Enable'}
                  </Button>
                  <IconButton
                    label="Delete provider"
                    size="sm"
                    icon={<Trash2 className="h-3.5 w-3.5" />}
                    disabled={isBusy}
                    onClick={() => setPendingDelete(provider)}
                  />
                </footer>
              </section>
            );
          })
        )}
      </div>

      <SectionCard
        className="mt-4"
        title="Rotation order"
        description="Providers are tried by ascending priority, then by creation time. Failing providers are skipped while cooling down."
        icon={<Gauge className="h-4 w-4" aria-hidden />}
      >
        {sorted.length === 0 ? (
          <p className="hint">No providers to order yet.</p>
        ) : (
          <ol className="space-y-1.5">
            {sorted.map((provider, index) => (
              <li key={provider.id} className="flex items-center gap-3 rounded-lg px-2 py-1.5 text-[12.5px]">
                <span className="flex h-5 w-5 flex-none items-center justify-center rounded-full border text-[10px] num" style={{ borderColor: 'var(--border-strong)', color: 'var(--fg-subtle)' }}>
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 truncate t-fg">{provider.name}</span>
                <span className="pill num">priority {provider.priority}</span>
                <span className="hidden text-[11px] t-subtle num sm:inline">
                  {formatNumber(provider.successCount)} ok / {formatNumber(provider.failureCount)} fail
                </span>
                {!provider.enabled ? <Pill tone="neutral">skipped</Pill> : null}
              </li>
            ))}
          </ol>
        )}
      </SectionCard>

      <Modal
        open={form !== null}
        onClose={closeForm}
        title={editingId ? 'Edit provider' : 'Add provider'}
        description="OpenAI and Anthropic compatible base URLs both work. The API key is stored server-side and never returned."
        size="lg"
        busy={saving}
        footer={
          <>
            <Button variant="ghost" onClick={closeForm} disabled={saving}>
              Cancel
            </Button>
            <Button variant="secondary" icon={<FlaskConical className="h-3.5 w-3.5" aria-hidden />} onClick={() => void runDraftTest()} loading={testing} disabled={saving}>
              Test connection
            </Button>
            <Button variant="primary" onClick={() => void save()} loading={saving}>
              {editingId ? 'Save changes' : 'Add provider'}
            </Button>
          </>
        }
      >
        {form ? (
          <div className="space-y-3.5">
            <div className="grid gap-3.5 sm:grid-cols-2">
              <Field label="Display name" htmlFor="provider-name" required error={errors.name}>
                <TextInput
                  id="provider-name"
                  value={form.name}
                  autoFocus
                  placeholder="OpenCode Zen"
                  invalid={Boolean(errors.name)}
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                />
              </Field>
              <Field
                label="Provider id"
                htmlFor="provider-id"
                error={errors.id}
                hint={editingId ? 'Ids are immutable.' : 'Optional — generated from the name when omitted.'}
              >
                <TextInput
                  id="provider-id"
                  value={form.id}
                  disabled={Boolean(editingId)}
                  mono
                  placeholder="opencode-zen"
                  invalid={Boolean(errors.id)}
                  onChange={(event) => {
                    setForm({ ...form, id: event.target.value });
                    setErrors((current) => {
                      const next = { ...current };
                      delete next.id;
                      return next;
                    });
                  }}
                />
              </Field>
            </div>

            <Field label="Base URL" htmlFor="provider-url" required error={errors.baseUrl} hint="Must include the API root, e.g. https://api.example.com/v1">
              <TextInput
                id="provider-url"
                value={form.baseUrl}
                mono
                placeholder="https://api.example.com/v1"
                invalid={Boolean(errors.baseUrl)}
                onChange={(event) => setForm({ ...form, baseUrl: event.target.value })}
              />
            </Field>

            <Field
              label="API key"
              htmlFor="provider-key"
              required={!editingId}
              error={errors.apiKey}
              hint={editingId ? 'Leave blank to keep the stored key.' : 'Sent as Authorization: Bearer and x-api-key upstream.'}
            >
              <TextInput
                id="provider-key"
                value={form.apiKey}
                type="password"
                autoComplete="off"
                mono
                placeholder={editingId ? 'unchanged' : 'sk-…'}
                invalid={Boolean(errors.apiKey)}
                onChange={(event) => setForm({ ...form, apiKey: event.target.value })}
              />
            </Field>

            <div className="grid gap-3.5 sm:grid-cols-2">
              <Field label="Priority" htmlFor="provider-priority" error={errors.priority} hint="Lower numbers are tried first.">
                <TextInput
                  id="provider-priority"
                  value={form.priority}
                  inputMode="numeric"
                  className="num"
                  invalid={Boolean(errors.priority)}
                  onChange={(event) => setForm({ ...form, priority: event.target.value })}
                />
              </Field>
              <div className="flex items-end pb-1">
                <Switch
                  checked={form.enabled}
                  onChange={(next) => setForm({ ...form, enabled: next })}
                  label="Enabled"
                  description="Disabled providers are skipped by rotation."
                />
              </div>
            </div>

            {testResult ? (
              <div
                className="rounded-xl border px-3.5 py-3"
                style={{
                  borderColor: testResult.ok ? 'var(--ok-border)' : 'var(--err-border)',
                  background: testResult.ok ? 'var(--ok-bg)' : 'var(--err-bg)',
                }}
              >
                <p className="flex items-center gap-1.5 text-[12.5px] font-medium" style={{ color: testResult.ok ? 'var(--ok)' : 'var(--err)' }}>
                  <Activity className="h-3.5 w-3.5" aria-hidden />
                  {testResult.ok ? 'Connection succeeded' : 'Connection failed'}
                </p>
                <p className="hint mt-1 num">
                  HTTP {testResult.status ?? '—'} · {formatDuration(testResult.latencyMs)} · {testResult.models} models
                  {testResult.error ? ` · ${testResult.error}` : ''}
                </p>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={pendingDelete !== null}
        title="Delete provider?"
        message={
          <>
            <strong className="t-fg">{pendingDelete?.name}</strong> and its synced models will be removed. Manual models stay
            in the catalog. This cannot be undone.
          </>
        }
        confirmLabel="Delete provider"
        loading={busy?.kind === 'delete' && busy.id === pendingDelete?.id}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => void remove()}
      />
    </div>
  );
}
/**
 * C-15/WEB-13: the per-second clock lives in this child, so only the countdown line
 * re-renders each tick instead of every provider card on the page. The ticker is only
 * mounted while the card reports a cooldown timestamp.
 */
function ProviderCooldown({ cooldownUntil, fallback }: { cooldownUntil: number; fallback: ReactNode }): ReactNode {
  const now = useNow(1000);
  if (cooldownUntil > now) {
    return (
      <p className="mt-3 flex items-center gap-1.5 text-[11.5px]" style={{ color: 'var(--warn)' }}>
        <TriangleAlert className="h-3.5 w-3.5" aria-hidden />
        Cooldown for {formatCountdown(cooldownUntil, now)}
      </p>
    );
  }
  return <>{fallback}</>;
}

function ProviderStatusNote({
  cooldownUntil,
  lastError,
  lastCheckedAt,
}: {
  cooldownUntil: number | null;
  lastError: string | null;
  lastCheckedAt: number | null;
}): ReactNode {
  const fallback = lastError ? (
    <p className="hint mt-3 line-clamp-2" title={lastError}>
      {lastError}
    </p>
  ) : (
    <p className="hint mt-3">
      Last checked <RelativeTime ts={lastCheckedAt} fallback="never" />
    </p>
  );
  if (!cooldownUntil) return fallback;
  return <ProviderCooldown cooldownUntil={cooldownUntil} fallback={fallback} />;
}

/** Relative timestamp that advances on its own slow interval (C-10). */
function RelativeTime({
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
