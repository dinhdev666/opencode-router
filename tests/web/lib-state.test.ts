import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOG_FILTERS,
  LOG_RANGE_MS,
  LOGS_ROUTE,
  logFiltersToQuery,
  logsHref,
  parseLogFilters,
  serializeLogFilters,
  type LogFilters,
} from '../../web/src/lib/log-filter.js';
import { isAllSelected, pruneSelection } from '../../web/src/lib/selection.js';
import { isSuccessRatePlaceholder, successRateValue } from '../../web/src/lib/stats-view.js';
import { createScrollLock } from '../../web/src/lib/scroll-lock.js';
import { authReducer, initialAuthState, type AuthState } from '../../web/src/lib/auth-state.js';
import { planAnimation } from '../../web/src/lib/animation.js';
import { nearestSeriesIndex } from '../../web/src/lib/series.js';
import { isResourceStale, sameDeps } from '../../web/src/lib/resource-state.js';
import { DEFAULTS, NUMERIC_SPECS, computeDirtyKeys, validateSettings } from '../../web/src/lib/settings-form.js';
import {
  SECOND_SETTINGS,
  msToSeconds,
  sameValues,
  secondsToMs,
  toDisplaySettings,
  toServerSettings,
} from '../../web/src/lib/settings-units.js';
import { reconcileEnabledOverrides } from '../../web/src/lib/model-overrides.js';
import { EMPTY_FORM, buildPayload, formFromModel, withEfforts } from '../../web/src/lib/model-form.js';
import { copyWithFallback } from '../../web/src/lib/clipboard.js';
import { ariaSortFor, sortLogs, sortValue, toggleSort } from '../../web/src/lib/log-sort.js';
import { FEED_FALLBACK_BUCKET_MS, feedBuckets, mergeSeries } from '../../web/src/lib/overview-series.js';
import { describeBar, summariseBars, summariseSeries } from '../../web/src/lib/chart-summary.js';
import { TOAST_LIFETIME, nextToasts } from '../../web/src/lib/toast-policy.js';
import type { RequestLog, StatsSeriesPoint } from '../../web/src/lib/types.js';

/** Full `RequestLog` fixture: the log helpers take real rows, not shaped casts. */
function logRow(overrides: Partial<RequestLog> = {}): RequestLog {
  return {
    id: 'r-1',
    ts: 1_700_000_000_000,
    keyId: null,
    keyName: null,
    providerId: null,
    providerName: null,
    model: null,
    surface: 'chat',
    stream: false,
    status: 200,
    ok: true,
    errorCode: null,
    errorMessage: null,
    latencyMs: null,
    ttfbMs: null,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    attempts: 1,
    clientIp: null,
    userAgent: null,
    ...overrides,
  };
}
import {
  MAX_SNAPSHOT_BYTES,
  SNAPSHOT_KIND,
  SNAPSHOT_VERSION,
  decodeSnapshotContent,
  parseSnapshot,
  readSnapshotBody,
  snapshotDownloadFilename,
  snapshotFilename,
} from '../../web/src/lib/settings-transfer.js';

