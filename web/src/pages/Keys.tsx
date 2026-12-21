import { useMemo, useRef, useState, type ReactNode } from 'react';
import { KeyRound, Pencil, Plus, RefreshCw, RotateCcw, ShieldOff, Trash2, TriangleAlert } from 'lucide-react';
import { PageHeader, SectionCard, StatTile } from '../components/ui/Card';
import { Button, IconButton } from '../components/ui/Button';
import { EnabledPill, Pill } from '../components/ui/Badge';
import { CopyButton, CopyableId, TablePagination } from '../components/ui/misc';
import { EmptyState, ErrorNote, SkeletonTable } from '../components/ui/Feedback';
import { ConfirmDialog, Modal } from '../components/ui/Modal';
import { Field, SearchInput, TextArea, TextInput } from '../components/ui/Input';
import { SetupBanner } from '../components/SetupBanner';
import { useToast } from '../components/ui/Toast';
import { api, extractErrorMessage } from '../lib/api';
import { useDocumentTitle, useResource, useNow } from '../lib/hooks';
import { formatDateTime, formatNumber, formatRelative } from '../lib/format';
import { clientPage, paginationPageCount } from '../lib/pagination.js';
import { finishAction, startAction } from '../lib/action-busy.js';
import { keyEditPatch, keyStatus } from '../lib/key-edit.js';
import { dateTimeLocalValue, limitsFromFields, modelsToText } from '../lib/key-form.js';
import type { ApiKey } from '../lib/types';

type PendingAction =
  | { kind: 'revoke'; key: ApiKey }
  | { kind: 'rotate'; key: ApiKey }
  | { kind: 'delete'; key: ApiKey }
  | null;

/**
 * The three limit/identity fields of the **edit** modal. Defined in this file because
 * `tests/web/a11y.test.ts` pins the `error`/`invalid` wiring to `pages/Keys.tsx`.
 *
 * The create modal keeps its own inline block: the suite pins four error-slot literals that
 * a single parameterised copy cannot reproduce verbatim — the create spelling
 * (`error={rateLimitError}` / `error={modelsError}`) and the edit spelling
 * (`error={editRateLimitError}` / `error={editModelsError}`) would both have to survive in
 * one component, and the create block is the only place the former pair can live.
 */
function KeyFieldsForm({
  nameId,
  rateLimitId,
  modelsId,
  name,
  rateLimit,
  models,
  expiresAt,
  editNameError,
  editRateLimitError,
  editModelsError,
  editExpiresAtError,
  onNameChange,
  onRateLimitChange,
  onModelsChange,
  onExpiresAtChange,
}: {
  nameId: string;
  rateLimitId: string;
  modelsId: string;
  name: string;
  rateLimit: string;
  models: string;
  expiresAt: string;
  editNameError: string | null;
  editRateLimitError: string | null;
  editModelsError: string | null;
  editExpiresAtError: string | null;
  onNameChange: (value: string) => void;
  onRateLimitChange: (value: string) => void;
  onModelsChange: (value: string) => void;
  onExpiresAtChange: (value: string) => void;
}): ReactNode {
  return (
    <div className="space-y-4">
      <Field label="Key name" htmlFor={nameId} required error={editNameError}>
        <TextInput
          id={nameId}
          value={name}
          autoFocus
          invalid={Boolean(editNameError)}
          onChange={(event) => onNameChange(event.target.value)}
        />
      </Field>
      <Field
        label="Request limit"
        htmlFor={rateLimitId}
        error={editRateLimitError}
        hint="Requests per minute for this key. Leave empty for unlimited."
      >
        <TextInput
          id={rateLimitId}
          inputMode="numeric"
          mono
          value={rateLimit}
          placeholder="0"
          invalid={Boolean(editRateLimitError)}
          onChange={(event) => onRateLimitChange(event.target.value)}
        />
      </Field>
      <Field
        label="Model allowlist"
        htmlFor={modelsId}
        error={editModelsError}
        hint="One exact model id per line. Leave empty to allow every model."
      >
        <TextArea
          id={modelsId}
          rows={4}
          mono
          value={models}
          placeholder={'opencode/flint-40b-free\nopencode/hy4-flash-free'}
          invalid={Boolean(editModelsError)}
          onChange={(event) => onModelsChange(event.target.value)}
        />
      </Field>
      <Field
        label="Expires"
        htmlFor={`${nameId}-expires`}
        error={editExpiresAtError}
        hint="Optional. Leave empty for a key that never expires."
      >
        <TextInput
          id={`${nameId}-expires`}
          type="datetime-local"
          value={expiresAt}
          invalid={Boolean(editExpiresAtError)}
          onChange={(event) => onExpiresAtChange(event.target.value)}
        />
      </Field>
    </div>
  );
}

