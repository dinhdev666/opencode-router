import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  CircleAlert,
  Download,
  Filter,
  History,
  RefreshCw,
  ScrollText,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { PageHeader, SectionCard } from '../components/ui/Card';
import { Button, IconButton } from '../components/ui/Button';
import { HttpStatusPill, Pill, SurfaceBadge } from '../components/ui/Badge';
import { CopyableId, InfoRow, Pagination, SegmentedControl } from '../components/ui/misc';
import { Drawer } from '../components/ui/Drawer';
import { EmptyState, ErrorNote, SkeletonTable } from '../components/ui/Feedback';
import { ConfirmDialog } from '../components/ui/Modal';
import { Field, Select, Switch, TextInput } from '../components/ui/Input';
import { SetupBanner } from '../components/SetupBanner';
import { useToast } from '../components/ui/Toast';
import { useReadiness } from '../lib/readiness';
import { api, extractErrorMessage } from '../lib/api';
import { useDebounced, useDocumentTitle, useResource } from '../lib/hooks';
import { formatDateTime, formatDuration, formatNumber, formatRelative, formatTokens, surfaceLabel } from '../lib/format';
import { SURFACES, type Attempt, type LogQuery, type RequestLog, type Surface } from '../lib/types';

type OkFilter = 'all' | 'ok' | 'error';
type StreamFilter = 'all' | 'stream' | 'buffered';
type RangeFilter = 'any' | '15m' | '1h' | '24h' | '7d';

const RANGE_MS: Record<Exclude<RangeFilter, 'any'>, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
};

