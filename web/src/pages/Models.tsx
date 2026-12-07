import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Boxes,
  Check,
  Cpu,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import { PageHeader, SectionCard } from '../components/ui/Card';
import { Button, IconButton } from '../components/ui/Button';
import { Pill, SourcePill } from '../components/ui/Badge';
import { Checkbox, Field, Select, Switch, TextInput } from '../components/ui/Input';
import { CopyableId, Pagination, SegmentedControl } from '../components/ui/misc';
import { EmptyState, ErrorNote, SkeletonTable } from '../components/ui/Feedback';
import { ConfirmDialog, Modal } from '../components/ui/Modal';
import { SetupBanner } from '../components/SetupBanner';
import { useToast } from '../components/ui/Toast';
import { useReadiness } from '../lib/readiness';
import { api, extractErrorMessage } from '../lib/api';
import { useDocumentTitle, useDebounced, useResource } from '../lib/hooks';
import { isAllSelected, pruneSelection } from '../lib/selection';
import { formatCompact, formatNumber, formatRelative, titleCase } from '../lib/format';
import {
  DEFAULT_MODEL_CAPABILITIES,
  DEFAULT_MODEL_REASONING,
  EFFORT_LEVELS,
  IO_MODALITIES,
  type ModelPatch,
  type ModelRow,
} from '../lib/types';

type EnabledFilter = 'all' | 'enabled' | 'disabled';
type SourceFilter = 'all' | 'sync' | 'manual';

interface ModelForm {
  id: string;
  name: string;
  contextLength: string;
  maxOutputTokens: string;
  tools: boolean;
  temperature: boolean;
  input: string[];
  output: string[];
  reasoningSupported: boolean;
  efforts: string[];
  defaultEffort: string;
  enabled: boolean;
}

const EMPTY_FORM: ModelForm = {
  id: '',
  name: '',
  contextLength: '',
  maxOutputTokens: '',
  tools: DEFAULT_MODEL_CAPABILITIES.tools,
  temperature: DEFAULT_MODEL_CAPABILITIES.temperature,
  input: [...DEFAULT_MODEL_CAPABILITIES.input],
  output: [...DEFAULT_MODEL_CAPABILITIES.output],
  reasoningSupported: DEFAULT_MODEL_REASONING.supported,
  efforts: [],
  defaultEffort: '',
  enabled: true,
};

function formFromModel(model: ModelRow): ModelForm {
  return {
    id: model.id,
    name: model.name,
    contextLength: model.contextLength === null ? '' : String(model.contextLength),
    maxOutputTokens: model.maxOutputTokens === null ? '' : String(model.maxOutputTokens),
    tools: model.capabilities.tools,
    temperature: model.capabilities.temperature,
    input: [...model.capabilities.input],
    output: [...model.capabilities.output],
    reasoningSupported: model.reasoning.supported,
    efforts: [...model.reasoning.efforts],
    defaultEffort: model.reasoning.defaultEffort ?? '',
    enabled: model.enabled,
  };
}

