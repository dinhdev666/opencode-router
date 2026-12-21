import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BookmarkPlus,
  ChevronRight,
  CircleAlert,
  Download,
  Filter,
  History,
  RefreshCw,
  ScrollText,
  Trash2,
  X,
} from 'lucide-react';
import { PageHeader, SectionCard } from '../components/ui/Card';
import { Button, IconButton } from '../components/ui/Button';
import { HttpStatusPill, Pill, SurfaceBadge } from '../components/ui/Badge';
import { CopyableId, CopyButton, InfoRow, Pagination, SegmentedControl } from '../components/ui/misc';
import { Drawer } from '../components/ui/Drawer';
import { EmptyState, ErrorNote, SkeletonTable } from '../components/ui/Feedback';
import { Modal } from '../components/ui/Modal';
import { Field, SearchInput, Select, Switch, TextInput } from '../components/ui/Input';
import { SetupBanner } from '../components/SetupBanner';
import { useToast } from '../components/ui/Toast';
import { useRealtimeState } from '../lib/readiness';
import { api, extractErrorMessage } from '../lib/api';
import { useDebounced, useDocumentTitle, useDocumentVisible, useInterval, useResource } from '../lib/hooks';
import { formatDateTime, formatDuration, formatNumber, formatTokens, surfaceLabel } from '../lib/format';
import { RelativeTime } from '../lib/relative-time.js';
import {
  MAX_SAVED_VIEWS,
  parseSavedViews,
  readSavedViews,
  renameSavedView,
  serializeSavedViews,
  writeSavedViews,
  type SavedView,
} from '../lib/saved-views.js';
import { downloadBlob } from '../lib/download.js';
import { matchingSavedView } from '../lib/saved-view-match';
import {
  DEFAULT_LOG_FILTERS,
  LOG_RANGE_MS,
  epochMsToLocalInput,
  localInputToEpochMs,
  parseEpochMs,
  logFiltersToQuery,
  logsHref,
  maxLogPage,
  normalizeLogPage,
  normalizeLogPageSize,
  parseLogFilters,
  serializeLogFilters,
  validateAbsoluteRange,
  type LogFilters,
  type LogOkFilter,
  type LogRangeFilter,
  type LogStreamFilter,
  type LogSurfaceFilter,
  type LogTimeMode,
} from '../lib/log-filter';
import { SURFACES, type Attempt, type LogQuery, type RequestLog } from '../lib/types';
import {
  ariaSortFor as logAriaSort,
  sortLogs,
  toggleSort as toggleLogSort,
  type LogSort,
  type LogSortKey,
} from '../lib/log-sort';

/** Poll-fallback tail cadence; matches the realtime poll interval. */
const TAIL_POLL_MS = 5_000;
/** SSE tail refreshes are coalesced to at most one per second. */
const TAIL_SSE_REFRESH_MS = 1_000;
/** Mirrors `MAX_LOG_SEARCH_LENGTH` in src/admin/util.ts: the server rejects longer searches. */
const MAX_LOG_SEARCH_LENGTH = 200;

/** Resolves a relative range at request time so "15m" keeps sliding with the clock. */
function withSince(query: LogQuery, range: LogRangeFilter): LogQuery {
  // F-02: a custom range already carries explicit since/until bounds; leave them intact.
  if (range === 'any' || range === 'custom') return query;
  return { ...query, since: Date.now() - LOG_RANGE_MS[range] };
}

/* --------------------------------------------------- table sorting (WEB-22) */

/** One individually dismissible active-filter chip (WEB-16). */
interface ActiveFilterChip {
  id: string;
  label: string;
  clear: () => void;
}

/* --------------------------------------------------------- saved views (C-05) */

