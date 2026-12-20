import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { routeBoundaryKey } from '../../web/src/lib/route-key.js';
import { shouldRedirectOnUnauthorized } from '../../web/src/lib/unauthorized.js';
import {
  SNAPSHOT_KIND,
  SNAPSHOT_VERSION,
  decodeSnapshotContent,
} from '../../web/src/lib/settings-transfer.js';
import { summariseSyncResult } from '../../web/src/lib/sync-summary.js';
import { EMPTY_FORM as PROVIDER_EMPTY_FORM, validate as validateProvider } from '../../web/src/lib/provider-form.js';
import { EMPTY_FORM as MODEL_EMPTY_FORM, validateModelDraft } from '../../web/src/lib/model-form.js';
import { matchingSavedView } from '../../web/src/lib/saved-view-match.js';
import { isResourceErrorCurrent } from '../../web/src/lib/resource-state.js';
import { isToastPaused, nextToastInteraction } from '../../web/src/lib/toast-policy.js';
import {
  bucketPeriodLabel,
  requestsSeriesTitle,
  successRateSeries,
} from '../../web/src/lib/overview-series.js';
import {
  DEFAULT_LOG_FILTERS,
  epochMsToLocalInput,
  localInputToEpochMs,
  logFiltersToQuery,
  parseLogFilters,
  serializeLogFilters,
  validateAbsoluteRange,
  type LogFilters,
} from '../../web/src/lib/log-filter.js';
import {
  normalizeThemePreference,
  readStoredThemePreference,
  resolveTheme,
} from '../../web/src/lib/theme-preference.js';
import type { SyncProviderOutcome } from '../../web/src/lib/types.js';
import { dateTimeLocalValue, expiryFromInput, limitsFromFields } from '../../web/src/lib/key-form.js';

const webRoot = new URL('../../web/src/', import.meta.url);

function normalizeEol(source: string): string {
  return source.replace(/\r\n/g, '\n');
}

function readSource(relativePath: string): string {
  return normalizeEol(readFileSync(fileURLToPath(new URL(relativePath, webRoot)), 'utf8'));
}

const appShellSource = readSource('components/layout/AppShell.tsx');
const apiSource = readSource('lib/api.ts');
const settingsSource = readSource('pages/Settings.tsx');
const modelsSource = readSource('pages/Models.tsx');
const providersSource = readSource('pages/Providers.tsx');
const logsSource = readSource('pages/Logs.tsx');
const hooksSource = readSource('lib/hooks.ts');
const toastSource = readSource('components/ui/Toast.tsx');
const barsSource = readSource('components/charts/Bars.tsx');
const areaChartSource = readSource('components/charts/AreaChart.tsx');
const overviewSource = readSource('pages/Overview.tsx');
const themeToggleSource = readSource('components/layout/ThemeToggle.tsx');
const keysSource = readSource('pages/Keys.tsx');
const indexHtmlSource = normalizeEol(
  readFileSync(fileURLToPath(new URL('../../web/index.html', import.meta.url)), 'utf8'),
);

describe('F-01 API key expiry UI', () => {
  it('parses a future local expiry, allows clearing it, and rejects past/invalid input', () => {
    const now = new Date(2026, 5, 1, 12, 0, 0).getTime();
    expect(expiryFromInput('', now)).toEqual({ expiresAt: null });
    expect(expiryFromInput('2026-06-02T12:00', now)).toEqual({
      expiresAt: new Date(2026, 5, 2, 12, 0, 0).getTime(),
    });
    expect('error' in expiryFromInput('2026-05-31T12:00', now)).toBe(true);
    expect('error' in expiryFromInput('not-a-date', now)).toBe(true);
    const parsed = limitsFromFields('', '', '2026-06-02T12:00', now);
    expect(parsed.errors).toEqual({});
    expect(parsed.limits.expiresAt).toBe(new Date(2026, 5, 2, 12, 0, 0).getTime());
    expect(dateTimeLocalValue(parsed.limits.expiresAt)).toBe('2026-06-02T12:00');
    expect(dateTimeLocalValue(null)).toBe('');
  });

  it('surfaces expiry in Keys create/edit forms and the keys table', () => {
    expect(keysSource).toContain('key-expires-at');
    expect(keysSource).toContain('dateTimeLocalValue(key.expiresAt)');
    expect(keysSource).toContain('<th>Expires</th>');
  });
});