export function LogsPage(): ReactNode {
  useDocumentTitle('Logs · OpenCode Router');
  const toast = useToast();
  const { realtime } = useReadiness();

  const [surface, setSurface] = useState<'all' | Surface>('all');
  const [okFilter, setOkFilter] = useState<OkFilter>('all');
  const [streamFilter, setStreamFilter] = useState<StreamFilter>('all');
  const [range, setRange] = useState<RangeFilter>('any');
  const [model, setModel] = useState('');
  const [providerId, setProviderId] = useState('');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounced(search, 280);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [liveTail, setLiveTail] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [pruneDays, setPruneDays] = useState('30');
  const [clearing, setClearing] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);

  const query = useMemo<LogQuery>(() => {
    const next: LogQuery = { limit: pageSize, offset: (page - 1) * pageSize };
    if (surface !== 'all') next.surface = surface;
    if (okFilter === 'ok') next.ok = true;
    if (okFilter === 'error') next.ok = false;
    if (streamFilter !== 'all') next.stream = streamFilter === 'stream';
    if (model.trim()) next.model = model.trim();
    if (providerId) next.providerId = providerId;
    if (debouncedSearch.trim()) next.search = debouncedSearch.trim();
    if (range !== 'any') next.since = Date.now() - RANGE_MS[range];
    return next;
  }, [page, pageSize, surface, okFilter, streamFilter, model, providerId, debouncedSearch, range]);

  const resource = useResource((signal) => api.logs.list(query, signal), [JSON.stringify(query)]);

  const feedKey = realtime.feed[0]?.id ?? '';
  useEffect(() => {
    if (liveTail && feedKey) resource.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [feedKey, liveTail]);

  const detail = useResource(
    (signal) => (detailId ? api.logs.get(detailId, signal) : Promise.resolve(null)),
    [detailId],
    { enabled: detailId !== null },
  );

  const logs = resource.data?.logs ?? [];
  const total = resource.data?.total ?? 0;
  const activeFilters = [
    surface !== 'all' ? surface : null,
    okFilter !== 'all' ? okFilter : null,
    streamFilter !== 'all' ? streamFilter : null,
    range !== 'any' ? range : null,
    model.trim() ? `model=${model.trim()}` : null,
    providerId ? `provider=${providerId}` : null,
    debouncedSearch.trim() ? `search=${debouncedSearch.trim()}` : null,
  ].filter(Boolean) as string[];

  const resetFilters = (): void => {
    setSurface('all');
    setOkFilter('all');
    setStreamFilter('all');
    setRange('any');
    setModel('');
    setProviderId('');
    setSearch('');
    setPage(1);
  };

  const clearLogs = async (): Promise<void> => {
    setClearing(true);
    try {
      const result = await api.logs.clear();
      toast.success('Logs cleared', `${formatNumber(result.removed)} rows removed.`);
      setClearOpen(false);
      resource.refresh();
    } catch (cause) {
      toast.error('Could not clear logs', extractErrorMessage(cause));
    } finally {
      setClearing(false);
    }
  };

  const prune = async (): Promise<void> => {
    const days = Number(pruneDays);
    if (!Number.isFinite(days) || days < 0) {
      toast.error('Invalid retention', 'Enter a number of days to keep.');
      return;
    }
    setClearing(true);
    try {
      const result = await api.logs.prune(days);
      toast.success('Logs pruned', `${formatNumber(result.removed)} rows removed.`);
      setClearOpen(false);
      resource.refresh();
    } catch (cause) {
      toast.error('Prune failed', extractErrorMessage(cause));
    } finally {
      setClearing(false);
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Observability"
        title="Logs"
        description="Every client request with provider attempts, tokens, latency and error codes. Live tail follows the SSE stream."
        actions={
          <>
            <Button
              variant={liveTail ? 'primary' : 'secondary'}
              icon={<History className="h-4 w-4" aria-hidden />}
              onClick={() => setLiveTail((current) => !current)}
            >
              {liveTail ? 'Live tail on' : 'Live tail'}
            </Button>
            <IconButton
              label="Refresh logs"
              icon={<RefreshCw className={`h-4 w-4 ${resource.refreshing ? 'spin' : ''}`} />}
              onClick={resource.refresh}
            />
          </>
        }
      />

      <SetupBanner />

      <SectionCard
        title="Filters"
        icon={<Filter className="h-4 w-4" aria-hidden />}
        action={
          <div className="flex items-center gap-2">
            {activeFilters.length > 0 ? (
              <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" aria-hidden />} onClick={resetFilters}>
                Clear ({activeFilters.length})
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" className="lg:hidden" onClick={() => setFiltersOpen((current) => !current)}>
              {filtersOpen ? 'Hide' : 'Show'}
            </Button>
          </div>
        }
        bodyClassName={filtersOpen ? 'p-4' : 'hidden p-4 lg:block'}
      >
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          <Field label="Search" htmlFor="log-search" hint="Model, provider, key, error message">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2" style={{ color: 'var(--fg-subtle)' }} aria-hidden />
              <TextInput
                id="log-search"
                className="!pl-8"
                placeholder="flint-40b"
                value={search}
                onChange={(event) => {
                  setSearch(event.target.value);
                  setPage(1);
                }}
              />
            </div>
          </Field>

          <Field label="Surface" htmlFor="log-surface">
            <Select
              id="log-surface"
              value={surface}
              onChange={(event) => {
                setSurface(event.target.value as 'all' | Surface);
                setPage(1);
              }}
            >
              <option value="all">All surfaces</option>
              {SURFACES.map((value) => (
                <option key={value} value={value}>
                  {surfaceLabel(value)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="Outcome" htmlFor="log-ok">
            <Select
              id="log-ok"
              value={okFilter}
              onChange={(event) => {
                setOkFilter(event.target.value as OkFilter);
                setPage(1);
              }}
            >
              <option value="all">Any outcome</option>
              <option value="ok">Success only</option>
              <option value="error">Errors only</option>
            </Select>
          </Field>

          <Field label="Transport" htmlFor="log-stream">
            <Select
              id="log-stream"
              value={streamFilter}
              onChange={(event) => {
                setStreamFilter(event.target.value as StreamFilter);
                setPage(1);
              }}
            >
              <option value="all">Stream + buffered</option>
              <option value="stream">Streaming</option>
              <option value="buffered">Non-streaming</option>
            </Select>
          </Field>

          <Field label="Model contains" htmlFor="log-model">
            <TextInput
              id="log-model"
              mono
              placeholder="opencode/"
              value={model}
              onChange={(event) => {
                setModel(event.target.value);
                setPage(1);
              }}
            />
          </Field>

          <Field label="Provider id" htmlFor="log-provider">
            <TextInput
              id="log-provider"
              mono
              placeholder="opencode-zen"
              value={providerId}
              onChange={(event) => {
                setProviderId(event.target.value);
                setPage(1);
              }}
            />
          </Field>

          <Field label="Time range" htmlFor="log-range">
            <SegmentedControl
              options={[
                { value: 'any', label: 'Any' },
                { value: '15m', label: '15m' },
                { value: '1h', label: '1h' },
                { value: '24h', label: '24h' },
                { value: '7d', label: '7d' },
              ]}
              value={range}
              onChange={(value) => {
                setRange(value);
                setPage(1);
              }}
              ariaLabel="Time range"
            />
          </Field>

          <div className="flex items-end gap-2 pb-1">
            <Switch
              checked={liveTail}
              onChange={setLiveTail}
              label="Live tail"
              description="Refresh as requests arrive"
            />
          </div>
        </div>
      </SectionCard>

      {resource.error ? <ErrorNote className="mt-4" message={resource.error.message} onRetry={resource.refresh} /> : null}

      <SectionCard
        className="mt-4"
        title="Requests"
        description={`${formatNumber(total)} rows match the current filter`}
        icon={<ScrollText className="h-4 w-4" aria-hidden />}
        bodyClassName="p-0"
        action={
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" icon={<Download className="h-3.5 w-3.5" aria-hidden />} onClick={() => api.logs.exportFile('json', query)}>
              JSON
            </Button>
            <Button size="sm" variant="ghost" icon={<Download className="h-3.5 w-3.5" aria-hidden />} onClick={() => api.logs.exportFile('csv', query)}>
              CSV
            </Button>
            <Button size="sm" variant="danger" icon={<Trash2 className="h-3.5 w-3.5" aria-hidden />} onClick={() => setClearOpen(true)}>
              Clear
            </Button>
          </div>
        }
      >
        {resource.loading ? (
          <SkeletonTable rows={8} cols={7} />
        ) : logs.length === 0 ? (
          <EmptyState
            icon={<ScrollText className="h-5 w-5" aria-hidden />}
            title={activeFilters.length > 0 ? 'No requests match these filters' : 'No requests logged yet'}
            description={
              activeFilters.length > 0
                ? 'Widen the filters or clear them to see the full request history.'
                : 'Traffic to /v1/chat/completions, /v1/responses and /v1/messages is recorded here.'
            }
            action={
              activeFilters.length > 0 ? (
                <Button variant="secondary" onClick={resetFilters}>
                  Clear filters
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
                    <th>Time</th>
                    <th>Status</th>
                    <th>Model</th>
                    <th>Surface</th>
                    <th>Provider</th>
                    <th>Key</th>
                    <th className="text-right">Latency</th>
                    <th className="text-right">Tokens</th>
                    <th className="text-right">Attempts</th>
                    <th aria-label="Open" />
                  </tr>
                </thead>
                <tbody>
                  {logs.map((log) => (
                    <tr key={log.id} onClick={() => setDetailId(log.id)} className="cursor-pointer">
                      <td className="whitespace-nowrap t-muted num" title={formatDateTime(log.ts)}>
                        {formatRelative(log.ts)}
                      </td>
                      <td>
                        <HttpStatusPill status={log.status} ok={log.ok} />
                      </td>
                      <td>
                        <div className="flex min-w-0 flex-col">
                          <span className="mono truncate t-fg" title={log.model ?? undefined}>
                            {log.model ?? '—'}
                          </span>
                          {log.errorCode ? <span className="text-[10.5px]" style={{ color: 'var(--err)' }}>{log.errorCode}</span> : null}
                        </div>
                      </td>
                      <td>
                        <SurfaceBadge surface={log.surface} />
                      </td>
                      <td className="t-muted">
                        <span className="truncate">{log.providerName ?? '—'}</span>
                        {log.stream ? <Pill tone="neutral" className="ml-1.5">stream</Pill> : null}
                      </td>
                      <td className="t-muted">
                        <span className="truncate">{log.keyName ?? '—'}</span>
                      </td>
                      <td className="text-right num t-fg">{formatDuration(log.latencyMs)}</td>
                      <td className="text-right num t-muted">{formatTokens(log.totalTokens)}</td>
                      <td className="text-right num t-muted">{formatNumber(log.attempts)}</td>
                      <td>
                        <span className="row-actions text-[11px] t-subtle">details</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3" style={{ borderTop: '1px solid var(--border)' }}>
              <Pagination
                page={page}
                pageSize={pageSize}
                total={total}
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

      <Drawer
        open={detailId !== null}
        onClose={() => setDetailId(null)}
        title="Request detail"
        subtitle={detailId ? <CopyableId value={detailId} truncateAt={26} /> : undefined}
        footer={
          <Button variant="ghost" onClick={() => setDetailId(null)}>
            Close
          </Button>
        }
      >
        {detail.loading && !detail.data ? (
          <SkeletonTable rows={5} cols={2} />
        ) : detail.error ? (
          <ErrorNote message={detail.error.message} onRetry={detail.refresh} />
        ) : detail.data ? (
          <RequestDetail log={detail.data.log} attempts={detail.data.attempts} />
        ) : (
          <p className="hint">Select a request row to inspect it.</p>
        )}
      </Drawer>

      <ConfirmDialog
        open={clearOpen}
        title="Clear request logs?"
        message={
          <div className="space-y-3">
            <p>
              This deletes every row in <code className="mono">request_logs</code>. Consider pruning older entries instead.
            </p>
            <Field label="Prune entries older than (days)" htmlFor="prune-days">
              <div className="flex items-center gap-2">
                <TextInput
                  id="prune-days"
                  value={pruneDays}
                  inputMode="numeric"
                  className="num !w-24"
                  onChange={(event) => setPruneDays(event.target.value)}
                />
                <Button variant="secondary" size="sm" loading={clearing} onClick={() => void prune()}>
                  Prune instead
                </Button>
              </div>
            </Field>
          </div>
        }
        confirmLabel="Clear all logs"
        loading={clearing}
        onCancel={() => setClearOpen(false)}
        onConfirm={() => void clearLogs()}
      />
    </div>
  );
}

function AttemptTimeline({ attempts }: { attempts: Attempt[] }): ReactNode {
  if (attempts.length === 0) {
    return <p className="hint">No per-attempt rows recorded for this request.</p>;
  }
  return (
    <ol className="relative space-y-3 pl-5">
      <span className="absolute left-[0.3rem] top-1 bottom-1 w-px" style={{ background: 'var(--border-strong)' }} aria-hidden />
      {attempts.map((attempt) => (
        <li key={attempt.id} className="relative">
          <span
            className="absolute -left-5 top-1.5 h-2.5 w-2.5 rounded-full border-2"
            style={{
              borderColor: attempt.ok ? 'var(--ok)' : 'var(--err)',
              background: 'var(--bg)',
            }}
            aria-hidden
          />
          <div className="flex flex-wrap items-center gap-2">
            <Pill tone="neutral" className="num">
              attempt {attempt.attempt}
            </Pill>
            <HttpStatusPill status={attempt.status ?? 0} ok={attempt.ok} />
            <span className="text-[12px] t-fg">{attempt.providerName ?? attempt.providerId}</span>
            <span className="text-[11px] t-subtle num">{formatDuration(attempt.latencyMs)}</span>
            <span className="text-[11px] t-subtle num">{formatDateTime(attempt.ts)}</span>
          </div>
          {attempt.errorMessage ? (
            <p className="mt-1 text-[11.5px]" style={{ color: 'var(--err)' }}>
              {attempt.errorCode ? `${attempt.errorCode}: ` : ''}
              {attempt.errorMessage}
            </p>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function RequestDetail({ log, attempts }: { log: RequestLog; attempts: Attempt[] }): ReactNode {
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <HttpStatusPill status={log.status} ok={log.ok} />
        <SurfaceBadge surface={log.surface} />
        {log.stream ? <Pill tone="neutral">streamed</Pill> : <Pill tone="neutral">buffered</Pill>}
        <Pill tone="neutral" className="num">
          {formatNumber(log.attempts)} attempts
        </Pill>
      </div>

      {log.errorMessage ? (
        <div
          className="flex items-start gap-2.5 rounded-xl border px-3.5 py-3"
          style={{ borderColor: 'var(--err-border)', background: 'var(--err-bg)' }}
        >
          <CircleAlert className="mt-0.5 h-4 w-4 flex-none" style={{ color: 'var(--err)' }} aria-hidden />
          <div className="min-w-0">
            <p className="text-[12.5px] font-medium" style={{ color: 'var(--err)' }}>
              {log.errorCode ?? 'error'}
            </p>
            <p className="mt-0.5 break-words text-[12px] t-muted">{log.errorMessage}</p>
          </div>
        </div>
      ) : null}

      <section>
        <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] t-subtle">Request</h3>
        <div className="panel-flat divide-y px-3.5 py-1" style={{ borderColor: 'var(--border)' }}>
          <InfoRow label="Request id" value={<CopyableId value={log.id} truncateAt={22} />} />
          <InfoRow label="Model" value={log.model ?? '—'} mono />
          <InfoRow label="Provider" value={log.providerName ?? log.providerId ?? '—'} />
          <InfoRow label="API key" value={log.keyName ?? '—'} />
          <InfoRow label="Timestamp" value={formatDateTime(log.ts)} />
          <InfoRow label="Client IP" value={log.clientIp ?? '—'} mono />
          <InfoRow label="User agent" value={log.userAgent ? <span title={log.userAgent}>{log.userAgent.slice(0, 42)}{log.userAgent.length > 42 ? '…' : ''}</span> : '—'} />
        </div>
      </section>

      <section>
        <h3 className="mb-1 text-[11px] font-semibold uppercase tracking-[0.12em] t-subtle">Performance</h3>
        <div className="panel-flat divide-y px-3.5 py-1" style={{ borderColor: 'var(--border)' }}>
          <InfoRow label="Total latency" value={formatDuration(log.latencyMs)} />
          <InfoRow label="Time to first byte" value={formatDuration(log.ttfbMs)} />
          <InfoRow label="Input tokens" value={formatNumber(log.inputTokens)} />
          <InfoRow label="Output tokens" value={formatNumber(log.outputTokens)} />
          <InfoRow label="Total tokens" value={formatNumber(log.totalTokens)} />
          <InfoRow label="Reasoning tokens" value={formatNumber(log.reasoningTokens)} />
          <InfoRow label="Cached tokens" value={formatNumber(log.cachedTokens)} />
        </div>
      </section>

      <section>
        <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-[0.12em] t-subtle">Attempts timeline</h3>
        <AttemptTimeline attempts={attempts} />
      </section>
    </div>
  );
}