export function LogsPage(): ReactNode {
  const toast = useToast();
  const realtime = useRealtimeState();
  const visible = useDocumentVisible();

  // The query string owns every filter, so a copied URL restores the exact query.
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = useMemo(() => parseLogFilters(searchParams), [searchParams]);
  const {
    surface,
    ok: okFilter,
    stream: streamFilter,
    range,
    from,
    to,
    model,
    providerId,
    keyId,
    search,
    page,
    pageSize,
    liveTail,
    timeMode,
  } = filters;
  const debouncedSearch = useDebounced(search, 280);
  const [views, setViews] = useState<SavedView[]>(() => readSavedViews());
  const [viewName, setViewName] = useState('');
  const viewsFileRef = useRef<HTMLInputElement>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [clearOpen, setClearOpen] = useState(false);
  const [pruneDays, setPruneDays] = useState('30');
  const [confirmPhrase, setConfirmPhrase] = useState('');
  const [pendingAction, setPendingAction] = useState<'prune' | 'clear' | null>(null);
  const [exporting, setExporting] = useState<'json' | 'csv' | null>(null);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [pendingNew, setPendingNew] = useState(0);
  const [sort, setSort] = useState<LogSort>({ key: 'ts', dir: 'desc' });
  /** B-23: the coalesced SSE timer reads the live page instead of its old closure. */
  const pageRef = useRef(page);
  pageRef.current = page;
  // B-23: the selected saved view follows the URL, so Back/Forward and drill-down links
  // can never leave the select advertising a query the page no longer shows.
  const selectedView = useMemo(() => matchingSavedView(views, filters), [views, filters]);
  const tailTimer = useRef<number | null>(null);
  const lastTailRefresh = useRef(0);
  const seenFeedKey = useRef('');
  const seenFeedTs = useRef(0);
  /** Set while the tab is hidden so returning flushes the counted rows (WEB-20). */
  const wasHidden = useRef(false);

  // WEB-20: the tab title carries the unread count while the tab is hidden, so an operator
  // who leaves the live tail running can tell there is something new without switching back.
  useDocumentTitle(
    liveTail && !visible && pendingNew > 0
      ? `(${pendingNew} new) Logs · OpenCode Router`
      : 'Logs · OpenCode Router',
  );

  /** Patches the URL query string; the next render reads the filters back out of it. */
  const updateFilters = useCallback(
    (patch: Partial<LogFilters>, options: { resetPage?: boolean; replace?: boolean } = {}): void => {
      setSearchParams(
        (current) => {
          const next: LogFilters = { ...parseLogFilters(current), ...patch };
          // P07: never write a page/size the admin API rejects back into the URL, so the
          // address bar stays replayable even if a caller passes out-of-range values.
          next.pageSize = normalizeLogPageSize(next.pageSize);
          next.page = normalizeLogPage(next.page, next.pageSize);
          if (options.resetPage) next.page = 1;
          return serializeLogFilters(next);
        },
        { replace: options.replace ?? true },
      );
    },
    [setSearchParams],
  );

  // Any filter change returns to the first page without an extra effect bounce.
  const setSurface = (value: LogSurfaceFilter): void => updateFilters({ surface: value }, { resetPage: true });
  const setOkFilter = (value: LogOkFilter): void => updateFilters({ ok: value }, { resetPage: true });
  const setStreamFilter = (value: LogStreamFilter): void => updateFilters({ stream: value }, { resetPage: true });
  // F-02: presets clear stale absolute bounds; picking Custom keeps whatever is typed.
  const setRange = (value: LogRangeFilter): void =>
    updateFilters(value === 'custom' ? { range: value } : { range: value, from: '', to: '' }, { resetPage: true });
  const setFrom = (value: string): void => {
    const ms = value === '' ? null : localInputToEpochMs(value);
    updateFilters({ range: 'custom', from: ms === null ? '' : String(ms) }, { resetPage: true });
  };
  const setTo = (value: string): void => {
    const ms = value === '' ? null : localInputToEpochMs(value);
    updateFilters({ range: 'custom', to: ms === null ? '' : String(ms) }, { resetPage: true });
  };
  const clearRange = (): void => updateFilters({ range: 'any', from: '', to: '' }, { resetPage: true });
  const setModel = (value: string): void => updateFilters({ model: value }, { resetPage: true });
  const setProviderId = (value: string): void => updateFilters({ providerId: value }, { resetPage: true });
  const setKeyId = (value: string): void => updateFilters({ keyId: value }, { resetPage: true });
  const setSearch = (value: string): void => updateFilters({ search: value }, { resetPage: true });
  const setPage = (value: number): void => updateFilters({ page: value });
  const setPageSize = (value: number): void => updateFilters({ pageSize: value }, { resetPage: true });
  const setLiveTail = (value: boolean): void => updateFilters({ liveTail: value });
  const setTimeMode = (value: LogTimeMode): void => updateFilters({ timeMode: value });

  // Filter option sources: the log query takes ids, so the selects must offer the
  // configured providers and keys rather than free text.
  const providersResource = useResource((signal) => api.providers.list(signal), []);
  const keysResource = useResource((signal) => api.keys.list(signal), []);

  // Only the search term is debounced; the other filters apply immediately.
  const debouncedFilters = useMemo<LogFilters>(
    () => ({ ...filters, search: debouncedSearch }),
    [filters, debouncedSearch],
  );
  // F-02: validate the absolute bounds inline before they can reach the admin API.
  const absoluteRange = useMemo(() => validateAbsoluteRange(from, to), [from, to]);
  const customRangeError = range === 'custom' && !absoluteRange.ok ? absoluteRange.error : null;
  const customRangeInvalid = range === 'custom' && !absoluteRange.ok;
  const fromLocal = useMemo(() => {
    const ms = parseEpochMs(from);
    return ms === null ? '' : epochMsToLocalInput(ms);
  }, [from]);
  const toLocal = useMemo(() => {
    const ms = parseEpochMs(to);
    return ms === null ? '' : epochMsToLocalInput(ms);
  }, [to]);
  const baseQuery = useMemo<LogQuery>(() => {
    const query: LogQuery = logFiltersToQuery(debouncedFilters, Date.now());
    // Relative ranges are resolved per request below so they keep sliding with the clock.
    // A custom range is absolute and must keep the since/until it was mapped to.
    if (debouncedFilters.range !== 'any' && debouncedFilters.range !== 'custom') delete query.since;
    return query;
  }, [debouncedFilters]);

  const resource = useResource(
    (signal) => {
      // An invalid custom range is a UI error, not "every row": keep the table empty and
      // let the inline message explain what to fix instead of requesting unfiltered data.
      if (customRangeInvalid) {
        return Promise.resolve({ logs: [], total: 0, limit: pageSize, offset: 0 });
      }
      return api.logs.list(withSince(baseQuery, range), signal);
    },
    [JSON.stringify(baseQuery), range, customRangeInvalid, pageSize],
  );

  const detail = useResource(
    (signal) => (detailId ? api.logs.get(detailId, signal) : Promise.resolve(null)),
    [detailId],
    { enabled: detailId !== null },
  );

  // W3: a filter change keeps the previous payload in place until the new one lands.
  // Those rows no longer match the filters, so they are treated as absent until the
  // response for the current query arrives.
  const logs = resource.stale ? [] : resource.data?.logs ?? [];
  const total = resource.stale ? 0 : resource.data?.total ?? 0;
  // P07: `pageCount` must come from the last *settled* payload. Reading the (zeroed) display
  // total collapsed it to 1 while the next page was in flight, so the clamp effect below
  // rewrote the URL back to page 1 and aborted the request the operator had just started.
  // The page count is also bounded by the server's offset ceiling, so "Last page" can never
  // request an offset the admin API rejects.
  const settledTotal = resource.data?.total ?? 0;
  const pageCount = Math.max(1, Math.min(Math.ceil(settledTotal / pageSize), maxLogPage(pageSize)));
  const safePage = Math.min(page, pageCount);
  // P07: the shared `Pagination` derives its own count from `total`, which can exceed the
  // server's offset window on a very large table. Clamp the requested page here so Next at
  // the last reachable page is a no-op instead of normalizing back to page 1.
  const changePage = (value: number): void => setPage(Math.min(Math.max(1, value), pageCount));
  const refreshList = resource.refresh;
  const providerOptions = providersResource.data?.providers ?? [];
  const keyOptions = keysResource.data?.keys ?? [];
  const providerLabel = providerOptions.find((provider) => provider.id === providerId);
  const keyLabel = keyOptions.find((key) => key.id === keyId);

  // WEB-19: drill-down links reuse the URL serialiser, so a cell link restores the same
  // filter shape the address bar owns (and resets to page 1).
  const filterHref = (patch: Partial<LogFilters>): string =>
    logsHref({ ...filters, ...patch, page: 1, liveTail: false });

  // WEB-22: the server order (ts desc) is kept as-is; any other sort is client-side over
  // the rows already fetched, which is enough for the 10–100 row page sizes.
  const sortedLogs = useMemo(() => sortLogs(logs, sort), [logs, sort]);

  const toggleSort = (key: LogSortKey): void => {
    setSort((current) => toggleLogSort(current, key));
  };

  const ariaSortFor = (key: LogSortKey): 'ascending' | 'descending' | 'none' => logAriaSort(sort, key);

  // The server accepts an integer 1..3650 for /logs/prune; validate the same bounds
  // inline so the dialog cannot post a value that comes back as 400.
  const pruneDaysValue = pruneDays.trim() === '' ? Number.NaN : Number(pruneDays);
  const pruneValid = /^\d+$/.test(pruneDays.trim()) && pruneDaysValue >= 1 && pruneDaysValue <= 3650;
  const pruneError = pruneValid ? null : 'Enter a whole number of days between 1 and 3650.';

  // Never strand the operator on a page that no longer has rows. P07: only a settled
  // payload can prove the page is gone — while the request for the current page is in
  // flight (`loading`/`stale`) `pageCount` still describes the previous query, and clamping
  // against it snapped the operator back to page 1 and aborted every Next/Last request.
  useEffect(() => {
    if (resource.loading || resource.stale || !resource.data) return;
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount, resource.data, resource.loading, resource.stale]);

  // Poll fallback: no SSE feed exists, so the tail refreshes on the poll interval.
  // WEB-20: only page 1 auto-refreshes; on a deeper page new rows would shift the window
  // under the operator, so the "N new" affordance is the way forward instead.
  useInterval(() => {
    if (liveTail && page === 1) refreshList();
  }, liveTail && realtime.mode === 'poll' ? TAIL_POLL_MS : null);

  const flushNewRows = (): void => {
    if (tailTimer.current !== null) {
      window.clearTimeout(tailTimer.current);
      tailTimer.current = null;
    }
    lastTailRefresh.current = Date.now();
    setPendingNew(0);
    refreshList();
  };

  // SSE mode: count arrivals and coalesce the refresh to at most one per second.
  useEffect(() => {
    if (!liveTail || realtime.mode !== 'sse') {
      seenFeedKey.current = '';
      seenFeedTs.current = 0;
      setPendingNew(0);
      if (tailTimer.current !== null) {
        window.clearTimeout(tailTimer.current);
        tailTimer.current = null;
      }
      return;
    }
    const newest = realtime.feed[0];
    if (!newest || newest.id === seenFeedKey.current) return;
    // The first observation only sets the baseline: it is not a new request.
    if (seenFeedKey.current === '') {
      seenFeedKey.current = newest.id;
      seenFeedTs.current = newest.ts;
      return;
    }
    // WEB-11: a burst can add several rows between two observations, so count every row
    // newer than the last one we saw instead of incrementing by a single head change.
    const added = realtime.feed.filter((row) => row.ts > seenFeedTs.current).length;
    seenFeedKey.current = newest.id;
    seenFeedTs.current = newest.ts;
    setPendingNew((count) => count + Math.max(1, added));
    if (tailTimer.current !== null) return;
    const wait = Math.max(0, TAIL_SSE_REFRESH_MS - (Date.now() - lastTailRefresh.current));
    tailTimer.current = window.setTimeout(() => {
      tailTimer.current = null;
      lastTailRefresh.current = Date.now();
      // WEB-20: page > 1 keeps the pending badge instead of refreshing in place, and a
      // hidden tab keeps counting so the title indicator survives until the operator returns.
      if (pageRef.current === 1 && !document.hidden) {
        setPendingNew(0);
        refreshList();
      }
    }, wait);
  }, [liveTail, realtime.mode, realtime.feed, refreshList, page]);

  // WEB-20: returning to the tab flushes the rows observed while it was hidden.
  useEffect(() => {
    if (!liveTail) {
      wasHidden.current = false;
      return;
    }
    if (!visible) {
      wasHidden.current = true;
      return;
    }
    if (!wasHidden.current) return;
    wasHidden.current = false;
    if (page === 1) flushNewRows();
    // `flushNewRows` is stable per render; only the visibility transition should flush.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, liveTail, page]);

  useEffect(
    () => () => {
      if (tailTimer.current !== null) window.clearTimeout(tailTimer.current);
    },
    [],
  );
  // WEB-16: every active filter is an individually dismissible chip; the row still offers
  // "Clear all", which resets the filters only (display preferences survive).
  const activeFilters: ActiveFilterChip[] = [];
  if (surface !== 'all') {
    activeFilters.push({ id: 'surface', label: `surface=${surfaceLabel(surface)}`, clear: () => setSurface('all') });
  }
  if (okFilter !== 'all') {
    activeFilters.push({ id: 'ok', label: `outcome=${okFilter}`, clear: () => setOkFilter('all') });
  }
  if (streamFilter !== 'all') {
    activeFilters.push({ id: 'stream', label: `transport=${streamFilter}`, clear: () => setStreamFilter('all') });
  }
  if (range !== 'any') {
    const fromMs = parseEpochMs(from);
    const toMs = parseEpochMs(to);
    activeFilters.push({
      id: 'range',
      label:
        range === 'custom' && fromMs !== null && toMs !== null
          ? `range=${formatDateTime(fromMs)} – ${formatDateTime(toMs)}`
          : `range=${range}`,
      clear: clearRange,
    });
  }
  if (model.trim()) {
    activeFilters.push({ id: 'model', label: `model=${model.trim()}`, clear: () => setModel('') });
  }
  if (providerId) {
    activeFilters.push({
      id: 'provider',
      label: `provider=${providerLabel?.name ?? providerId}`,
      clear: () => setProviderId(''),
    });
  }
  if (keyId) {
    activeFilters.push({ id: 'key', label: `key=${keyLabel?.name ?? keyId}`, clear: () => setKeyId('') });
  }
  if (debouncedSearch.trim()) {
    activeFilters.push({ id: 'search', label: `search=${debouncedSearch.trim()}`, clear: () => setSearch('') });
  }

  const resetFilters = (): void => {
    // WEB-16: page size and the time display mode are preferences, not filters.
    updateFilters({ ...DEFAULT_LOG_FILTERS, pageSize, timeMode });
  };

  const saveView = (): void => {
    const name = viewName.trim();
    if (!name) {
      toast.error('Name the view', 'Enter a name before saving the current filters.');
      return;
    }
    // Saving an existing name replaces that view instead of adding a duplicate.
    const entry: SavedView = { name, query: serializeLogFilters(filters).toString(), sort };
    const next = [...views.filter((view) => view.name !== name), entry].slice(-MAX_SAVED_VIEWS);
    setViews(next);
    writeSavedViews(next);
    setViewName('');
    toast.success('View saved', name);
  };

  const applyView = (name: string): void => {
    const view = views.find((entry) => entry.name === name);
    if (!view) return;
    // Push a history entry so Back returns to the filters that were active before.
    setSearchParams(new URLSearchParams(view.query), { replace: false });
    if (view.sort) setSort(view.sort);
  };

  const deleteView = (): void => {
    if (!selectedView) return;
    const name = selectedView;
    const next = views.filter((view) => view.name !== name);
    setViews(next);
    writeSavedViews(next);
    toast.success('View deleted', name);
  };

  const exportViews = (): void => {
    downloadBlob(new Blob([serializeSavedViews(views)], { type: 'application/json' }), 'opencode-router-log-views.json');
    toast.success('Saved views exported', `${views.length} view(s)`);
  };

  const importViews = async (file: File | null): Promise<void> => {
    if (!file) return;
    const parsed = parseSavedViews(await file.text());
    if (parsed === null) {
      toast.error('Import failed', 'The file is not a saved-views JSON document.');
      return;
    }
    setViews(parsed);
    writeSavedViews(parsed);
    toast.success('Saved views imported', `${parsed.length} view(s)`);
  };

  const renameView = (): void => {
    if (!selectedView) return;
    const nextName = window.prompt('Rename saved view', selectedView)?.trim();
    if (!nextName || nextName === selectedView) return;
    const next = renameSavedView(views, selectedView, nextName);
    setViews(next);
    writeSavedViews(next);
  };

  const closeClearDialog = (): void => {
    setClearOpen(false);
    setConfirmPhrase('');
  };

  const clearLogs = async (): Promise<void> => {
    setPendingAction('clear');
    try {
      const result = await api.logs.clear();
      toast.success('Logs cleared', `${formatNumber(result.removed)} rows removed.`);
      closeClearDialog();
      resource.refresh();
    } catch (cause) {
      toast.error('Could not clear logs', extractErrorMessage(cause));
    } finally {
      setPendingAction(null);
    }
  };

  const prune = async (): Promise<void> => {
    if (!pruneValid) {
      toast.error('Invalid retention', pruneError ?? 'Enter a whole number of days between 1 and 3650.');
      return;
    }
    const days = pruneDaysValue;
    setPendingAction('prune');
    try {
      const result = await api.logs.prune(days);
      toast.success('Logs pruned', `${formatNumber(result.removed)} rows removed.`);
      closeClearDialog();
      resource.refresh();
    } catch (cause) {
      toast.error('Prune failed', extractErrorMessage(cause));
    } finally {
      setPendingAction(null);
    }
  };

  const runExport = async (format: 'json' | 'csv'): Promise<void> => {
    if (customRangeError) {
      toast.error('Invalid time range', customRangeError);
      return;
    }
    setExporting(format);
    try {
      const result = await api.logs.exportFile(format, withSince(baseQuery, range));
      if (result.truncated) {
        toast.warning('Export truncated', 'The export is capped at 500 rows — narrow the filters to capture the rest.');
      } else {
        toast.success('Export ready', result.filename);
      }
    } catch (cause) {
      toast.error('Export failed', extractErrorMessage(cause));
    } finally {
      setExporting(null);
    }
  };

  return (
    <div>
      <PageHeader
        eyebrow="Observability"
        title="Logs"
        description="Every client request with provider attempts, tokens, latency and error codes. Live tail follows the SSE stream when available and falls back to polled refreshes."
        actions={
          <>
            <Button
              variant={liveTail ? 'primary' : 'secondary'}
              icon={<History className="h-4 w-4" aria-hidden />}
              onClick={() => setLiveTail(!liveTail)}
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
            <Button
              size="sm"
              variant="ghost"
              className="lg:hidden"
              aria-expanded={filtersOpen}
              aria-controls="log-filters-panel"
              onClick={() => setFiltersOpen((current) => !current)}
            >
              {filtersOpen ? 'Hide' : 'Show'}
            </Button>
          </div>
        }
        bodyId="log-filters-panel"
        bodyClassName={filtersOpen ? 'p-4' : 'hidden p-4 lg:block'}
      >
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          <Field
            label="Search"
            htmlFor="log-search"
            hint={`Model, provider, key or error message · up to ${MAX_LOG_SEARCH_LENGTH} characters`}
          >
            <SearchInput
              id="log-search"
              placeholder="flint-40b"
              value={search}
              // W9: the server rejects searches over 200 characters; the input must not
              // let a paste turn into a red error note.
              maxLength={MAX_LOG_SEARCH_LENGTH}
              onChange={(event) => setSearch(event.target.value)}
            />
          </Field>

          <Field label="Surface" htmlFor="log-surface">
            <Select
              id="log-surface"
              value={surface}
              onChange={(event) => setSurface(event.target.value as LogSurfaceFilter)}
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
              onChange={(event) => setOkFilter(event.target.value as LogOkFilter)}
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
              onChange={(event) => setStreamFilter(event.target.value as LogStreamFilter)}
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
              onChange={(event) => setModel(event.target.value)}
            />
          </Field>

          <Field label="Provider" htmlFor="log-provider">
            <Select
              id="log-provider"
              value={providerId}
              disabled={providersResource.loading && providerOptions.length === 0}
              onChange={(event) => setProviderId(event.target.value)}
            >
              <option value="">All providers</option>
              {providerOptions.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name} ({provider.id})
                </option>
              ))}
            </Select>
          </Field>

          <Field label="API key" htmlFor="log-key">
            <Select
              id="log-key"
              value={keyId}
              disabled={keysResource.loading && keyOptions.length === 0}
              onChange={(event) => setKeyId(event.target.value)}
            >
              <option value="">All keys</option>
              {keyOptions.map((key) => (
                <option key={key.id} value={key.id}>
                  {key.name}
                  {key.revokedAt ? ' (revoked)' : ''}
                </option>
              ))}
            </Select>
          </Field>

          <Field label="Time range">
            <SegmentedControl
              options={[
                { value: 'any', label: 'Any' },
                { value: '15m', label: '15m' },
                { value: '1h', label: '1h' },
                { value: '24h', label: '24h' },
                { value: '7d', label: '7d' },
                { value: 'custom', label: 'Custom' },
              ]}
              value={range}
              onChange={setRange}
              ariaLabel="Time range"
            />
          </Field>

          {/* F-02: absolute incident window. The URL stores epoch ms, the inputs edit local
              wall-clock time, and the API receives explicit since/until — no request-time
              sliding relative to the browser clock. */}
          {range === 'custom' ? (
            <div className="grid gap-3 sm:grid-cols-2 md:col-span-2 xl:col-span-4">
              <Field label="From" htmlFor="log-from">
                <TextInput
                  id="log-from"
                  type="datetime-local"
                  step={1}
                  value={fromLocal}
                  invalid={Boolean(customRangeError)}
                  aria-describedby={customRangeError ? 'log-range-error' : undefined}
                  onChange={(event) => setFrom(event.target.value)}
                />
              </Field>
              <Field label="To" htmlFor="log-to">
                <TextInput
                  id="log-to"
                  type="datetime-local"
                  step={1}
                  value={toLocal}
                  invalid={Boolean(customRangeError)}
                  aria-describedby={customRangeError ? 'log-range-error' : undefined}
                  onChange={(event) => setTo(event.target.value)}
                />
              </Field>
              {customRangeError ? (
                <p id="log-range-error" className="field-error md:col-span-2" role="alert">
                  {customRangeError}
                </p>
              ) : null}
            </div>
          ) : null}

          <div className="flex items-end gap-2 pb-1">
            <Switch
              checked={liveTail}
              onChange={setLiveTail}
              label="Live tail"
              description={
                realtime.mode === 'poll'
                  ? `Refresh every ${TAIL_POLL_MS / 1000}s while polling /admin/api/stats`
                  : 'Refresh as requests arrive (coalesced to 1/s)'
              }
            />
          </div>
        </div>

        {/* C-05: named local views and the note that the URL itself is shareable. */}
        <div className="mt-3.5 flex flex-wrap items-end gap-2.5 pt-3.5" style={{ borderTop: '1px solid var(--border)' }}>
          <Field label="Saved views" htmlFor="log-saved-view" className="min-w-[12rem]">
            <Select
              id="log-saved-view"
              value={selectedView}
              disabled={views.length === 0}
              onChange={(event) => applyView(event.target.value)}
            >
              <option value="">{views.length === 0 ? 'No saved views yet' : 'Apply a saved view…'}</option>
              {views.map((view) => (
                <option key={view.name} value={view.name}>
                  {view.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Save current filters" htmlFor="log-view-name" className="min-w-[14rem]">
            <div className="flex items-center gap-2">
              <TextInput
                id="log-view-name"
                value={viewName}
                maxLength={60}
                placeholder="Failed payments"
                onChange={(event) => setViewName(event.target.value)}
              />
              <Button
                variant="secondary"
                icon={<BookmarkPlus className="h-3.5 w-3.5" aria-hidden />}
                disabled={viewName.trim() === ''}
                onClick={saveView}
              >
                Save
              </Button>
            </div>
          </Field>
          <IconButton
            label="Delete saved view"
            size="sm"
            icon={<Trash2 className="h-3.5 w-3.5" />}
            disabled={selectedView === ''}
            onClick={deleteView}
          />
          <Button variant="ghost" size="sm" onClick={exportViews}>
            Export views
          </Button>
          <Button variant="ghost" size="sm" onClick={() => viewsFileRef.current?.click()}>
            Import views
          </Button>
          <input
            ref={viewsFileRef}
            className="hidden"
            type="file"
            accept="application/json,.json"
            onChange={(event) => {
              void importViews(event.target.files?.[0] ?? null);
              event.target.value = '';
            }}
          />
          <Button variant="ghost" size="sm" disabled={selectedView === ''} onClick={renameView}>
            Rename view
          </Button>
          {/* WEB-15: the absolute/relative toggle is a URL-owned display preference. */}
          <Field label="Time column">
            <SegmentedControl
              options={[
                { value: 'relative', label: 'Relative' },
                { value: 'absolute', label: 'Absolute' },
              ]}
              value={timeMode}
              onChange={setTimeMode}
              ariaLabel="Timestamp display"
            />
          </Field>
          {/* WEB-16: one dismissible chip per active filter instead of a single label. */}
          {activeFilters.length > 0 ? (
            <div className="flex w-full flex-wrap items-center gap-1.5">
              {activeFilters.map((filter) => (
                <button
                  key={filter.id}
                  type="button"
                  className="pill pill-accent num cursor-pointer"
                  onClick={filter.clear}
                  aria-label={`Remove filter ${filter.label}`}
                  title={`Remove filter ${filter.label}`}
                >
                  {filter.label}
                  <X className="h-3 w-3" aria-hidden />
                </button>
              ))}
              <Button size="sm" variant="ghost" onClick={resetFilters}>
                Clear all filters
              </Button>
            </div>
          ) : null}
          <p className="hint w-full">
            Every filter lives in the URL — copy the address bar to share this exact query. Saved views stay in this
            browser (max {MAX_SAVED_VIEWS}, no server round-trip).
          </p>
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
            {pendingNew > 0 ? (
              <Button size="sm" variant="secondary" icon={<History className="h-3.5 w-3.5" aria-hidden />} onClick={flushNewRows}>
                {formatNumber(pendingNew)} new
              </Button>
            ) : null}
            {resource.refreshing ? (
              <Pill tone="neutral">
                <RefreshCw className="spin h-3 w-3" aria-hidden /> Refreshing…
              </Pill>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              icon={<Download className="h-3.5 w-3.5" aria-hidden />}
              loading={exporting === 'json'}
              disabled={exporting !== null || customRangeInvalid}
              onClick={() => void runExport('json')}
            >
              JSON
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Download className="h-3.5 w-3.5" aria-hidden />}
              loading={exporting === 'csv'}
              disabled={exporting !== null || customRangeInvalid}
              onClick={() => void runExport('csv')}
            >
              CSV
            </Button>
            <Button
              size="sm"
              variant="danger"
              icon={<Trash2 className="h-3.5 w-3.5" aria-hidden />}
              onClick={() => {
                setConfirmPhrase('');
                setClearOpen(true);
              }}
            >
              Clear
            </Button>
          </div>
        }
      >
        {resource.loading || resource.stale ? (
          <SkeletonTable rows={8} cols={7} />
        ) : logs.length === 0 ? (
          <EmptyState
            icon={<ScrollText className="h-5 w-5" aria-hidden />}
            title={
              customRangeError
                ? 'Fix the custom time range'
                : activeFilters.length > 0
                  ? 'No requests match these filters'
                  : 'No requests logged yet'
            }
            description={
              customRangeError
                ? customRangeError
                : activeFilters.length > 0
                  ? 'Widen the filters or clear them to see the full request history.'
                  : 'Traffic to /v1/chat/completions, /v1/responses, /v1/messages and /v1/embeddings is recorded here.'
            }
            action={
              customRangeError ? (
                <Button variant="secondary" onClick={clearRange}>
                  Clear time range
                </Button>
              ) : activeFilters.length > 0 ? (
                <Button variant="secondary" onClick={resetFilters}>
                  Clear filters
                </Button>
              ) : null
            }
          />
        ) : (
          <>
            <div className="table-wrap" aria-busy={resource.refreshing || undefined}>
              <table className="table">
                <thead>
                  <tr>
                    <th aria-sort={ariaSortFor('ts')}>
                      <SortHeader label="Time" sortKey="ts" sort={sort} onSort={toggleSort} />
                    </th>
                    <th aria-sort={ariaSortFor('status')}>
                      <SortHeader label="Status" sortKey="status" sort={sort} onSort={toggleSort} />
                    </th>
                    <th>Model</th>
                    <th>Surface</th>
                    <th>Provider</th>
                    <th>Key</th>
                    <th className="text-right" aria-sort={ariaSortFor('latencyMs')}>
                      <SortHeader label="Latency" sortKey="latencyMs" sort={sort} onSort={toggleSort} className="justify-end" />
                    </th>
                    <th className="text-right" aria-sort={ariaSortFor('totalTokens')}>
                      <SortHeader label="Tokens" sortKey="totalTokens" sort={sort} onSort={toggleSort} className="justify-end" />
                    </th>
                    <th className="text-right">Attempts</th>
                    <th aria-label="Open" />
                  </tr>
                </thead>
                <tbody>
                  {sortedLogs.map((log) => (
                    <LogRow
                      key={log.id}
                      log={log}
                      timeMode={timeMode}
                      filterHref={filterHref}
                      onOpen={() => setDetailId(log.id)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            <div className="px-4 py-3" style={{ borderTop: '1px solid var(--border)' }}>
              <Pagination
                page={safePage}
                pageSize={pageSize}
                total={total}
                // P07: hand over the clamped count so the widget cannot advertise pages past
                // the server's offset ceiling (`total` may be larger than what is reachable).
                pageCount={pageCount}
                onPageChange={changePage}
                onPageSizeChange={setPageSize}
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
        {detailId === null ? (
          <p className="hint">Select a request row to inspect it.</p>
        ) : detail.data?.log.id === detailId ? (
          <RequestDetail
            log={detail.data.log}
            attempts={detail.data.attempts}
            // WEB-22: a request id is a permalink into the filtered Logs query.
            permalink={filterHref({ search: detail.data.log.id })}
            onPermalinkOpen={() => setDetailId(null)}
          />
        ) : detail.error ? (
          <ErrorNote message={detail.error.message} onRetry={detail.refresh} />
        ) : (
          <SkeletonTable rows={5} cols={2} />
        )}
      </Drawer>

      <RetentionDialog
        open={clearOpen}
        pruneDays={pruneDays}
        onPruneDaysChange={setPruneDays}
        pruneValid={pruneValid}
        pruneError={pruneError}
        confirmPhrase={confirmPhrase}
        onConfirmPhraseChange={setConfirmPhrase}
        pendingAction={pendingAction}
        onClose={closeClearDialog}
        onPrune={() => void prune()}
        onClear={() => void clearLogs()}
      />
    </div>
  );
}

interface LogRowProps {
  log: RequestLog;
  timeMode: LogTimeMode;
  filterHref: (patch: Partial<LogFilters>) => string;
  onOpen: () => void;
}

/**
 * WEB-6: one row owns the details drill-down. Pointer clicks and Enter/Space on the focused
 * row both open it; the row keeps its table semantics (`role="row"`), and the nested links
 * and `details` button handle their own activation.
 */
function LogRow({ log, timeMode, filterHref, onOpen }: LogRowProps): ReactNode {
  const openLabel = `Open details for request ${log.id}`;
  return (
    <tr
      role="row"
      tabIndex={0}
      aria-label={openLabel}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        // Nested links/buttons keep their own activation; Space must not scroll the table.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        onOpen();
      }}
      className="cursor-pointer"
    >
      <td className="whitespace-nowrap t-muted num" title={formatDateTime(log.ts)}>
        {timeMode === 'absolute' ? formatDateTime(log.ts) : <RelativeTime ts={log.ts} />}
      </td>
      <td>
        <HttpStatusPill status={log.status} ok={log.ok} />
      </td>
      <td>
        <div className="flex min-w-0 flex-col">
          {log.model ? (
            <Link
              to={filterHref({ model: log.model })}
              className="mono truncate t-fg"
              title={`Filter logs by ${log.model}`}
              onClick={(event) => event.stopPropagation()}
            >
              {log.model}
            </Link>
          ) : (
            <span className="mono truncate t-fg">—</span>
          )}
          {log.errorCode ? (
            <span className="text-[10.5px]" style={{ color: 'var(--err)' }}>
              {log.errorCode}
            </span>
          ) : null}
        </div>
      </td>
      <td>
        <SurfaceBadge surface={log.surface} />
      </td>
      <td className="t-muted">
        {log.providerId ? (
          <Link
            to={filterHref({ providerId: log.providerId })}
            className="truncate hover:t-fg"
            title={`Filter logs by ${log.providerName ?? log.providerId}`}
            onClick={(event) => event.stopPropagation()}
          >
            {log.providerName ?? log.providerId}
          </Link>
        ) : (
          <span className="truncate">{log.providerName ?? '—'}</span>
        )}
        {log.stream ? (
          <Pill tone="neutral" className="ml-1.5">
            stream
          </Pill>
        ) : null}
      </td>
      <td className="t-muted">
        {log.keyId ? (
          <Link
            to={filterHref({ keyId: log.keyId })}
            className="truncate hover:t-fg"
            title={`Filter logs by ${log.keyName ?? log.keyId}`}
            onClick={(event) => event.stopPropagation()}
          >
            {log.keyName ?? log.keyId}
          </Link>
        ) : (
          <span className="truncate">{log.keyName ?? '—'}</span>
        )}
      </td>
      <td className="text-right num t-fg">{formatDuration(log.latencyMs)}</td>
      <td className="text-right num t-muted">{formatTokens(log.totalTokens)}</td>
      <td className="text-right num t-muted">{formatNumber(log.attempts)}</td>
      <td className="text-right">
        <button
          type="button"
          className="row-actions btn btn-ghost btn-sm"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          aria-label={openLabel}
        >
          details
          <ChevronRight className="h-3.5 w-3.5" aria-hidden />
        </button>
      </td>
    </tr>
  );
}

interface RetentionDialogProps {
  open: boolean;
  pruneDays: string;
  onPruneDaysChange: (value: string) => void;
  pruneValid: boolean;
  pruneError: string | null;
  confirmPhrase: string;
  onConfirmPhraseChange: (value: string) => void;
  pendingAction: 'prune' | 'clear' | null;
  onClose: () => void;
  onPrune: () => void;
  onClear: () => void;
}

/**
 * C-01: pruning is the primary action. Deleting every row is demoted to a danger
 * action that only enables once the operator types the confirmation phrase, so a
 * mis-click in the old dialog can no longer wipe the audit trail.
 */
function RetentionDialog({
  open,
  pruneDays,
  onPruneDaysChange,
  pruneValid,
  pruneError,
  confirmPhrase,
  onConfirmPhraseChange,
  pendingAction,
  onClose,
  onPrune,
  onClear,
}: RetentionDialogProps): ReactNode {
  const confirmPhraseValid = confirmPhrase.trim().toLowerCase() === 'clear';
  const busy = pendingAction !== null;
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Log retention"
      description="Prune old rows by default. Deleting the whole table cannot be undone."
      size="sm"
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" loading={pendingAction === 'prune'} disabled={!pruneValid || busy} onClick={onPrune}>
            Prune older
          </Button>
          <Button
            variant="danger"
            loading={pendingAction === 'clear'}
            disabled={!confirmPhraseValid || busy}
            onClick={onClear}
          >
            Clear all logs
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="panel-flat p-3.5">
          <p className="text-[12.5px] font-medium t-fg">Prune older entries</p>
          <p className="hint mt-1">Keeps the newest rows and removes everything older than the retention window.</p>
          <Field label="Prune entries older than (days)" htmlFor="prune-days" error={pruneError} className="mt-2.5">
            <TextInput
              id="prune-days"
              value={pruneDays}
              inputMode="numeric"
              className="num !w-24"
              invalid={!pruneValid}
              onChange={(event) => onPruneDaysChange(event.target.value)}
            />
          </Field>
        </div>

        <div className="panel-flat p-3.5" style={{ borderColor: 'var(--err-border)' }}>
          <p className="text-[12.5px] font-medium" style={{ color: 'var(--err)' }}>
            Delete every row in <code className="mono">request_logs</code>
          </p>
          <p className="hint mt-1">
            This is irreversible and also removes the per-attempt history. Type <code className="mono">clear</code> to
            enable the danger action.
          </p>
          <TextInput
            className="mt-2.5"
            value={confirmPhrase}
            autoComplete="off"
            aria-label="Type clear to confirm deleting every log row"
            placeholder="clear"
            onChange={(event) => onConfirmPhraseChange(event.target.value)}
          />
        </div>
      </div>
    </Modal>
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

function RequestDetail({
  log,
  attempts,
  permalink,
  onPermalinkOpen,
}: {
  log: RequestLog;
  attempts: Attempt[];
  permalink: string;
  onPermalinkOpen: () => void;
}): ReactNode {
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
          <InfoRow
            label="Request id"
            value={
              <span className="inline-flex items-center gap-1.5">
                <CopyableId value={log.id} truncateAt={22} />
                <Link
                  to={permalink}
                  className="btn btn-ghost btn-sm"
                  title="Filter logs by this request id"
                  aria-label={`Filter logs by request id ${log.id}`}
                  onClick={onPermalinkOpen}
                >
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </Link>
              </span>
            }
          />
          <InfoRow label="Model" value={log.model ?? '—'} mono />
          <InfoRow label="Provider" value={log.providerName ?? log.providerId ?? '—'} />
          <InfoRow label="API key" value={log.keyName ?? '—'} />
          <InfoRow
            label="Timestamp"
            value={
              <span className="inline-flex items-center gap-1.5">
                <span className="num">{formatDateTime(log.ts)}</span>
                <CopyButton value={new Date(log.ts).toISOString()} label="Copy timestamp" />
              </span>
            }
          />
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
/**
 * WEB-22: sort affordance inside a `<th aria-sort>`. The button carries the click target
 * so the column stays keyboard operable while the header keeps its table semantics.
 */
function SortHeader({
  label,
  sortKey,
  sort,
  onSort,
  className = '',
}: {
  label: string;
  sortKey: LogSortKey;
  sort: LogSort;
  onSort: (key: LogSortKey) => void;
  className?: string;
}): ReactNode {
  const active = sort.key === sortKey;
  return (
    <button
      type="button"
      className={`inline-flex items-center gap-1 ${className}`}
      title={`Sort by ${label.toLowerCase()}`}
      onClick={() => onSort(sortKey)}
    >
      {label}
      {active ? (
        sort.dir === 'asc' ? (
          <ArrowUp className="h-3 w-3" aria-hidden />
        ) : (
          <ArrowDown className="h-3 w-3" aria-hidden />
        )
      ) : (
        <ArrowUpDown className="h-3 w-3 opacity-40" aria-hidden />
      )}
    </button>
  );
}