describe('C-20 Logs filter serialisation', () => {
  const full: LogFilters = {
    surface: 'messages',
    ok: 'error',
    stream: 'stream',
    range: '24h',
    from: '',
    to: '',
    model: 'flint 40b',
    providerId: 'p-1',
    keyId: 'k-1',
    search: 'boom & bang',
    page: 4,
    pageSize: 50,
    liveTail: true,
    timeMode: 'absolute',
  };

  it('C-20: filter → query-string → filter is an exact round-trip', () => {
    const queryString = serializeLogFilters(full).toString();
    expect(parseLogFilters(new URLSearchParams(queryString))).toEqual(full);
  });

  it('C-20: the absolute-time toggle round-trips and a bogus value falls back to relative', () => {
    const absolute = serializeLogFilters({ ...DEFAULT_LOG_FILTERS, timeMode: 'absolute' }).toString();
    expect(absolute).toBe('time=absolute');
    expect(parseLogFilters(new URLSearchParams(absolute)).timeMode).toBe('absolute');
    expect(parseLogFilters(new URLSearchParams('time=sideways')).timeMode).toBe('relative');
    expect(serializeLogFilters(DEFAULT_LOG_FILTERS).has('time')).toBe(false);
  });

  it('C-20: drill-down links point at the /dashboard/logs route and omit defaults', () => {
    expect(logsHref(DEFAULT_LOG_FILTERS)).toBe(LOGS_ROUTE);
    expect(logsHref({ ...DEFAULT_LOG_FILTERS, model: 'flint 40b', ok: 'error' })).toBe(
      `${LOGS_ROUTE}?ok=error&model=flint+40b`,
    );
    expect(logsHref({ ...DEFAULT_LOG_FILTERS, keyId: 'k-1', page: 3 })).toBe(`${LOGS_ROUTE}?key=k-1&page=3`);
  });

  it('C-20: defaults serialise to an empty query string', () => {
    expect(serializeLogFilters(DEFAULT_LOG_FILTERS).toString()).toBe('');
    expect(parseLogFilters(new URLSearchParams(''))).toEqual(DEFAULT_LOG_FILTERS);
  });

  it('C-20: unknown or malformed values fall back to defaults', () => {
    const parsed = parseLogFilters(
      new URLSearchParams('surface=weird&ok=nope&stream=x&range=99d&page=0&size=-3'),
    );
    expect(parsed.surface).toBe('all');
    expect(parsed.ok).toBe('all');
    expect(parsed.stream).toBe('all');
    expect(parsed.range).toBe('any');
    expect(parsed.page).toBe(1);
    expect(parsed.pageSize).toBe(DEFAULT_LOG_FILTERS.pageSize);
  });

  it('C-20: mapped API query resolves a relative range against the injected clock', () => {
    const now = 1_700_000_000_000;
    const query = logFiltersToQuery(full, now);
    expect(query.limit).toBe(50);
    expect(query.offset).toBe(3 * 50);
    expect(query.surface).toBe('messages');
    expect(query.ok).toBe(false);
    expect(query.stream).toBe(true);
    expect(query.model).toBe('flint 40b');
    expect(query.search).toBe('boom & bang');
    expect(query.since).toBe(now - LOG_RANGE_MS['24h']);
    expect(logFiltersToQuery(DEFAULT_LOG_FILTERS, now).since).toBeUndefined();
  });
});