describe('F-03 audit filters and export UI', () => {
  it('wires audit filters, JSON/CSV export and pagination through the typed API', () => {
    expect(settingsSource).toContain('auditFilterQuery');
    expect(settingsSource).toContain('api.settings.auditExport(format, auditFilterQuery)');
    expect(settingsSource).toContain('id="audit-action"');
    expect(settingsSource).toContain('id="audit-actor"');
    expect(settingsSource).toContain('id="audit-from"');
    expect(settingsSource).toContain('id="audit-until"');
    expect(apiSource).toContain("auditExport(");
    expect(apiSource).toContain('/audit/export');
  });
});

/* ------------------------------------------------------- B-18 route remount */

describe('B-18 page boundary key', () => {
  it('B-18: query/replace navigations on the same route share one boundary key', () => {
    const first = { pathname: '/dashboard/logs', search: '?q=a', key: 'k1' };
    const second = { pathname: '/dashboard/logs', search: '?q=ab', key: 'k2' };
    expect(routeBoundaryKey(first)).toBe('/dashboard/logs');
    expect(routeBoundaryKey(first)).toBe(routeBoundaryKey(second));
    expect(routeBoundaryKey({ pathname: '/dashboard/models' })).not.toBe(routeBoundaryKey(first));
  });

  it('B-18: the shell keys the boundary by route identity, not the history entry', () => {
    expect(appShellSource).toContain('key={routeBoundaryKey(location)}');
    expect(appShellSource).not.toContain('key={location.key}');
  });
});

/* ------------------------------------------------ B-19 only expiry signs out */

