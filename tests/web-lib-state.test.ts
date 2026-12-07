import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOG_FILTERS,
  LOG_RANGE_MS,
  LOGS_ROUTE,
  logFiltersToQuery,
  logsHref,
  parseLogFilters,
  serializeLogFilters,
  type LogFilters,
} from '../web/src/lib/log-filter.js';
import { isAllSelected, pruneSelection } from '../web/src/lib/selection.js';
import { isSuccessRatePlaceholder, successRateValue } from '../web/src/lib/stats-view.js';
import { createScrollLock } from '../web/src/lib/scroll-lock.js';
import { authReducer, initialAuthState, type AuthState } from '../web/src/lib/auth-state.js';
import { planAnimation } from '../web/src/lib/animation.js';
import { nearestSeriesIndex } from '../web/src/lib/series.js';
import { isResourceStale, sameDeps } from '../web/src/lib/resource-state.js';
import { DEFAULTS, NUMERIC_SPECS, validateSettings } from '../web/src/lib/settings-form.js';
import {
  MAX_SNAPSHOT_BYTES,
  SNAPSHOT_KIND,
  SNAPSHOT_VERSION,
  decodeSnapshotContent,
  parseSnapshot,
  readSnapshotBody,
  snapshotDownloadFilename,
  snapshotFilename,
} from '../web/src/lib/settings-transfer.js';

describe('C-20 Logs filter serialisation', () => {
  const full: LogFilters = {
    surface: 'messages',
    ok: 'error',
    stream: 'stream',
    range: '24h',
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
    expect(MAX_SNAPSHOT_BYTES).toBe(8 * 1024 * 1024);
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