describe('C-20 selection pruning', () => {
  it('C-02/C-20: ids missing from the visible set are dropped, order preserved', () => {
    expect(pruneSelection(['a', 'b', 'c'], ['a', 'c'])).toEqual(['a', 'c']);
  });

  it('C-20: duplicates collapse and an empty selection stays empty', () => {
    expect(pruneSelection(['a', 'a', 'b'], ['a', 'b'])).toEqual(['a', 'b']);
    expect(pruneSelection([], ['a'])).toEqual([]);
    expect(pruneSelection(['a'], [])).toEqual([]);
  });

  it('C-20: select-all only reports when every visible row is selected', () => {
    expect(isAllSelected(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(isAllSelected(['a'], ['a', 'b'])).toBe(false);
    expect(isAllSelected([], [])).toBe(false);
  });
});

describe('C-03/C-20 success-rate placeholder semantics', () => {
  it('C-20: in-flight stats never render a favourable default', () => {
    expect(successRateValue({ requests: 10, successRate: 1 }, { loading: true })).toBeNull();
    expect(isSuccessRatePlaceholder({ requests: 10, successRate: 1 }, { loading: true })).toBe(true);
  });

  it('C-20: an empty window is unknown, not 100%', () => {
    expect(successRateValue({ requests: 0, successRate: 1 })).toBeNull();
    expect(successRateValue(null)).toBeNull();
    expect(successRateValue(undefined)).toBeNull();
  });

  it('C-20: a real window returns the clamped fraction', () => {
    expect(successRateValue({ requests: 4, successRate: 0.75 })).toBe(0.75);
    expect(successRateValue({ requests: 4, successRate: 1.4 })).toBe(1);
    expect(successRateValue({ requests: 4, successRate: Number.NaN })).toBeNull();
  });
});

describe('C-17 modal scroll lock', () => {
  function fakeBody(overflow = 'auto'): { style: { overflow: string } } {
    return { style: { overflow } };
  }

  it('C-20: two opens then two closes restore the original overflow', () => {
    const body = fakeBody('auto');
    const lock = createScrollLock(body);
    const releaseFirst = lock.acquire();
    const releaseSecond = lock.acquire();
    expect(body.style.overflow).toBe('hidden');
    expect(lock.count()).toBe(2);
    releaseSecond();
    expect(body.style.overflow).toBe('hidden');
    releaseFirst();
    expect(body.style.overflow).toBe('auto');
    expect(lock.count()).toBe(0);
  });

  it('C-20: closing the first of two stacked modals keeps the page locked', () => {
    const body = fakeBody('');
    const lock = createScrollLock(body);
    const releaseFirst = lock.acquire();
    lock.acquire();
    releaseFirst();
    expect(body.style.overflow).toBe('hidden');
    expect(lock.count()).toBe(1);
  });

  it('C-20: a repeated release is a no-op and an empty original restores empty', () => {
    const body = fakeBody('');
    const lock = createScrollLock(body);
    const release = lock.acquire();
    release();
    release();
    expect(lock.count()).toBe(0);
    expect(body.style.overflow).toBe('');
  });
});

describe('C-12 auth state', () => {
  interface Session {
    user: string;
  }

  it('C-20: a 401 clears the session payload, not just the status', () => {
    let state = authReducer(initialAuthState<Session>(), {
      type: 'resolved',
      session: { user: 'operator' },
      authenticated: true,
    });
    expect(state.status).toBe('authenticated');
    state = authReducer(state, { type: 'unauthorized' });
    expect(state.status).toBe('anonymous');
    expect(state.session).toBeNull();
  });

  it('C-20: a successful re-login produces a fresh session', () => {
    let state: AuthState<Session> = { status: 'anonymous', session: { user: 'stale' } };
    state = authReducer(state, { type: 'resolved', session: { user: 'fresh' }, authenticated: true });
    expect(state.session).toEqual({ user: 'fresh' });
    expect(state.status).toBe('authenticated');
  });

  it('C-20: touch only promotes the loading state', () => {
    const loading = authReducer(initialAuthState<Session>(), { type: 'touch' });
    expect(loading.status).toBe('authenticated');
    const anonymous = authReducer<Session>({ status: 'anonymous', session: null }, { type: 'touch' });
    expect(anonymous.status).toBe('anonymous');
  });
});

describe('C-18 AnimatedNumber timing', () => {
  it('C-20: a reset-key change snaps to the target without an animation', () => {
    const plan = planAnimation({ from: 120, to: 40, resetKeyChanged: true, durationMs: 750 });
    expect(plan.animate).toBe(false);
    expect(plan.from).toBe(40);
    expect(plan.to).toBe(40);
  });

  it('C-20: a live increment still animates from the current value', () => {
    const plan = planAnimation({ from: 120, to: 140, durationMs: 750 });
    expect(plan.animate).toBe(true);
    expect(plan.from).toBe(120);
    expect(plan.to).toBe(140);
  });

  it('C-20: reduced motion and zero duration skip the rAF loop', () => {
    expect(planAnimation({ from: 0, to: 10, durationMs: 750, reducedMotion: true }).animate).toBe(false);
    expect(planAnimation({ from: 0, to: 10, durationMs: 0 }).animate).toBe(false);
  });

  it('C-20: a non-finite target is rendered as 0', () => {
    const plan = planAnimation({ from: 5, to: Number.NaN, durationMs: 750 });
    expect(plan.to).toBe(0);
    expect(plan.animate).toBe(false);
  });
});

describe('C-20 chart bucket selection', () => {
  const series = [{ t: 0 }, { t: 1_000 }, { t: 2_000 }];

  it('C-20: the nearest bucket wins', () => {
    expect(nearestSeriesIndex(series, 1_400)).toBe(1);
    expect(nearestSeriesIndex(series, 1_900)).toBe(2);
    expect(nearestSeriesIndex(series, -50)).toBe(0);
  });

  it('C-20: degenerate inputs return a usable index', () => {
    expect(nearestSeriesIndex([], 10)).toBe(0);
    expect(nearestSeriesIndex(series, Number.NaN)).toBe(0);
    expect(nearestSeriesIndex([{ t: 5 }], 9_999)).toBe(0);
  });
});

describe('W3 stale resource payload', () => {
  it('W3: dependency comparison is element-wise', () => {
    expect(sameDeps([], [])).toBe(true);
    expect(sameDeps(['24h'], ['24h'])).toBe(true);
    expect(sameDeps([1, 'a'], [1, 'a'])).toBe(true);
    expect(sameDeps(['24h'], ['1h'])).toBe(false);
    expect(sameDeps([1, 'a'], [1, 'b'])).toBe(false);
    expect(sameDeps(['a'], ['a', 'b'])).toBe(false);
  });

  it('W3: only a payload loaded for the current dependencies counts as fresh', () => {
    expect(isResourceStale(['24h'], ['1h'], true)).toBe(true);
    expect(isResourceStale(['1h'], ['1h'], true)).toBe(false);
    // No payload yet, or no completed load: nothing misleading can be rendered.
    expect(isResourceStale(null, ['1h'], true)).toBe(false);
    expect(isResourceStale(['24h'], ['1h'], false)).toBe(false);
  });
});

describe('W12 interrupted animation', () => {
  it('W12: a mid-flight retarget continues from the displayed value, not the old target', () => {
    const plan = planAnimation({ from: 120, displayed: 63.4, to: 40, durationMs: 750 });
    expect(plan.animate).toBe(true);
    expect(plan.from).toBe(63.4);
    expect(plan.to).toBe(40);
  });

  it('W12: an unknown displayed value falls back to the last target', () => {
    expect(planAnimation({ from: 120, displayed: Number.NaN, to: 40, durationMs: 750 }).from).toBe(120);
    expect(planAnimation({ from: 120, to: 40, durationMs: 750 }).from).toBe(120);
  });
});

describe('W14 upstream response size cap', () => {
  it('W14: the client mirror matches the server bounds in src/admin/settings.ts', () => {
    const spec = NUMERIC_SPECS.upstream_response_max_bytes;
    expect(spec).toBeDefined();
    expect(spec?.min).toBe(0);
    expect(spec?.max).toBe(1_073_741_824);
    expect(spec?.zeroOrMin).toBe(1_024);
    expect(DEFAULTS.upstream_response_max_bytes).toBe('0');
  });

  it('W14: 0 means unlimited, a sub-1 KiB cap is rejected and a real cap passes', () => {
    const withBytes = (value: string): string | undefined =>
      validateSettings({ ...DEFAULTS, upstream_response_max_bytes: value }).upstream_response_max_bytes;
    expect(withBytes('0')).toBeUndefined();
    expect(withBytes('1')).toBeDefined();
    expect(withBytes('1023')).toBeDefined();
    expect(withBytes('1024')).toBeUndefined();
    expect(withBytes('1073741824')).toBeUndefined();
    expect(withBytes('1073741825')).toBeDefined();
    expect(withBytes('')).toBeDefined();
    expect(withBytes('5abc')).toBeDefined();
  });
});

describe('settings backup/restore snapshot policy', () => {
  const valid = {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    exportedAt: 1_700_000_000_000,
    app: { name: 'opencode-router', version: '1.0.0' },
    settings: { log_retention_days: '3' },
    providers: [{ id: 'p-1' }],
    models: [],
    apiKeys: [],
  };

  it('downloads are named from the export timestamp with zero padding', () => {
    const filename = snapshotFilename(new Date(2026, 0, 5, 7, 8, 9).getTime());
    expect(filename).toBe('opencode-router-settings-20260105-070809.json');
  });

  it('the server filename wins and a missing header falls back to the body timestamp', () => {
    const fromServer = snapshotDownloadFilename('opencode-router-settings-20260101-000000.json', valid, 0);
    expect(fromServer).toBe('opencode-router-settings-20260101-000000.json');
    expect(snapshotDownloadFilename('  ', valid, 0)).toBe(snapshotFilename(valid.exportedAt));
    // A body without a usable timestamp still produces a filename instead of `undefined`.
    expect(snapshotDownloadFilename(null, { kind: SNAPSHOT_KIND }, 0)).toBe(snapshotFilename(0));
  });

  it('accepts a complete v1 envelope and hands the arrays on untouched', () => {
    const result = parseSnapshot(valid);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.providers).toBe(valid.providers);
    expect(result.snapshot.settings.log_retention_days).toBe('3');
  });

  it('refuses anything that is not a v1 settings envelope', () => {
    for (const value of [null, 'x', 42, [valid], { ...valid, kind: 'other' }, { ...valid, version: 2 }]) {
      const result = parseSnapshot(value);
      expect(result.ok, JSON.stringify(value)).toBe(false);
    }
  });

  it('names the missing section instead of sending an incomplete snapshot', () => {
    for (const field of ['settings', 'providers', 'models', 'apiKeys'] as const) {
      const partial: Record<string, unknown> = { ...valid };
      delete partial[field];
      const result = parseSnapshot(partial);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(field);
    }
  });

  it('reports unreadable file content as copy, never as a thrown SyntaxError', () => {
    const notJson = readSnapshotBody('{not json');
    expect(notJson.ok).toBe(false);
    if (!notJson.ok) expect(notJson.error).toContain('not valid JSON');

    const truncated = decodeSnapshotContent(`data:application/json;base64,${btoa('{"kind":')}`);
    expect(truncated.ok).toBe(false);

    const notBase64 = decodeSnapshotContent('data:application/json;base64,not-base64!!');
    expect(notBase64.ok).toBe(false);

    const roundTrip = decodeSnapshotContent(`data:application/json;base64,${btoa(JSON.stringify(valid))}`);
    expect(roundTrip.ok).toBe(true);
  });

  it('the client ceiling stays well under the admin route body limit', () => {
    expect(MAX_SNAPSHOT_BYTES).toBe(16 * 1024 * 1024);
  });
});

describe('log retention default', () => {
  it('documents 3 days of request logs while audit retention stays at 90', () => {
    expect(DEFAULTS.log_retention_days).toBe('3');
    expect(DEFAULTS.audit_retention_days).toBe('90');
    expect(NUMERIC_SPECS.log_retention_days?.hint).toContain('3 days by default');
    expect(NUMERIC_SPECS.log_retention_days?.min).toBe(1);
    expect(NUMERIC_SPECS.log_retention_days?.max).toBe(3650);
  });
});

describe('catalog sync defaults', () => {
  it('ships automatic sync off and a three-hour interval', () => {
    // The server seeds the same values (`DEFAULT_AUTO_SYNC_MODELS`/`..._INTERVAL_MS`);
    // the dashboard mirror is what a fresh install renders before /settings answers.
    expect(DEFAULTS.auto_sync_models).toBe('false');
    expect(DEFAULTS.model_sync_interval_ms).toBe('10800'); // seconds
    expect(NUMERIC_SPECS.model_sync_interval_ms?.hint).toContain('3 hours');
    expect(NUMERIC_SPECS.model_sync_interval_ms?.min).toBe(30);
    expect(NUMERIC_SPECS.model_sync_interval_ms?.max).toBe(86400);
  });
});

/* ---------------------------------------------- A14 / A15 / A16 / A17 / A19 */

describe('A14 settings dirty keys cannot be derived without the server baseline', () => {
  it('A14: a null baseline yields no dirty keys, so nothing can be PATCHed', () => {
    // The regression: `settings = serverSettings ?? DEFAULTS` made a client-seeded draft
    // look dirty for every key whose live value differs from the client default.
    expect(computeDirtyKeys(null, null)).toEqual([]);
    expect(computeDirtyKeys({ ...DEFAULTS }, null)).toEqual([]);
    expect(computeDirtyKeys(null, { ...DEFAULTS })).toEqual([]);
  });

  it('A14: dirty keys are computed against the loaded server payload', () => {
    const server = { ...DEFAULTS, request_timeout_ms: '900', log_retention_days: '30' };
    const draft = { ...server, log_retention_days: '7' };
    expect(computeDirtyKeys(draft, server)).toEqual(['log_retention_days']);
    expect(computeDirtyKeys(server, server)).toEqual([]);
    // Hydrating with the client DEFAULTS against a real payload lists only the keys whose
    // live value differs — exactly the accidental overwrite this helper now prevents by
    // returning `[]` until the payload exists.
    expect(computeDirtyKeys({ ...DEFAULTS }, server)).toEqual(['request_timeout_ms', 'log_retention_days']);
  });

  it('A14: a server-only key is never reported as a client change', () => {
    const server = { ...DEFAULTS, future_setting: 'x' };
    expect(computeDirtyKeys({ ...DEFAULTS }, server)).toEqual([]);
  });
});

describe('B5 Settings seconds↔ms conversion', () => {
  it('B5: only the documented keys convert; other values pass through untouched', () => {
    expect([...SECOND_SETTINGS].sort()).toEqual([
      'model_sync_interval_ms',
      'provider_cooldown_ms',
      'request_timeout_ms',
      'stream_idle_timeout_ms',
    ]);
    const server = { rotation_strategy: 'priority', provider_cooldown_ms: '60000', log_retention_days: '3' };
    expect(toDisplaySettings(server)).toEqual({
      rotation_strategy: 'priority',
      provider_cooldown_ms: '60',
      log_retention_days: '3',
    });
    expect(toServerSettings({ provider_cooldown_ms: '60', rotation_strategy: 'priority' })).toEqual({
      provider_cooldown_ms: '60000',
      rotation_strategy: 'priority',
    });
  });

  it('B5: rounding is explicit and non-numeric values become empty, never NaN', () => {
    expect(msToSeconds('1500')).toBe('2');
    expect(msToSeconds('1499')).toBe('1');
    // `Number('') === 0`, so an emptied field maps to zero; the form rejects it before Save.
    expect(msToSeconds('')).toBe('0');
    expect(secondsToMs('')).toBe('0');
    expect(msToSeconds('abc')).toBe('');
    expect(msToSeconds('Infinity')).toBe('');
    expect(secondsToMs('1.5')).toBe('1500');
    expect(secondsToMs('nope')).toBe('');
  });

  it('B5: round-tripping a whole-second value is lossless', () => {
    const display = toDisplaySettings({ request_timeout_ms: '600000' });
    expect(display.request_timeout_ms).toBe('600');
    expect(toServerSettings(display).request_timeout_ms).toBe('600000');
  });

  it('B5: sameValues compares the union of both key sets', () => {
    expect(sameValues({ a: '1' }, { a: '1' })).toBe(true);
    expect(sameValues({ a: '1' }, { a: '1', b: '2' })).toBe(false);
    expect(sameValues({ a: '1' }, { a: '2' })).toBe(false);
  });
});

describe('A15 optimistic enable overrides survive a stale payload', () => {
  const rows = [
    { id: 'm-1', enabled: false },
    { id: 'm-2', enabled: true },
  ];

  it('A15: an override stays while the payload still reports the pre-PATCH value', () => {
    const overrides = { 'm-1': true };
    expect(reconcileEnabledOverrides(overrides, rows)).toBe(overrides);
  });

  it('A15: the override is dropped once the payload agrees', () => {
    expect(reconcileEnabledOverrides({ 'm-1': true }, [{ id: 'm-1', enabled: true }])).toEqual({});
    expect(reconcileEnabledOverrides({ 'm-2': false }, [{ id: 'm-2', enabled: false }])).toEqual({});
  });

  it('A15: an override for a row that no longer exists is dropped', () => {
    expect(reconcileEnabledOverrides({ gone: true }, rows)).toEqual({});
  });

  it('A15: no overrides returns the same object (no re-render churn per poll)', () => {
    const overrides = {};
    expect(reconcileEnabledOverrides(overrides, rows)).toBe(overrides);
    expect(reconcileEnabledOverrides({ 'm-1': true }, [{ id: 'm-1', enabled: false }])).toEqual({ 'm-1': true });
  });
});

describe('B5 Model form payload', () => {
  it('B5: empty numeric fields become null and the name falls back to the id', () => {
    const payload = buildPayload({ ...EMPTY_FORM, id: 'opencode/flint-40b-free', contextLength: '  ' });
    expect(payload.name).toBe('opencode/flint-40b-free');
    expect(payload.contextLength).toBeNull();
    expect(payload.maxOutputTokens).toBeNull();
    expect(payload.contextLength).not.toBe(0);
  });

  it('B5: empty modalities are coerced to text on both sides', () => {
    const payload = buildPayload({ ...EMPTY_FORM, input: [], output: [] });
    expect(payload.capabilities?.input).toEqual(['text']);
    expect(payload.capabilities?.output).toEqual(['text']);
  });

  it('B5: reasoning off prunes the efforts and the default effort', () => {
    const payload = buildPayload({
      ...EMPTY_FORM,
      reasoningSupported: false,
      efforts: ['low', 'high'],
      defaultEffort: 'low',
    });
    expect(payload.reasoning).toEqual({ supported: false, efforts: [], defaultEffort: null });
  });

  it('B5: a default effort outside the supported list is sent as null', () => {
    expect(
      buildPayload({ ...EMPTY_FORM, reasoningSupported: true, efforts: ['high'], defaultEffort: 'low' }).reasoning,
    ).toEqual({ supported: true, efforts: ['high'], defaultEffort: null });
    expect(
      buildPayload({ ...EMPTY_FORM, reasoningSupported: true, efforts: ['high'], defaultEffort: 'high' }).reasoning,
    ).toEqual({ supported: true, efforts: ['high'], defaultEffort: 'high' });
  });

  it('B5: withEfforts clears a default effort that is no longer supported', () => {
    const form = { ...EMPTY_FORM, reasoningSupported: true, efforts: ['low', 'high'], defaultEffort: 'low' };
    expect(withEfforts(form, ['high']).defaultEffort).toBe('');
    expect(withEfforts(form, ['low', 'high']).defaultEffort).toBe('low');
  });

  it('B5: formFromModel round-trips null numerics to empty strings', () => {
    const form = formFromModel({
      id: 'm-1',
      name: 'M',
      providerId: null,
      contextLength: null,
      maxOutputTokens: 4096,
      capabilities: { tools: true, temperature: false, input: ['text'], output: ['text'] },
      reasoning: { supported: false, efforts: [], defaultEffort: null },
      enabled: false,
      source: 'manual',
      createdAt: 0,
      updatedAt: 0,
    });
    expect(form.contextLength).toBe('');
    expect(form.maxOutputTokens).toBe('4096');
    expect(form.enabled).toBe(false);
  });
});

describe('A16 clipboard copy failure semantics', () => {
  it('A16: the Clipboard API result decides success', async () => {
    const writeText = vi.fn(async () => undefined);
    await expect(copyWithFallback('sk-1', { clipboard: { writeText } })).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('sk-1');
  });

  it('A16: a rejected clipboard request falls back to the legacy path', async () => {
    const legacyCopy = vi.fn(() => true);
    await expect(
      copyWithFallback('sk-1', {
        clipboard: { writeText: async () => Promise.reject(new Error('NotAllowedError')) },
        legacyCopy,
      }),
    ).resolves.toBe(true);
    expect(legacyCopy).toHaveBeenCalledWith('sk-1');
  });

  it('A16: both paths failing reports false and never rejects', async () => {
    await expect(
      copyWithFallback('sk-1', {
        clipboard: { writeText: async () => Promise.reject(new Error('NotAllowedError')) },
        legacyCopy: () => false,
      }),
    ).resolves.toBe(false);
    await expect(copyWithFallback('sk-1', {})).resolves.toBe(false);
    await expect(
      copyWithFallback('sk-1', {
        legacyCopy: () => {
          throw new Error('execCommand is not a function');
        },
      }),
    ).resolves.toBe(false);
  });

  it('A16: a legacy throw after a clipboard rejection is still a clean false', async () => {
    const result = await copyWithFallback('sk-1', {
      clipboard: { writeText: async () => Promise.reject(new Error('denied')) },
      legacyCopy: () => {
        throw new Error('denied');
      },
    });
    expect(result).toBe(false);
  });
});

describe('B5 Logs sorting', () => {
  // Already in the server order (ts desc).
  const rows = [
    logRow({ id: 'slow', ts: 300, latencyMs: 900, totalTokens: 5, status: 500 }),
    logRow({ id: 'mid', ts: 200, latencyMs: null, totalTokens: 20, status: 404 }),
    logRow({ id: 'fast', ts: 100, latencyMs: 10, totalTokens: 50, status: 200 }),
  ];

  it('B5: the server order (ts desc) is kept untouched', () => {
    expect(sortLogs(rows, { key: 'ts', dir: 'desc' }).map((row) => row.id)).toEqual(['slow', 'mid', 'fast']);
  });

  it('B5: null values always sort last, in both directions', () => {
    expect(sortLogs(rows, { key: 'latencyMs', dir: 'asc' }).map((row) => row.id)).toEqual(['fast', 'slow', 'mid']);
    expect(sortLogs(rows, { key: 'latencyMs', dir: 'desc' }).map((row) => row.id)).toEqual(['slow', 'fast', 'mid']);
  });

  it('B5: direction flips the ordering of real values', () => {
    expect(sortLogs(rows, { key: 'totalTokens', dir: 'asc' }).map((row) => row.id)).toEqual(['slow', 'mid', 'fast']);
    expect(sortLogs(rows, { key: 'totalTokens', dir: 'desc' }).map((row) => row.id)).toEqual(['fast', 'mid', 'slow']);
    expect(sortValue(rows[0]!, 'status')).toBe(500);
  });

  it('B5: a header click starts a new column descending and flips the active one', () => {
    expect(toggleSort({ key: 'ts', dir: 'desc' }, 'status')).toEqual({ key: 'status', dir: 'desc' });
    expect(toggleSort({ key: 'status', dir: 'desc' }, 'status')).toEqual({ key: 'status', dir: 'asc' });
    expect(ariaSortFor({ key: 'status', dir: 'asc' }, 'status')).toBe('ascending');
    expect(ariaSortFor({ key: 'status', dir: 'asc' }, 'ts')).toBe('none');
  });

  it('B5: the input array is not mutated and ties keep their order', () => {
    const tied = [logRow({ id: 'a', status: 200 }), logRow({ id: 'b', status: 200 })];
    const sorted = sortLogs(tied, { key: 'status', dir: 'asc' });
    expect(sorted.map((row) => row.id)).toEqual(['a', 'b']);
    expect(tied.map((row) => row.id)).toEqual(['a', 'b']);
  });
});

describe('B5 Overview feed buckets and live merge', () => {
  function point(t: number, requests: number, errors: number, tokens = 0): StatsSeriesPoint {
    return { t, requests, errors, tokens };
  }

  it('B5: the feed is counted into aligned buckets, sorted oldest first', () => {
    const buckets = feedBuckets(
      [
        logRow({ ts: 12_000, ok: true, totalTokens: 3 }),
        logRow({ ts: 12_500, ok: false, totalTokens: 4 }),
        logRow({ ts: 25_000, ok: true, totalTokens: 5 }),
      ],
      5_000,
    );
    expect(buckets).toEqual([point(10_000, 2, 1, 7), point(25_000, 1, 0, 5)]);
    expect(feedBuckets([], 5_000)).toEqual([]);
  });

  it('B5: an empty server series falls back to 5 s buckets from the feed', () => {
    expect(FEED_FALLBACK_BUCKET_MS).toBe(5_000);
    const merged = mergeSeries([], [logRow({ ts: 12_000, ok: true, totalTokens: 1 })]);
    expect(merged).toEqual([point(10_000, 1, 0, 1)]);
  });

  it('B5: live observations are merged with Math.max, never summed', () => {
    const series = [point(0, 10, 1), point(60_000, 4, 0)];
    const feed = [
      logRow({ ts: 61_000, ok: false, totalTokens: 0 }),
      logRow({ ts: 62_000, ok: false, totalTokens: 0 }),
    ];
    expect(mergeSeries(series, feed)[1]).toEqual(point(60_000, 4, 2));
    // A server bucket that already counted more than the feed keeps its larger value.
    expect(mergeSeries(series, [logRow({ ts: 61_000, ok: true, totalTokens: 0 })])[1]).toEqual(
      point(60_000, 4, 0),
    );
  });

  it('B5: a feed with nothing in the newest bucket leaves the series untouched', () => {
    const series = [point(0, 10, 1), point(60_000, 4, 0)];
    expect(mergeSeries(series, [logRow({ ts: 1_000, ok: true, totalTokens: 0 })])).toEqual(series);
  });
});

describe('A17 chart value summaries', () => {
  it('A17: a bar summary names every label and value', () => {
    const data = [
      { label: '200', value: 12 },
      { label: '500', value: 3 },
    ];
    expect(summariseBars(data, String)).toBe('200: 12; 500: 3');
    expect(summariseBars([], String)).toBe('no data');
    expect(describeBar(data[1]!, String)).toBe('500: 3');
  });

  it('A17: a series summary carries totals, peak and the newest bucket', () => {
    const points = [
      { t: 0, value: 10, secondary: 1 },
      { t: 60_000, value: 4, secondary: 2 },
    ];
    const summary = summariseSeries(points, {
      formatValue: (value) => String(value),
      formatLabel: (t) => `t+${t / 1000}`,
      primaryLabel: 'Requests',
      secondaryLabel: 'Errors',
    });
    expect(summary).toContain('14 total');
    expect(summary).toContain('10 peak');
    expect(summary).toContain('latest 4 at t+60');
    expect(summary).toContain('Errors total 3, latest 2');
  });

  it('A17: an empty series and a single point are still summarised', () => {
    expect(summariseSeries([], { formatValue: String, formatLabel: String })).toBe(
      'Requests over time: no data in this window.',
    );
    const single = summariseSeries([{ t: 5, value: 7 }], { formatValue: String, formatLabel: String });
    expect(single).toContain('7 total');
    expect(single).not.toContain('Errors');
  });
});

describe('A19 toast eviction policy', () => {
  it('A19: the oldest toast is evicted past the cap and its id is reported', () => {
    const current = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }];
    const { visible, evicted } = nextToasts(current, { id: 5 });
    expect(visible.map((toast) => toast.id)).toEqual([2, 3, 4, 5]);
    expect(evicted).toEqual([1]);
  });

  it('A19: nothing is evicted while the cap is not exceeded', () => {
    const { visible, evicted } = nextToasts([{ id: 1 }], { id: 2 });
    expect(visible.map((toast) => toast.id)).toEqual([1, 2]);
    expect(evicted).toEqual([]);
  });

  it('A19: error toasts are the longest lived', () => {
    expect(TOAST_LIFETIME.error).toBeGreaterThan(TOAST_LIFETIME.warning);
    expect(TOAST_LIFETIME.error).toBeGreaterThan(TOAST_LIFETIME.success);
  });
});

describe('C2 embeddings surface in the Logs filter', () => {
  it('C2: embeddings is a selectable surface and round-trips through the URL', () => {
    const filters: LogFilters = { ...DEFAULT_LOG_FILTERS, surface: 'embeddings' };
    expect(serializeLogFilters(filters).get('surface')).toBe('embeddings');
    expect(parseLogFilters(new URLSearchParams('surface=embeddings')).surface).toBe('embeddings');
    expect(logFiltersToQuery(filters).surface).toBe('embeddings');
    expect(logsHref(filters)).toBe(`${LOGS_ROUTE}?surface=embeddings`);
  });
});