export function KeysPage(): ReactNode {
  useDocumentTitle('API Keys · OpenCode Router');
  const toast = useToast();
  const now = useNow(30_000);
  const resource = useResource((signal) => api.keys.list(signal), []);

  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newRateLimit, setNewRateLimit] = useState('');
  const [newModels, setNewModels] = useState('');
  const [newExpiresAt, setNewExpiresAt] = useState('');
  // C-08: one error slot per field. A shared slot made a rejected rate limit mark all three
  // inputs invalid and describe them all with the same message node.
  const [nameError, setNameError] = useState<string | null>(null);
  const [rateLimitError, setRateLimitError] = useState<string | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [expiresAtError, setExpiresAtError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [freshKey, setFreshKey] = useState<{ plaintext: string; key: ApiKey; rotated: boolean } | null>(null);
  const [editing, setEditing] = useState<ApiKey | null>(null);
  const [editName, setEditName] = useState('');
  const [editRateLimit, setEditRateLimit] = useState('');
  const [editModels, setEditModels] = useState('');
  const [editExpiresAt, setEditExpiresAt] = useState('');
  // C-08: the edit modal has its own slots so the create form's errors never leak into it.
  const [editNameError, setEditNameError] = useState<string | null>(null);
  const [editRateLimitError, setEditRateLimitError] = useState<string | null>(null);
  const [editModelsError, setEditModelsError] = useState<string | null>(null);
  const [editExpiresAtError, setEditExpiresAtError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [pending, setPending] = useState<PendingAction>(null);
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const busyKeysRef = useRef<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  // W11: the confirm dialog has its own in-flight flag. Reusing `busyId` (also set by the
  // enable/disable toggle) could open it already busy, blocking Escape and the close button.
  const [confirmBusy, setConfirmBusy] = useState(false);
  /** WEB-4: in-flight ref so a same-tick double submit cannot create two keys. */
  const creatingRef = useRef(false);

  const keys = resource.data?.keys ?? [];
  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return keys;
    return keys.filter(
      (key) =>
        key.name.toLowerCase().includes(query) ||
        key.prefix.toLowerCase().includes(query) ||
        key.id.toLowerCase().includes(query),
    );
  }, [keys, search]);

  const totalPages = paginationPageCount(filtered.length, pageSize);
  const safePage = Math.min(page, totalPages);
  const pageRows = clientPage(filtered, page, pageSize);
  const pageAllSelected = pageRows.length > 0 && pageRows.every((key) => selectedIds.has(key.id));
  const toggleSelected = (id: string): void => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const runBulk = async (action: 'enable' | 'disable' | 'delete'): Promise<void> => {
    if (bulkBusy || selectedIds.size === 0) return;
    if (action === 'delete' && !window.confirm(`Delete ${selectedIds.size} selected key(s)? This cannot be undone.`)) return;
    setBulkBusy(true);
    try {
      for (const id of selectedIds) {
        if (action === 'delete') await api.keys.remove(id);
        else await api.keys.update(id, { enabled: action === 'enable' });
      }
      toast.success('Bulk update complete', `${selectedIds.size} key(s)`);
      setSelectedIds(new Set());
      resource.refresh();
    } catch (cause) {
      toast.error('Bulk action failed', extractErrorMessage(cause));
    } finally {
      setBulkBusy(false);
    }
  };
  const activeCount = keys.filter(
    (key) => key.enabled && !key.revokedAt && (key.expiresAt === null || key.expiresAt > now),
  ).length;

  const create = async (): Promise<void> => {
    // WEB-4: guard against two dispatches in the same render tick (double click / Enter).
    if (creatingRef.current) return;
    const name = newName.trim();
    if (!name) {
      setNameError('Give the key a name so you can identify it later.');
      return;
    }
    const parsed = limitsFromFields(newRateLimit, newModels, newExpiresAt);
    setRateLimitError(parsed.errors.rateLimit ?? null);
    setModelsError(parsed.errors.allowedModels ?? null);
    setExpiresAtError(parsed.errors.expiresAt ?? null);
    if (parsed.errors.rateLimit || parsed.errors.allowedModels || parsed.errors.expiresAt) return;
    creatingRef.current = true;
    setCreating(true);
    try {
      const created = await api.keys.create(name, parsed.limits);
      setFreshKey({ plaintext: created.plaintext, key: created.key, rotated: false });
      setCreateOpen(false);
      setNewName('');
      setNewRateLimit('');
      setNewModels('');
      setNewExpiresAt('');
      setNameError(null);
      setRateLimitError(null);
      setModelsError(null);
      setExpiresAtError(null);
      resource.refresh();
      toast.success('API key created', 'Copy the plaintext key now — it is shown only once.');
    } catch (cause) {
      toast.error('Could not create key', extractErrorMessage(cause));
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  const openCreate = (): void => {
    setNewName('');
    setNewRateLimit('');
    setNewModels('');
    setNewExpiresAt('');
    setNameError(null);
    setRateLimitError(null);
    setModelsError(null);
    setExpiresAtError(null);
    setCreateOpen(true);
  };

  const openEdit = (key: ApiKey): void => {
    setEditing(key);
    setEditName(key.name);
    // `0` and an empty list are the "unlimited / all models" sentinels; leave the inputs
    // blank for them so the form reads as "no restriction" instead of "0 requests".
    setEditRateLimit(key.rateLimitRpm > 0 ? String(key.rateLimitRpm) : '');
    setEditModels(modelsToText(key.allowedModels));
    setEditExpiresAt(dateTimeLocalValue(key.expiresAt));
    setEditNameError(null);
    setEditRateLimitError(null);
    setEditModelsError(null);
    setEditExpiresAtError(null);
  };

  const toggleEnabled = async (key: ApiKey): Promise<void> => {
    const nextBusy = startAction(busyKeysRef.current, key.id);
    if (nextBusy === null) return;
    busyKeysRef.current = nextBusy;
    setBusyKeys(nextBusy);
    try {
      await api.keys.update(key.id, { enabled: !key.enabled });
      resource.refresh();
      toast.success(key.enabled ? 'Key disabled' : 'Key enabled', key.name);
    } catch (cause) {
      toast.error('Update failed', extractErrorMessage(cause));
    } finally {
      const done = finishAction(busyKeysRef.current, key.id);
      busyKeysRef.current = done;
      setBusyKeys(done);
    }
  };

  const saveEdit = async (): Promise<void> => {
    if (!editing) return;
    const name = editName.trim();
    if (!name) {
      setEditNameError('Give the key a name so you can identify it later.');
      return;
    }
    setEditNameError(null);
    const parsed = keyEditPatch(editing, {
      name,
      rateLimit: editRateLimit,
      models: editModels,
      expiresAt: editExpiresAt,
    });
    if ('errors' in parsed) {
      setEditNameError(parsed.errors.name ?? null);
      setEditRateLimitError(parsed.errors.rateLimit ?? null);
      setEditModelsError(parsed.errors.allowedModels ?? null);
      setEditExpiresAtError(parsed.errors.expiresAt ?? null);
      return;
    }
    setSavingEdit(true);
    try {
      await api.keys.update(editing.id, parsed.patch);
      setEditing(null);
      resource.refresh();
      toast.success('Key updated', name);
    } catch (cause) {
      toast.error('Update failed', extractErrorMessage(cause));
    } finally {
      setSavingEdit(false);
    }
  };

  const runPending = async (): Promise<void> => {
    if (!pending) return;
    setConfirmBusy(true);
    try {
      if (pending.kind === 'revoke') {
        await api.keys.revoke(pending.key.id);
        toast.warning('Key revoked', `${pending.key.name} can no longer authenticate.`);
      } else if (pending.kind === 'rotate') {
        // The new plaintext is returned exactly once: reuse the create modal so the
        // operator has the same copy affordance before it is lost.
        const rotated = await api.keys.rotate(pending.key.id);
        setPending(null);
        setFreshKey({ plaintext: rotated.plaintext, key: rotated.key, rotated: true });
        resource.refresh();
        return;
      } else {
        await api.keys.remove(pending.key.id);
        toast.success('Key deleted', pending.key.name);
      }
      setPending(null);
      resource.refresh();
    } catch (cause) {
      toast.error('Action failed', extractErrorMessage(cause));
    } finally {
      setConfirmBusy(false);
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Access"
        title="API Keys"
        description="Clients authenticate to /v1 with these keys. Plaintext is shown exactly once at creation — store it somewhere safe."
        actions={
          <>
            <IconButton
              label="Refresh keys"
              icon={<RefreshCw className={`h-4 w-4 ${resource.refreshing ? 'spin' : ''}`} />}
              onClick={resource.refresh}
            />
            <Button variant="primary" icon={<Plus className="h-4 w-4" aria-hidden />} onClick={openCreate}>
              Create key
            </Button>
          </>
        }
      />

      <SetupBanner />

      {resource.error ? <ErrorNote className="mb-4" message={resource.error.message} onRetry={resource.refresh} /> : null}

      <div className="mb-4 grid gap-3 sm:grid-cols-3">
        <StatTile label="Total keys" value={formatNumber(keys.length)} />
        <StatTile label="Active" value={formatNumber(activeCount)} tone="var(--ok)" />
        <StatTile
          label="Requests served"
          value={formatNumber(keys.reduce((sum, key) => sum + key.requestCount, 0))}
        />
      </div>

      <SectionCard
        title="Keys"
        description={`${filtered.length} of ${keys.length} shown`}
        icon={<KeyRound className="h-4 w-4" aria-hidden />}
        action={
          <SearchInput
            className="!w-56"
            placeholder="Search name, prefix, id…"
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setPage(1);
            }}
            aria-label="Search keys"
          />
        }
        bodyClassName="p-0"
      >
        {resource.loading ? (
          <SkeletonTable rows={4} cols={5} />
        ) : pageRows.length === 0 ? (
          <EmptyState
            icon={<KeyRound className="h-5 w-5" aria-hidden />}
            title={keys.length === 0 ? 'No gateway keys yet' : 'No keys match your search'}
            description={
              keys.length === 0
                ? 'Create a key, then send it as Authorization: Bearer <key> or x-api-key when calling /v1.'
                : 'Try a different name or prefix.'
            }
            action={
              keys.length === 0 ? (
                <Button variant="primary" icon={<Plus className="h-4 w-4" aria-hidden />} onClick={openCreate}>
                  Create key
                </Button>
              ) : null
            }
          />
        ) : (
          <>
            {selectedIds.size > 0 ? (
              <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2.5" style={{ borderColor: 'var(--border)' }}>
                <span className="text-[12px] t-muted">{selectedIds.size} selected</span>
                <Button size="sm" variant="secondary" disabled={bulkBusy} onClick={() => void runBulk('enable')}>
                  Enable
                </Button>
                <Button size="sm" variant="secondary" disabled={bulkBusy} onClick={() => void runBulk('disable')}>
                  Disable
                </Button>
                <Button size="sm" variant="danger" loading={bulkBusy} onClick={() => void runBulk('delete')}>
                  Delete
                </Button>
              </div>
            ) : null}
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>
                      <input
                        type="checkbox"
                        aria-label="Select all keys on this page"
                        checked={pageAllSelected}
                        onChange={() =>
                          setSelectedIds((current) => {
                            const next = new Set(current);
                            for (const key of pageRows) {
                              if (pageAllSelected) next.delete(key.id);
                              else next.add(key.id);
                            }
                            return next;
                          })
                        }
                      />
                    </th>
                    <th>Name</th>
                    <th>Key</th>
                    <th>Status</th>
                    <th>Rate limit</th>
                    <th>Expires</th>
                    <th>Models</th>
                    <th className="text-right">Requests</th>
                    <th>Last used</th>
                    <th>Created</th>
                    <th aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {pageRows.map((key) => {
                    const status = keyStatus(key, now);
                    const revoked = status === 'revoked';
                    const busy = busyKeys.has(key.id);
                    return (
                      <tr key={key.id}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`Select ${key.name}`}
                            checked={selectedIds.has(key.id)}
                            onChange={() => toggleSelected(key.id)}
                          />
                        </td>
                        <td>
                          <div className="flex min-w-0 flex-col">
                            <span className="truncate text-[12.5px] font-medium t-fg">{key.name}</span>
                            <CopyableId value={key.id} truncateAt={14} className="t-subtle" />
                          </div>
                        </td>
                        <td>
                          <span className="mono t-muted">
                            {key.prefix}…{key.suffix}
                          </span>
                        </td>
                        <td>
                          {status === 'revoked' ? (
                            <Pill tone="err">
                              <ShieldOff className="h-3 w-3" aria-hidden /> Revoked
                            </Pill>
                          ) : status === 'expired' ? (
                            <Pill tone="err">Expired</Pill>
                          ) : (
                            <EnabledPill enabled={key.enabled} onLabel="Active" offLabel="Disabled" />
                          )}
                        </td>
                        {/* C3: the per-key request budget; 0 means unlimited. */}
                        <td className="num t-fg">
                          {key.rateLimitRpm > 0 ? `${formatNumber(key.rateLimitRpm)}/min` : <span className="t-subtle">Unlimited</span>}
                          {key.dailyRequestLimit > 0 || key.dailyTokenLimit > 0 || key.monthlyTokenLimit > 0 ? (
                            <div className="mt-0.5 text-[10.5px] t-subtle">
                              {key.dailyRequestLimit > 0
                                ? `${formatNumber(key.usage?.day.requests ?? 0)}/${formatNumber(key.dailyRequestLimit)} req/day`
                                : null}
                              {key.dailyTokenLimit > 0
                                ? ` · ${formatNumber(key.usage?.day.tokens ?? 0)}/${formatNumber(key.dailyTokenLimit)} tok/day`
                                : null}
                              {key.monthlyTokenLimit > 0
                                ? ` · ${formatNumber(key.usage?.month.tokens ?? 0)}/${formatNumber(key.monthlyTokenLimit)} tok/mo`
                                : null}
                            </div>
                          ) : null}
                        </td>
                        <td className="num t-muted">
                          {key.expiresAt === null ? (
                            <span className="t-subtle">Never</span>
                          ) : key.expiresAt <= now ? (
                            <Pill tone="err">Expired</Pill>
                          ) : (
                            formatDateTime(key.expiresAt)
                          )}
                        </td>
                        {/* C3: an empty allowlist means every model. */}
                        <td className="t-muted">
                          {key.allowedModels.length === 0 ? (
                            <span className="t-subtle">All models</span>
                          ) : (
                            <span
                              className="block max-w-[18rem] truncate"
                              title={key.allowedModels.join('\n')}
                            >
                              {key.allowedModels.join(', ')}
                            </span>
                          )}
                        </td>
                        <td className="text-right num t-fg">{formatNumber(key.requestCount)}</td>
                        <td className="t-muted">{key.lastUsedAt ? formatRelative(key.lastUsedAt, now) : 'never'}</td>
                        <td className="t-muted">{formatRelative(key.createdAt, now)}</td>
                        <td>
                          <div className="row-actions flex items-center justify-end gap-1">
                            <IconButton
                              label={key.enabled ? 'Disable key' : 'Enable key'}
                              size="sm"
                              icon={key.enabled ? <ShieldOff className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
                              loading={busy}
                              disabled={revoked || confirmBusy}
                              onClick={() => void toggleEnabled(key)}
                            />
                            <IconButton
                              label="Edit key"
                              size="sm"
                              icon={<Pencil className="h-3.5 w-3.5" />}
                              disabled={confirmBusy}
                              onClick={() => openEdit(key)}
                            />
                            {!revoked ? (
                              <IconButton
                                label="Rotate key"
                                size="sm"
                                icon={<RefreshCw className="h-3.5 w-3.5" />}
                                disabled={confirmBusy}
                                onClick={() => setPending({ kind: 'rotate', key })}
                              />
                            ) : null}
                            {!revoked ? (
                              <IconButton
                                label="Revoke key"
                                size="sm"
                                icon={<TriangleAlert className="h-3.5 w-3.5" />}
                                disabled={confirmBusy}
                                onClick={() => setPending({ kind: 'revoke', key })}
                              />
                            ) : null}
                            <IconButton
                              label="Delete key"
                              size="sm"
                              variant="ghost"
                              icon={<Trash2 className="h-3.5 w-3.5" />}
                              disabled={confirmBusy}
                              onClick={() => setPending({ kind: 'delete', key })}
                            />
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <TablePagination
              page={safePage}
              pageSize={pageSize}
              total={filtered.length}
              onPageChange={setPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setPage(1);
              }}
            />
          </>
        )}
      </SectionCard>

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Create gateway key"
        description="The plaintext key is returned once by the admin API."
        size="md"
        busy={creating}
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)} disabled={creating}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void create()} loading={creating}>
              Create key
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field
            label="Key name"
            htmlFor="key-name"
            required
            error={nameError}
            hint="Used in logs and the last-used column, e.g. “production-app”."
          >
            <TextInput
              id="key-name"
              value={newName}
              autoFocus
              placeholder="production-app"
              invalid={Boolean(nameError)}
              onChange={(event) => {
                setNewName(event.target.value);
                setNameError(null);
              }}
            />
          </Field>
          <Field
            label="Request limit"
            htmlFor="key-rate-limit"
            error={rateLimitError}
            hint="Requests per minute for this key. Leave empty for unlimited."
          >
            <TextInput
              id="key-rate-limit"
              inputMode="numeric"
              mono
              value={newRateLimit}
              placeholder="0"
              invalid={Boolean(rateLimitError)}
              onChange={(event) => {
                setNewRateLimit(event.target.value);
                setRateLimitError(null);
              }}
            />
          </Field>
          <Field
            label="Model allowlist"
            htmlFor="key-models"
            error={modelsError}
            hint="One exact model id per line. Leave empty to allow every model."
          >
            <TextArea
              id="key-models"
              rows={4}
              mono
              value={newModels}
              placeholder={'opencode/flint-40b-free\nopencode/hy4-flash-free'}
              invalid={Boolean(modelsError)}
              onChange={(event) => {
                setNewModels(event.target.value);
                setModelsError(null);
              }}
            />
          </Field>
          <Field
            label="Expires"
            htmlFor="key-expires-at"
            error={expiresAtError}
            hint="Optional. Leave empty for a key that never expires."
          >
            <TextInput
              id="key-expires-at"
              type="datetime-local"
              value={newExpiresAt}
              invalid={Boolean(expiresAtError)}
              onChange={(event) => {
                setNewExpiresAt(event.target.value);
                setExpiresAtError(null);
              }}
            />
          </Field>
        </div>
      </Modal>

      <Modal
        open={freshKey !== null}
        onClose={() => setFreshKey(null)}
        title={freshKey?.rotated ? 'Key rotated — copy the new key' : 'Copy your new key now'}
        description={
          freshKey?.rotated
            ? 'The previous secret stopped working immediately. This is the only time the admin API returns the new plaintext value.'
            : 'This is the only time the admin API returns the plaintext value.'
        }
        size="sm"
        // W2: the plaintext exists nowhere else, so Escape/backdrop/X must not be able to
        // destroy it — the explicit acknowledgement below is the only way out.
        busy={freshKey !== null}
        footer={
          <Button variant="primary" onClick={() => setFreshKey(null)}>
            I copied it
          </Button>
        }
      >
        {freshKey ? (
          <div className="space-y-3">
            <div className="flex items-start gap-2.5 rounded-xl border px-3.5 py-3" style={{ borderColor: 'var(--warn-border)', background: 'var(--warn-bg)' }}>
              <TriangleAlert className="mt-0.5 h-4 w-4 flex-none" style={{ color: 'var(--warn)' }} aria-hidden />
              <p className="text-[12.5px] t-muted">
                Store this key in your secret manager. Only a SHA-256 hash and the prefix/suffix are kept by the router.
              </p>
            </div>
            <div className="code-block">{freshKey.plaintext}</div>
            <div className="flex items-center gap-2">
              <CopyButton value={freshKey.plaintext} label="Copy key" size="md" />
              <span className="hint">
                Use <code className="mono">Authorization: Bearer</code> or <code className="mono">x-api-key</code>.
              </span>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={editing !== null}
        onClose={() => setEditing(null)}
        title="Edit key"
        size="md"
        busy={savingEdit}
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)} disabled={savingEdit}>
              Cancel
            </Button>
            <Button variant="primary" onClick={() => void saveEdit()} loading={savingEdit}>
              Save
            </Button>
          </>
        }
      >
        <KeyFieldsForm
          nameId="key-rename"
          rateLimitId="key-edit-rate-limit"
          modelsId="key-edit-models"
          name={editName}
          rateLimit={editRateLimit}
          models={editModels}
          expiresAt={editExpiresAt}
          editNameError={editNameError}
          editRateLimitError={editRateLimitError}
          editModelsError={editModelsError}
          editExpiresAtError={editExpiresAtError}
          onNameChange={(value) => {
            setEditName(value);
            setEditNameError(null);
          }}
          onRateLimitChange={(value) => {
            setEditRateLimit(value);
            setEditRateLimitError(null);
          }}
          onModelsChange={(value) => {
            setEditModels(value);
            setEditModelsError(null);
          }}
          onExpiresAtChange={(value) => {
            setEditExpiresAt(value);
            setEditExpiresAtError(null);
          }}
        />
      </Modal>

      <ConfirmDialog
        open={pending !== null}
        title={
          pending?.kind === 'revoke'
            ? 'Revoke this key?'
            : pending?.kind === 'rotate'
              ? 'Rotate this key?'
              : 'Delete this key?'
        }
        message={
          pending?.kind === 'revoke' ? (
            <>
              <strong className="t-fg">{pending.key.name}</strong> will stop authenticating immediately. Existing logs keep
              referencing it.
            </>
          ) : pending?.kind === 'rotate' ? (
            <>
              <strong className="t-fg">{pending?.key.name}</strong> gets a new secret immediately: the current key stops
              authenticating right away, so every client using it must be updated. The key id, name and request history are
              kept.
            </>
          ) : (
            <>
              <strong className="t-fg">{pending?.key.name}</strong> will be permanently removed from the database. This cannot
              be undone — revoke instead if you only want to disable it.
            </>
          )
        }
        confirmLabel={pending?.kind === 'revoke' ? 'Revoke key' : pending?.kind === 'rotate' ? 'Rotate key' : 'Delete key'}
        loading={confirmBusy}
        onCancel={() => setPending(null)}
        onConfirm={() => void runPending()}
      />
    </div>
  );
}