describe('B-19 unauthorized redirect decision', () => {
  const envelope = (code: string): unknown => ({ error: { code, message: 'nope' } });

  it('B-19: only a session-expiry 401 redirects to login', () => {
    expect(shouldRedirectOnUnauthorized(401, envelope('unauthorized'))).toBe(true);
    expect(shouldRedirectOnUnauthorized(401, { code: 'unauthorized' })).toBe(true);
    expect(shouldRedirectOnUnauthorized(401, envelope('invalid_password'))).toBe(false);
    expect(shouldRedirectOnUnauthorized(401, null)).toBe(false);
    expect(shouldRedirectOnUnauthorized(401, 'Unauthorized')).toBe(false);
    expect(shouldRedirectOnUnauthorized(400, envelope('invalid_password'))).toBe(false);
  });

  it('B-19: the API layer applies the decision to plain and export fetches', () => {
    expect(apiSource).toContain("import { shouldRedirectOnUnauthorized } from './unauthorized.js';");
    expect(apiSource).toMatch(/shouldRedirectOnUnauthorized\(response\.status, payload\)/);
    // The export path must inspect a clone so the caller can still read the body.
    expect(apiSource).toContain('response.clone()');
    expect(apiSource).toMatch(/shouldRedirectOnUnauthorized\(response\.status,/);
  });

  it('B-19: transfer failures map to the password field or a form-level alert', () => {
    expect(settingsSource).toContain('transferErrorField(cause)');
    expect(settingsSource).toContain('setTransferError(message);');
    expect(settingsSource).toContain('setTransferFormError(message);');
    expect(settingsSource).toContain('invalid={Boolean(transferError)}');
  });
});

/* ----------------------------------------------- B-20 UTF-8 snapshot decode */

describe('B-20 snapshot file decoding', () => {
  function base64Utf8(text: string): string {
    return Buffer.from(text, 'utf8').toString('base64');
  }

  const snapshot = {
    kind: SNAPSHOT_KIND,
    version: SNAPSHOT_VERSION,
    exportedAt: 1_700_000_000_000,
    app: { name: 'opencode-router', version: '1.0.0' },
    settings: { upstream_user_agent: 'Café — opencode-router' },
    providers: [{ id: 'p-1', name: 'Phạm Văn Định', baseUrl: 'https://café.example/v1' }],
    models: [],
    apiKeys: [{ id: 'k-1', name: 'Khóa chính 🔑' }],
  };

  it('B-20: non-ASCII provider/model/key names survive the data-URL round-trip', () => {
    const result = decodeSnapshotContent(`data:application/json;base64,${base64Utf8(JSON.stringify(snapshot))}`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.snapshot.providers).toEqual(snapshot.providers);
    expect(result.snapshot.apiKeys).toEqual(snapshot.apiKeys);
    expect(result.snapshot.settings.upstream_user_agent).toBe('Café — opencode-router');
    expect(JSON.stringify(result.snapshot)).toContain('🔑');
  });

  it('B-20: malformed base64 and invalid UTF-8 still produce user-facing copy', () => {
    const notBase64 = decodeSnapshotContent('data:application/json;base64,not-base64!!');
    expect(notBase64.ok).toBe(false);
    const invalidUtf8 = decodeSnapshotContent(`data:application/json;base64,${Buffer.from([0xff, 0xfe, 0xfd]).toString('base64')}`);
    expect(invalidUtf8.ok).toBe(false);
    if (!invalidUtf8.ok) expect(invalidUtf8.error).toContain('decoded');
  });
});

/* ------------------------------------------------- B-21 model sync feedback */

describe('B-21 model sync summaries', () => {
  function provider(overrides: Partial<SyncProviderOutcome> = {}): SyncProviderOutcome {
    return {
      providerId: 'p-1',
      providerName: 'Provider',
      ok: true,
      warning: null,
      error: null,
      added: 2,
      updated: 1,
      removed: 0,
      total: 3,
      latencyMs: 12,
      ...overrides,
    };
  }

  const base = { added: 2, updated: 1, removed: 0, total: 3 };

  it('B-21: all-success reports a success toast with the counts', () => {
    const summary = summariseSyncResult({ ...base, providers: [provider()] });
    expect(summary.tone).toBe('success');
    expect(summary.title).toBe('Model catalog synced');
    expect(summary.message).toContain('2 added');
  });

  it('B-21: all providers failing is an error, not a success toast', () => {
    const summary = summariseSyncResult({
      ...base,
      providers: [provider({ ok: false, error: 'boom' }), provider({ ok: false, error: 'bang' })],
    });
    expect(summary.tone).toBe('error');
    expect(summary.title).toBe('Model sync failed');
    expect(summary.message).toContain('2 of 2 providers failed');
  });

  it('B-21: a partial failure is a warning that names the failed count', () => {
    const summary = summariseSyncResult({
      ...base,
      providers: [provider(), provider({ ok: false, error: 'boom' })],
    });
    expect(summary.tone).toBe('warning');
    expect(summary.title).toBe('Model sync partially failed');
    expect(summary.message).toContain('1 of 2 providers failed');
  });

  it('B-21: an unrecognized catalog warning is surfaced instead of a success toast', () => {
    const allProviders = summariseSyncResult({
      ...base,
      providers: [provider({ warning: 'no recognizable model list' })],
    });
    expect(allProviders.tone).toBe('warning');
    expect(allProviders.title).toBe('Model sync completed with warnings');
    expect(allProviders.message).toContain('no recognizable model list');

    const single = summariseSyncResult({ ...base, warning: 'upstream returned no model list' });
    expect(single.tone).toBe('warning');
    expect(single.message).toBe('upstream returned no model list');
  });

  it('B-21: both sync call sites use the shared summary and the picker renders load errors', () => {
    expect(modelsSource).toContain('summariseSyncResult(result)');
    expect(settingsSource).toContain('summariseSyncResult(result)');
    expect(modelsSource).toContain('providerResource.error');
    expect(modelsSource).toContain('onRetry={providerResource.refresh}');
  });
});

/* ------------------------------------- B-22 form validation and stale drafts */

describe('B-22 client validation parity', () => {
  it('B-22: provider priority mirrors the server 0..10000 integer bounds', () => {
    const valid = {
      ...PROVIDER_EMPTY_FORM,
      name: 'Provider',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test',
      priority: '0',
    };
    expect(validateProvider(valid, false)).toEqual({});
    expect(validateProvider({ ...valid, priority: '10000' }, false)).toEqual({});
    for (const priority of ['-1', '1.5', '10001', 'abc']) {
      expect(validateProvider({ ...valid, priority }, false).priority, priority).toBeDefined();
    }
  });

  it('B-22: model numeric fields reject negative and fractional values', () => {
    const draft = { ...MODEL_EMPTY_FORM, id: 'opencode/model' };
    expect(validateModelDraft(draft, false)).toEqual({});
    expect(validateModelDraft({ ...draft, contextLength: '0', maxOutputTokens: '4096' }, false)).toEqual({});
    expect(validateModelDraft({ ...draft, contextLength: '-1' }, false).contextLength).toBeDefined();
    expect(validateModelDraft({ ...draft, contextLength: '1.5' }, false).contextLength).toBeDefined();
    expect(validateModelDraft({ ...draft, maxOutputTokens: 'abc' }, false).maxOutputTokens).toBeDefined();
    expect(validateModelDraft({ ...draft, maxOutputTokens: '1e3' }, false).maxOutputTokens).toBeDefined();
    expect(validateModelDraft({ ...draft, id: ' ' }, false).id).toBeDefined();
  });

  it('B-22: Models uses the shared pure validator', () => {
    expect(modelsSource).toContain('validateModelDraft(form, editingId !== null)');
  });

  it('B-22: editing any provider draft clears the previous test result', () => {
    expect(providersSource).toContain('const updateForm = (patch: Partial<ProviderForm>): void => {');
    expect(providersSource).toContain('setTestResult(null);');
    // Field handlers must go through updateForm, not bypass it with a raw setForm.
    expect(providersSource).not.toMatch(/setForm\(\{ \.\.\.form/);
  });

  it('B-22: password errors bind to their own field, not always the new-password field', () => {
    expect(settingsSource).toContain('error={passwordErrors.current}');
    expect(settingsSource).toContain('error={passwordErrors.next}');
    expect(settingsSource).toContain('error={passwordErrors.confirm}');
    expect(settingsSource).toContain('passwordChangeErrorField(cause)');
    expect(settingsSource).toContain("{ current: message }");
    expect(settingsSource).toContain("{ form: message }");
  });
});

/* --------------------------------------- B-23 stale saved views / tail/error */

describe('B-23 stale dashboard state', () => {
  it('B-23: the active saved view is derived from the current URL filters', () => {
    const views = [
      { name: 'Errors', query: serializeLogFilters({ ...DEFAULT_LOG_FILTERS, ok: 'error' }).toString() },
      { name: 'Custom', query: serializeLogFilters({ ...DEFAULT_LOG_FILTERS, range: 'custom', from: '1000', to: '2000' }).toString() },
    ];
    expect(matchingSavedView(views, { ...DEFAULT_LOG_FILTERS, ok: 'error' })).toBe('Errors');
    expect(matchingSavedView(views, { ...DEFAULT_LOG_FILTERS, ok: 'error', search: 'x' })).toBe('');
    expect(matchingSavedView(views, { ...DEFAULT_LOG_FILTERS, range: 'custom', from: '1000', to: '2000' })).toBe('Custom');
    expect(matchingSavedView([], DEFAULT_LOG_FILTERS)).toBe('');
  });

  it('B-23: Logs no longer keeps selectedView as independent state', () => {
    expect(logsSource).not.toContain('const [selectedView, setSelectedView]');
    expect(logsSource).toContain('const selectedView = useMemo(() => matchingSavedView(views, filters), [views, filters]);');
    expect(logsSource).toContain('const pageRef = useRef(page);');
    expect(logsSource).toContain('pageRef.current = page;');
    expect(logsSource).toContain('if (pageRef.current === 1 && !document.hidden) {');
  });

  it('B-23: useResource only exposes an error belonging to the current dependencies', () => {
    expect(isResourceErrorCurrent(['r-1'], ['r-1'])).toBe(true);
    expect(isResourceErrorCurrent(['r-1'], ['r-2'])).toBe(false);
    expect(isResourceErrorCurrent(null, ['r-2'])).toBe(false);
    expect(hooksSource).toContain('isResourceErrorCurrent');
    expect(hooksSource).toContain('setErrorState(null);');
  });
});

/* ---------------------------------------------------- I-06 accessibility */

describe('I-06 dashboard accessibility and presentation polish', () => {
  it('I-06: toast hover and focus are tracked separately', () => {
    let state = { hovered: false, focused: false };
    expect(isToastPaused(state)).toBe(false);
    state = nextToastInteraction(state, 'hover', true);
    expect(isToastPaused(state)).toBe(true);
    state = nextToastInteraction(state, 'focus', true);
    state = nextToastInteraction(state, 'hover', false);
    expect(isToastPaused(state), 'focus keeps the toast paused').toBe(true);
    state = nextToastInteraction(state, 'focus', false);
    expect(isToastPaused(state)).toBe(false);
    expect(toastSource).toContain("hold(toast.id, 'hover', true)");
    expect(toastSource).toContain("hold(toast.id, 'hover', false)");
    expect(toastSource).toContain("hold(toast.id, 'focus', true)");
    expect(toastSource).toContain("hold(toast.id, 'focus', false)");
  });

  it('I-06: the mobile Logs filter disclosure exposes state and its panel id', () => {
    expect(logsSource).toContain('aria-expanded={filtersOpen}');
    expect(logsSource).toContain('aria-controls="log-filters-panel"');
    expect(logsSource).toContain('bodyId="log-filters-panel"');
  });

  it('I-06: ranked bars are non-interactive semantic content', () => {
    const ranked = barsSource.slice(barsSource.indexOf('export function RankedBars'));
    expect(ranked).not.toContain('<button');
    expect(ranked).not.toContain('disabled={');
    expect(ranked).toContain('<ul');
    expect(ranked).toContain('<li');
  });

  it('I-06: the area-chart tooltip honours formatValue, not a hardcoded formatter', () => {
    expect(areaChartSource).toContain('{formatValue(hovered.value)}');
    expect(areaChartSource).toContain('{formatValue(hovered.secondary ?? 0)}');
    expect(areaChartSource).not.toContain('{formatCompact(hovered.value)}');
  });

  it('I-06: the success-rate sparkline plots success, and the requests title follows the bucket', () => {
    expect(successRateSeries([
      { t: 0, requests: 10, errors: 1, tokens: 0 },
      { t: 1, requests: 4, errors: 4, tokens: 0 },
    ])).toEqual([0.9, 0]);
    expect(bucketPeriodLabel('1h')).toBe('minute');
    expect(requestsSeriesTitle('1h')).toBe('Requests per minute');
    expect(requestsSeriesTitle('6h')).toBe('Requests per 5 minutes');
    expect(requestsSeriesTitle('24h')).toBe('Requests per 10 minutes');
    expect(requestsSeriesTitle('7d')).toBe('Requests per hour');
    expect(requestsSeriesTitle('30d')).toBe('Requests per 6 hours');
    expect(overviewSource).toContain('successRateSeries(series)');
    expect(overviewSource).toContain('title={requestsSeriesTitle(windowKey)}');
  });

  it('I-06: diagnostics go through the typed API with retry/error handling', () => {
    expect(apiSource).toContain('diagnostics(signal?: AbortSignal): Promise<DiagnosticsResponse>');
    expect(settingsSource).toContain('api.diagnostics(signal)');
    expect(settingsSource).not.toContain('`${ADMIN_BASE}/diagnostics`');
    expect(settingsSource).toContain('diagnostics.error');
    expect(settingsSource).toContain('onRetry={diagnostics.refresh}');
    expect(settingsSource).toContain('const refreshSystem =');
    expect(settingsSource).toContain('onClick={refreshSystem}');
  });
});

/* ------------------------------------- F-02 custom absolute Logs time range */

describe('F-02 custom absolute Logs range', () => {
  const since = new Date(2026, 4, 17, 9, 0).getTime();
  const until = new Date(2026, 4, 17, 11, 30).getTime();

  const custom: LogFilters = {
    ...DEFAULT_LOG_FILTERS,
    range: 'custom',
    from: String(since),
    to: String(until),
  };

  it('F-02: an absolute range round-trips through the URL and maps to since/until', () => {
    const query = serializeLogFilters(custom).toString();
    expect(query).toContain('range=custom');
    expect(query).toContain(`from=${since}`);
    expect(query).toContain(`to=${until}`);
    expect(parseLogFilters(new URLSearchParams(query))).toEqual(custom);

    const mapped = logFiltersToQuery(custom, Date.now());
    expect(mapped.since).toBe(since);
    expect(mapped.until).toBe(until);
  });

  it('F-02: relative presets still resolve against the request clock', () => {
    const now = 1_700_000_000_000;
    const relative: LogFilters = { ...DEFAULT_LOG_FILTERS, range: '1h' };
    const mapped = logFiltersToQuery(relative, now);
    expect(mapped.since).toBe(now - 60 * 60_000);
    expect(mapped.until).toBeUndefined();
  });

  it('F-02: invalid custom ranges are reported and never sent to the API', () => {
    expect(validateAbsoluteRange('', '').ok).toBe(false);
    expect(validateAbsoluteRange('nope', String(until)).ok).toBe(false);
    expect(validateAbsoluteRange(String(since), 'nope').ok).toBe(false);
    expect(validateAbsoluteRange(String(until), String(since)).ok).toBe(false);
    expect(validateAbsoluteRange(String(since), String(since)).ok).toBe(false);
    expect(validateAbsoluteRange(String(since), String(until))).toMatchObject({ ok: true, since, until });

    const invalid: LogFilters = { ...DEFAULT_LOG_FILTERS, range: 'custom', from: 'nope', to: String(until) };
    const mapped = logFiltersToQuery(invalid);
    expect(mapped.since).toBeUndefined();
    expect(mapped.until).toBeUndefined();
    expect(parseLogFilters(new URLSearchParams('range=custom&from=nope&to=2000')).from).toBe('nope');
  });

  it('F-02: local datetime inputs convert to epoch ms and reject impossible dates', () => {
    const local = epochMsToLocalInput(since);
    expect(localInputToEpochMs(local)).toBe(since);
    // The input value is local wall-clock time, so assert the round-trip rather than a
    // UTC literal that depends on the runner's timezone.
    expect(localInputToEpochMs(epochMsToLocalInput(0))).toBe(0);
    expect(epochMsToLocalInput(0)).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    expect(localInputToEpochMs('2026-02-31T10:00')).toBeNull();
    expect(localInputToEpochMs('')).toBeNull();
    expect(epochMsToLocalInput(253_402_300_799_999 + 1)).toBe('');
    expect(validateAbsoluteRange('0', String(1)).ok).toBe(true);
  });

  it('F-02: Logs renders the custom controls and guards export/query mapping', () => {
    expect(logsSource).toContain("{ value: 'custom', label: 'Custom' }");
    expect(logsSource).toContain('id="log-from"');
    expect(logsSource).toContain('id="log-to"');
    expect(logsSource).toContain("type=\"datetime-local\"");
    expect(logsSource).toContain('validateAbsoluteRange(from, to)');
    expect(logsSource).toContain('customRangeError');
  });
});

/* ------------------------------------------------ F-04 tri-state theme */

describe('F-04 tri-state theme preference', () => {
  it('F-04: system/light/dark resolve and legacy values stay explicit', () => {
    expect(normalizeThemePreference(null)).toBe('system');
    expect(normalizeThemePreference('system')).toBe('system');
    expect(normalizeThemePreference('light')).toBe('light');
    expect(normalizeThemePreference('dark')).toBe('dark');
    expect(normalizeThemePreference('sepia')).toBe('system');

    expect(resolveTheme('system', 'light')).toBe('light');
    expect(resolveTheme('system', 'dark')).toBe('dark');
    expect(resolveTheme('light', 'dark')).toBe('light');
    expect(resolveTheme('dark', 'light')).toBe('dark');
  });

  it('F-04: stored legacy light/dark are preserved, unknown values fall back to system', () => {
    expect(readStoredThemePreference({ getItem: () => 'dark' })).toBe('dark');
    expect(readStoredThemePreference({ getItem: () => 'light' })).toBe('light');
    expect(readStoredThemePreference({ getItem: () => 'system' })).toBe('system');
    expect(readStoredThemePreference({ getItem: () => null })).toBeNull();
    expect(readStoredThemePreference({ getItem: () => 'bogus' })).toBeNull();
    expect(readStoredThemePreference(null)).toBeNull();
  });

  it('F-04: the toggle exposes three labelled pressed states', () => {
    for (const label of ['System theme', 'Light theme', 'Dark theme']) {
      expect(themeToggleSource).toContain(label);
    }
    expect(themeToggleSource).toContain('aria-pressed={preference === option.value}');
    expect(themeToggleSource).toContain("role=\"group\"");
    expect(themeToggleSource).toContain('setPreference(option.value)');
  });

  it('F-04: the CSP inline bootstrap is untouched and still reads the stored value', () => {
    // The inline script hash is pinned by the server CSP; keep its body stable.
    expect(indexHtmlSource).toContain("var stored = localStorage.getItem('okr-theme');");
    expect(indexHtmlSource).toContain("if (stored === 'light' || stored === 'dark') apply(stored === 'dark');");
    expect(indexHtmlSource).toContain("else apply(window.matchMedia('(prefers-color-scheme: dark)').matches);");
  });
});