function toggleValue(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

/**
 * Keeps the form consistent: the default effort must always be one of the supported
 * efforts, otherwise the `<select>` shows "Provider default" while a stale value is sent.
 */
function withEfforts(form: ModelForm, efforts: string[]): ModelForm {
  const defaultEffort = form.defaultEffort && !efforts.includes(form.defaultEffort) ? '' : form.defaultEffort;
  return { ...form, efforts, defaultEffort };
}

export function ModelsPage(): ReactNode {
  useDocumentTitle('Models · OpenCode Router');
  const toast = useToast();
  const { refresh: refreshReadiness } = useReadiness();
  const resource = useResource((signal) => api.models.list(signal), [], { pollMs: 30_000 });

  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounced(search, 220);
  const [enabledFilter, setEnabledFilter] = useState<EnabledFilter>('all');
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [form, setForm] = useState<ModelForm | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [syncProvider, setSyncProvider] = useState('');
  const [syncing, setSyncing] = useState(false);
  const [bulkPending, setBulkPending] = useState<'enable' | 'disable' | 'delete' | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ModelRow | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  /** Ids with an enable/disable PATCH in flight: the switch is disabled until it settles. */
  const [enabledPending, setEnabledPending] = useState<Set<string>>(new Set());
  /**
   * WEB-1: the optimistic enable/disable state lives outside the resource payload, so a
   * 30 s poll (or a manual refresh) that resolves mid-PATCH can no longer overwrite it
   * with the pre-PATCH row and visibly flip the switch back.
   */
  const [enabledOverrides, setEnabledOverrides] = useState<Record<string, boolean>>({});
  /** WEB-4: programmatic/stale-closure re-entry guard for the modal save. */
  const savingRef = useRef(false);

  const models = resource.data?.models ?? [];
  // The sync picker needs `enabled`, which GET /models does not carry.
  const providerResource = useResource((signal) => api.providers.list(signal), []);
  const providerOptions = providerResource.data?.providers ?? [];
  const enabledProviders = useMemo(() => providerOptions.filter((provider) => provider.enabled), [providerOptions]);

  const filtered = useMemo(() => {
    const query = debouncedSearch.trim().toLowerCase();
    return models.filter((model) => {
      const enabled = enabledOverrides[model.id] ?? model.enabled;
      if (query && !model.id.toLowerCase().includes(query) && !model.name.toLowerCase().includes(query)) return false;
      if (enabledFilter === 'enabled' && !enabled) return false;
      if (enabledFilter === 'disabled' && enabled) return false;
      if (sourceFilter !== 'all' && model.source !== sourceFilter) return false;
      return true;
    });
  }, [models, debouncedSearch, enabledFilter, sourceFilter, enabledOverrides]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => filtered.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filtered, safePage, pageSize],
  );
  const enabledCount = models.filter((model) => enabledOverrides[model.id] ?? model.enabled).length;

  const visibleIds = useMemo(() => pageRows.map((model) => model.id), [pageRows]);
  const allPageSelected = isAllSelected([...selected], visibleIds);
  const somePageSelected = pageRows.some((model) => selected.has(model.id));

  // C-02: a selection may only ever cover rows that are currently visible, so paging
  // or filtering drops the ids that scrolled out of view (the bulk bar reads this set).
  useEffect(() => {
    setSelected((current) => {
      const pruned = pruneSelection([...current], visibleIds);
      return pruned.length === current.size ? current : new Set(pruned);
    });
  }, [visibleIds]);

  // C-04: a provider deleted or disabled since it was picked must not stay selected.
  useEffect(() => {
    if (!syncOpen) return;
    if (syncProvider && !enabledProviders.some((provider) => provider.id === syncProvider)) {
      setSyncProvider(enabledProviders[0]?.id ?? '');
    }
  }, [syncOpen, syncProvider, enabledProviders]);

  /** Opens the picker on an enabled provider instead of a stale/deleted id. */
  const openSync = (): void => {
    setSyncProvider((current) => {
      if (current && enabledProviders.some((provider) => provider.id === current)) return current;
      return enabledProviders[0]?.id ?? '';
    });
    setSyncOpen(true);
  };

  const syncHint =
    enabledProviders.length === 0
      ? 'Add or enable a provider first — sync needs a reachable upstream.'
      : syncProvider
        ? `This run targets ${providerOptions.find((provider) => provider.id === syncProvider)?.name ?? syncProvider}.`
        : `Automatic: every enabled provider (${enabledProviders.map((provider) => provider.name).join(', ')}).`;

  const toggleSelection = (id: string): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const togglePageSelection = (): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (allPageSelected) pageRows.forEach((model) => next.delete(model.id));
      else pageRows.forEach((model) => next.add(model.id));
      return next;
    });
  };

  const openCreate = (): void => {
    setEditingId(null);
    setForm({ ...EMPTY_FORM, input: [...EMPTY_FORM.input], output: [...EMPTY_FORM.output], efforts: [] });
    setErrors({});
  };

  const openEdit = (model: ModelRow): void => {
    setEditingId(model.id);
    setForm(formFromModel(model));
    setErrors({});
  };

  const closeForm = (): void => {
    setForm(null);
    setEditingId(null);
    setErrors({});
  };

  const buildPayload = (draft: ModelForm): ModelPatch => {
    const capabilities = {
      tools: draft.tools,
      temperature: draft.temperature,
      input: draft.input.length > 0 ? draft.input : ['text'],
      output: draft.output.length > 0 ? draft.output : ['text'],
    };
    const reasoning = {
      supported: draft.reasoningSupported,
      efforts: draft.reasoningSupported ? draft.efforts : [],
      defaultEffort:
        draft.reasoningSupported && draft.defaultEffort && draft.efforts.includes(draft.defaultEffort)
          ? draft.defaultEffort
          : null,
    };
    return {
      name: draft.name.trim() || draft.id.trim(),
      contextLength: draft.contextLength.trim() ? Number(draft.contextLength) : null,
      maxOutputTokens: draft.maxOutputTokens.trim() ? Number(draft.maxOutputTokens) : null,
      capabilities,
      reasoning,
      enabled: draft.enabled,
    };
  };

  const save = async (): Promise<void> => {
    // WEB-4: two clicks (or click + Enter) in one render tick must not both POST/PATCH.
    if (savingRef.current) return;
    if (!form) return;
    const next: Record<string, string> = {};
    if (!editingId && !form.id.trim()) next.id = 'Model id is required, e.g. opencode/flint-40b-free';
    if (form.contextLength.trim() && !Number.isFinite(Number(form.contextLength))) next.contextLength = 'Must be a number.';
    if (form.maxOutputTokens.trim() && !Number.isFinite(Number(form.maxOutputTokens))) next.maxOutputTokens = 'Must be a number.';
    if (form.reasoningSupported && form.efforts.length === 0) next.efforts = 'Pick at least one reasoning effort or disable reasoning.';
    if (form.reasoningSupported && form.defaultEffort && !form.efforts.includes(form.defaultEffort)) {
      next.defaultEffort = 'Pick a default effort from the supported list, or leave it on the provider default.';
    }
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    savingRef.current = true;
    setSaving(true);
    try {
      if (editingId) {
        await api.models.update(editingId, buildPayload(form));
        toast.success('Model updated', form.id);
      } else {
        await api.models.create({ id: form.id.trim(), ...buildPayload(form) });
        toast.success('Model added', form.id);
      }
      closeForm();
      resource.refresh();
      refreshReadiness();
    } catch (cause) {
      toast.error('Save failed', extractErrorMessage(cause));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const sync = async (): Promise<void> => {
    setSyncing(true);
    try {
      const result = await api.models.sync(syncProvider || undefined);
      setSyncOpen(false);
      resource.refresh();
      refreshReadiness();
      toast.success(
        'Model catalog synced',
        `${formatNumber(result.added)} added · ${formatNumber(result.updated)} updated · ${formatNumber(result.removed)} removed`,
      );
    } catch (cause) {
      toast.error('Sync failed', extractErrorMessage(cause));
    } finally {
      setSyncing(false);
    }
  };

  const runBulk = async (action: 'enable' | 'disable' | 'delete'): Promise<void> => {
    const ids = [...selected];
    if (ids.length === 0) return;
    setBulkBusy(true);
    try {
      const result = await api.models.bulk(action, ids);
      toast.success(`Bulk ${action} complete`, `${formatNumber(result.updated)} models updated.`);
      setSelected(new Set());
      setBulkPending(null);
      resource.refresh();
      refreshReadiness();
    } catch (cause) {
      toast.error('Bulk action failed', extractErrorMessage(cause));
    } finally {
      setBulkBusy(false);
    }
  };

  const removeOne = async (): Promise<void> => {
    if (!deleteTarget) return;
    setBulkBusy(true);
    try {
      await api.models.remove(deleteTarget.id);
      toast.success('Model deleted', deleteTarget.id);
      setDeleteTarget(null);
      resource.refresh();
      refreshReadiness();
    } catch (cause) {
      toast.error('Delete failed', extractErrorMessage(cause));
    } finally {
      setBulkBusy(false);
    }
  };

  const toggleEnabled = async (model: ModelRow, enabled: boolean): Promise<void> => {
    if (enabledPending.has(model.id)) return;
    setEnabledPending((current) => new Set(current).add(model.id));
    // WEB-1: optimistic state is an override, not a mutation of the polled payload.
    setEnabledOverrides((current) => ({ ...current, [model.id]: enabled }));
    try {
      await api.models.update(model.id, { enabled });
      refreshReadiness();
    } catch (cause) {
      toast.error('Update failed', extractErrorMessage(cause));
      resource.refresh();
    } finally {
      setEnabledPending((current) => {
        const next = new Set(current);
        next.delete(model.id);
        return next;
      });
      setEnabledOverrides((current) => {
        const next = { ...current };
        delete next[model.id];
        return next;
      });
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Catalog"
        title="Models"
        description="Models exposed on /v1/models. Sync from a provider or add manual rows; only enabled models are routable."
        actions={
          <>
            <IconButton
              label="Refresh models"
              icon={<RefreshCw className={`h-4 w-4 ${resource.refreshing ? 'spin' : ''}`} />}
              onClick={resource.refresh}
            />
            <Button variant="secondary" icon={<Zap className="h-4 w-4" aria-hidden />} onClick={openSync}>
              Sync models
            </Button>
            <Button variant="primary" icon={<Plus className="h-4 w-4" aria-hidden />} onClick={openCreate}>
              Add model
            </Button>
          </>
        }
      />

      <SetupBanner />

      {resource.error ? <ErrorNote className="mb-4" message={resource.error.message} onRetry={resource.refresh} /> : null}

      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <div className="panel p-4">
          <p className="text-[11px] font-medium uppercase tracking-[0.12em] t-subtle">Catalog size</p>
          <p className="mt-1.5 text-[22px] font-semibold tracking-[-0.03em] t-fg num">{formatNumber(models.length)}</p>
        </div>
        <div className="panel p-4">
          <p className="text-[11px] font-medium uppercase tracking-[0.12em] t-subtle">Enabled</p>
          <p className="mt-1.5 text-[22px] font-semibold tracking-[-0.03em] num" style={{ color: 'var(--ok)' }}>
            {formatNumber(enabledCount)}
          </p>
        </div>
        <div className="panel p-4">
          <p className="text-[11px] font-medium uppercase tracking-[0.12em] t-subtle">Last sync</p>
          <p className="mt-1.5 text-[15px] font-medium t-fg num">
            {resource.data?.syncedAt ? formatRelative(resource.data.syncedAt) : 'never'}
          </p>
          <p className="hint mt-0.5 truncate">
            {providerOptions.find((provider) => provider.id === resource.data?.syncProviderId)?.name ??
              resource.data?.syncProviderId ??
              'no provider synced yet'}
          </p>
        </div>
      </div>

      <SectionCard
        title="Model catalog"
        description={`${filtered.length} of ${models.length} models`}
        icon={<Boxes className="h-4 w-4" aria-hidden />}
        bodyClassName="p-0"
        action={
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: 'var(--fg-subtle)' }} aria-hidden />
              <TextInput
                className="!w-52 !pl-8"
                placeholder="Search models…"
                value={search}
                aria-label="Search models"
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
              />
            </div>
            <SegmentedControl
              options={[
                { value: 'all', label: 'All' },
                { value: 'enabled', label: 'Enabled' },
                { value: 'disabled', label: 'Disabled' },
              ]}
              value={enabledFilter}
              onChange={(value) => {
                setEnabledFilter(value);
                setPage(1);
              }}
              ariaLabel="Enabled filter"
            />
            <SegmentedControl
              options={[
                { value: 'all', label: 'Any source' },
                { value: 'sync', label: 'Synced' },
                { value: 'manual', label: 'Manual' },
              ]}
              value={sourceFilter}
              onChange={(value) => {
                setSourceFilter(value);
                setPage(1);
              }}
              ariaLabel="Source filter"
            />
          </div>
        }
      >
        {selected.size > 0 ? (
          <div
            className="flex flex-wrap items-center gap-2 px-4 py-2.5"
            style={{ borderBottom: '1px solid var(--border)', background: 'var(--accent-soft)' }}
          >
            <Pill tone="accent" className="num">
              {selected.size} selected on this page
            </Pill>
            <Button size="sm" variant="secondary" onClick={() => setBulkPending('enable')}>
              Enable
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setBulkPending('disable')}>
              Disable
            </Button>
            <Button size="sm" variant="danger" icon={<Trash2 className="h-3.5 w-3.5" aria-hidden />} onClick={() => setBulkPending('delete')}>
              Delete
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              Clear
            </Button>
          </div>
        ) : null}

        {resource.loading ? (
          <SkeletonTable rows={8} cols={6} />
        ) : pageRows.length === 0 ? (
          <EmptyState
            icon={<Cpu className="h-5 w-5" aria-hidden />}
            title={models.length === 0 ? 'No models in the catalog' : 'No models match your filters'}
            description={
              models.length === 0
                ? 'Sync from a provider to import its model list, or add a model manually with its capabilities.'
                : 'Adjust the search or filters to see more models.'
            }
            action={
              models.length === 0 ? (
                <Button variant="primary" icon={<Zap className="h-4 w-4" aria-hidden />} onClick={openSync}>
                  Sync models
                </Button>
              ) : null
            }
          />
        ) : (
          <>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th className="w-10">
                      <Checkbox
                        checked={allPageSelected}
                        indeterminate={!allPageSelected && somePageSelected}
                        onChange={togglePageSelection}
                        ariaLabel="Select all models on this page"
                      />
                    </th>
                    <th>Model</th>
                    <th>Provider</th>
                    <th>Context</th>
                    <th>Capabilities</th>
                    <th>Reasoning</th>
                    <th>Source</th>
                    <th className="text-right">Enabled</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((model, index) => {
                    const enabled = enabledOverrides[model.id] ?? model.enabled;
                    return (
                    <tr key={model.id} data-selected={selected.has(model.id)} className="enter" style={{ ['--i' as string]: index % 8 } as CSSProperties}>
                      <td>
                        <Checkbox checked={selected.has(model.id)} onChange={() => toggleSelection(model.id)} ariaLabel={`Select ${model.id}`} />
                      </td>
                      <td>
                        <div className="flex min-w-0 flex-col">
                          <span className="truncate text-[12.5px] font-medium t-fg">{model.name}</span>
                          <CopyableId value={model.id} truncateAt={28} className="t-subtle" />
                        </div>
                      </td>
                      <td className="t-muted">{model.providerId ?? '—'}</td>
                      <td className="num t-muted">{model.contextLength ? formatCompact(model.contextLength) : '—'}</td>
                      <td>
                        <div className="flex flex-wrap gap-1">
                          {model.capabilities.tools ? <Pill tone="neutral">tools</Pill> : null}
                          {model.capabilities.input.map((modality) => (
                            <Pill key={`in-${modality}`} tone="neutral">
                              in:{modality}
                            </Pill>
                          ))}
                        </div>
                      </td>
                      <td>
                        {model.reasoning.supported ? (
                          <Pill tone="accent">
                            <Sparkles className="h-3 w-3" aria-hidden />
                            {model.reasoning.efforts.join(' · ') || 'yes'}
                          </Pill>
                        ) : (
                          <span className="text-[11.5px] t-subtle">—</span>
                        )}
                      </td>
                      <td>
                        <SourcePill source={model.source} />
                      </td>
                      <td className="text-right">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={enabled}
                          aria-busy={enabledPending.has(model.id) || undefined}
                          aria-label={`${enabled ? 'Disable' : 'Enable'} ${model.id}`}
                          disabled={enabledPending.has(model.id)}
                          onClick={() => void toggleEnabled(model, !enabled)}
                          className="relative inline-flex h-[1.2rem] w-[2.1rem] items-center rounded-full border align-middle transition-colors disabled:cursor-wait disabled:opacity-60"
                          style={{
                            background: enabled ? 'var(--accent)' : 'var(--panel-2)',
                            borderColor: enabled ? 'var(--accent)' : 'var(--border-strong)',
                          }}
                        >
                          <span
                            className="absolute h-[0.85rem] w-[0.85rem] rounded-full transition-all"
                            style={{
                              left: enabled ? 'calc(100% - 0.98rem)' : '0.13rem',
                              background: enabled ? 'var(--accent-fg)' : 'var(--fg-subtle)',
                            }}
                          />
                        </button>
                      </td>
                      <td>
                        <div className="row-actions flex items-center justify-end gap-1">
                          <IconButton label="Edit model" size="sm" icon={<Pencil className="h-3.5 w-3.5" />} onClick={() => openEdit(model)} />
                          <IconButton label="Delete model" size="sm" icon={<Trash2 className="h-3.5 w-3.5" />} onClick={() => setDeleteTarget(model)} />
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3" style={{ borderTop: '1px solid var(--border)' }}>
              <Pagination
                page={safePage}
                pageSize={pageSize}
                total={filtered.length}
                onPageChange={setPage}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setPage(1);
                }}
              />
            </div>
          </>
        )}
      </SectionCard>

      <Modal
        open={form !== null}
        onClose={closeForm}
        title={editingId ? 'Edit model' : 'Add model manually'}
        description="Manual rows are never removed by catalog sync. Capabilities and reasoning metadata are surfaced on GET /v1/models."
        size="lg"
        busy={saving}
        footer={
          <>
            <Button variant="ghost" onClick={closeForm} disabled={saving}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void save()} loading={saving}>
              {editingId ? 'Save changes' : 'Add model'}
            </Button>
          </>
        }
      >
        {form ? (
          <div className="space-y-4">
            <div className="grid gap-3.5 sm:grid-cols-2">
              <Field
                label="Model id"
                htmlFor="model-id"
                required={!editingId}
                error={errors.id}
                hint={editingId ? 'Model ids are immutable.' : 'Exactly as clients send it in “model”.'}
              >
                <TextInput
                  id="model-id"
                  value={form.id}
                  disabled={Boolean(editingId)}
                  mono
                  autoFocus={!editingId}
                  placeholder="opencode/flint-40b-free"
                  invalid={Boolean(errors.id)}
                  onChange={(event) => setForm({ ...form, id: event.target.value })}
                />
              </Field>
              <Field label="Display name" htmlFor="model-name">
                <TextInput
                  id="model-name"
                  value={form.name}
                  placeholder="Flint 40B Free"
                  onChange={(event) => setForm({ ...form, name: event.target.value })}
                />
              </Field>
              <Field label="Context length" htmlFor="model-context" error={errors.contextLength} hint="Tokens, e.g. 262144">
                <TextInput
                  id="model-context"
                  value={form.contextLength}
                  inputMode="numeric"
                  className="num"
                  invalid={Boolean(errors.contextLength)}
                  onChange={(event) => setForm({ ...form, contextLength: event.target.value })}
                />
              </Field>
              <Field label="Max output tokens" htmlFor="model-output" error={errors.maxOutputTokens} hint="Tokens, e.g. 65536">
                <TextInput
                  id="model-output"
                  value={form.maxOutputTokens}
                  inputMode="numeric"
                  className="num"
                  invalid={Boolean(errors.maxOutputTokens)}
                  onChange={(event) => setForm({ ...form, maxOutputTokens: event.target.value })}
                />
              </Field>
            </div>

            <div className="panel-flat p-3.5">
              <p className="label !mb-2.5">Capabilities</p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Switch
                  checked={form.tools}
                  onChange={(next) => setForm({ ...form, tools: next })}
                  label="Tool calling"
                  description="Function / tool calls allowed"
                />
                <Switch
                  checked={form.temperature}
                  onChange={(next) => setForm({ ...form, temperature: next })}
                  label="Temperature"
                  description="Sampling temperature supported"
                />
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <div>
                  <p className="text-[11.5px] font-medium t-muted">Input modalities</p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {IO_MODALITIES.map((modality) => {
                      const active = form.input.includes(modality);
                      return (
                        <button
                          key={`input-${modality}`}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setForm({ ...form, input: toggleValue(form.input, modality) })}
                          className={`pill cursor-pointer ${active ? 'pill-accent' : ''}`}
                        >
                          {active ? <Check className="h-3 w-3" aria-hidden /> : null}
                          {modality}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <p className="text-[11.5px] font-medium t-muted">Output modalities</p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {IO_MODALITIES.map((modality) => {
                      const active = form.output.includes(modality);
                      return (
                        <button
                          key={`output-${modality}`}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setForm({ ...form, output: toggleValue(form.output, modality) })}
                          className={`pill cursor-pointer ${active ? 'pill-accent' : ''}`}
                        >
                          {active ? <Check className="h-3 w-3" aria-hidden /> : null}
                          {modality}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>

            <div className="panel-flat p-3.5">
              <Switch
                checked={form.reasoningSupported}
                onChange={(next) =>
                  setForm({ ...form, reasoningSupported: next, defaultEffort: next ? form.defaultEffort : '' })
                }
                label="Reasoning model"
                description="Expose reasoning metadata and accept effort hints"
              />
              {form.reasoningSupported ? (
                <div className="mt-3">
                  <p className="text-[11.5px] font-medium t-muted">Supported efforts</p>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {EFFORT_LEVELS.map((effort) => {
                      const active = form.efforts.includes(effort);
                      return (
                        <button
                          key={effort}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setForm(withEfforts(form, toggleValue(form.efforts, effort)))}
                          className={`pill cursor-pointer ${active ? 'pill-accent' : ''}`}
                        >
                          {active ? <Check className="h-3 w-3" aria-hidden /> : null}
                          {effort}
                        </button>
                      );
                    })}
                  </div>
                  {errors.efforts ? <p className="field-error mt-1.5">{errors.efforts}</p> : null}
                  <div className="mt-3">
                    <Field
                      label="Default effort"
                      htmlFor="model-default-effort"
                      error={errors.defaultEffort}
                      hint="Optional — leaves the provider default when unset."
                    >
                      <Select
                        id="model-default-effort"
                        value={form.defaultEffort}
                        onChange={(event) => setForm({ ...form, defaultEffort: event.target.value })}
                      >
                        <option value="">Provider default</option>
                        {form.efforts.map((effort) => (
                          <option key={effort} value={effort}>
                            {titleCase(effort)}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  </div>
                </div>
              ) : null}
            </div>

            <Switch
              checked={form.enabled}
              onChange={(next) => setForm({ ...form, enabled: next })}
              label="Enabled"
              description="Only enabled models are routable and listed on /v1/models."
            />
          </div>
        ) : null}
      </Modal>

      <Modal
        open={syncOpen}
        onClose={() => setSyncOpen(false)}
        title="Sync model catalog"
        description="Fetches GET {baseUrl}/models from the selected provider, upserts rows and removes stale synced models."
        size="sm"
        busy={syncing}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSyncOpen(false)} disabled={syncing}>
              Cancel
            </Button>
            <Button
              variant="primary"
              icon={<Zap className="h-4 w-4" aria-hidden />}
              onClick={() => void sync()}
              loading={syncing}
              disabled={enabledProviders.length === 0}
            >
              Sync now
            </Button>
          </>
        }
      >
        <Field label="Provider" htmlFor="sync-provider" hint={syncHint}>
          <Select
            id="sync-provider"
            value={syncProvider}
            onChange={(event) => setSyncProvider(event.target.value)}
            disabled={enabledProviders.length === 0}
          >
            <option value="">All enabled providers</option>
            {enabledProviders.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name} ({provider.id})
              </option>
            ))}
          </Select>
        </Field>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        title="Delete this model?"
        message={
          <>
            <strong className="t-fg">{deleteTarget?.id}</strong> will be removed from the catalog and immediately stop routing.
          </>
        }
        confirmLabel="Delete model"
        loading={bulkBusy}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => void removeOne()}
      />

      <ConfirmDialog
        open={bulkPending !== null}
        title={bulkPending === 'delete' ? `Delete ${selected.size} models?` : `${bulkPending === 'enable' ? 'Enable' : 'Disable'} ${selected.size} models?`}
        message={
          bulkPending === 'delete'
            ? 'Selected models will be removed from the catalog. Synced models will come back on the next sync unless they disappear upstream.'
            : 'Selected models will change enabled state right away.'
        }
        confirmLabel={bulkPending === 'delete' ? 'Delete models' : 'Apply'}
        tone={bulkPending === 'delete' ? 'danger' : 'default'}
        loading={bulkBusy}
        onCancel={() => setBulkPending(null)}
        onConfirm={() => {
          if (bulkPending) void runBulk(bulkPending);
        }}
      />
    </div>
  );
}