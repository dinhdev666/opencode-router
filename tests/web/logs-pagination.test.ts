import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LOG_FILTERS,
  DEFAULT_LOG_PAGE_SIZE,
  LOG_OFFSET_MAX,
  LOG_PAGE_SIZE_MAX,
  LOG_PAGE_SIZE_MIN,
  logFiltersToQuery,
  maxLogPage,
  normalizeLogPage,
  normalizeLogPageSize,
  parseLogFilters,
  serializeLogFilters,
} from '../../web/src/lib/log-filter.js';
import { MAX_PAGE_SIZE, pageSizeOptions } from '../../web/src/lib/pagination.js';

/**
 * Windows checkouts can materialize CRLF even though the blobs are LF; the source patterns
 * below are anchored on `\n`, so normalize before matching.
 */
function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

const logsSource = readSource('../../web/src/pages/Logs.tsx');
const adminUtilSource = readSource('../../src/admin/util.ts');

describe('P07 Logs server bounds', () => {
  it('P07: the client mirror matches the admin API parser in src/admin/util.ts', () => {
    expect(LOG_PAGE_SIZE_MIN).toBe(1);
    expect(LOG_PAGE_SIZE_MAX).toBe(500);
    expect(MAX_PAGE_SIZE).toBe(LOG_PAGE_SIZE_MAX);
    expect(LOG_OFFSET_MAX).toBe(1_000_000);
    // Drift guard: the server side must still parse the same bounds this module mirrors.
    expect(adminUtilSource).toContain("queryInt(query.limit, 'limit', 1, 500)");
    expect(adminUtilSource).toContain("queryInt(query.offset, 'offset', 0, 1_000_000)");
  });

  it('P07: a size inside 1..500 is kept and anything else falls back to the default', () => {
    expect(normalizeLogPageSize(1)).toBe(1);
    expect(normalizeLogPageSize(25)).toBe(25);
    expect(normalizeLogPageSize(500)).toBe(500);
    for (const value of [0, -3, 501, 1000, 2.5, Number.NaN, Number.POSITIVE_INFINITY, -0]) {
      expect(normalizeLogPageSize(value), String(value)).toBe(DEFAULT_LOG_PAGE_SIZE);
    }
  });

  it('P07: a page is only accepted while its offset stays inside the server ceiling', () => {
    expect(maxLogPage(25)).toBe(40_001);
    expect(maxLogPage(500)).toBe(2_001);
    // An out-of-range size is normalized first, so its page bound follows the default size.
    expect(maxLogPage(1000)).toBe(maxLogPage(DEFAULT_LOG_PAGE_SIZE));

    expect(normalizeLogPage(1, 25)).toBe(1);
    expect(normalizeLogPage(40_001, 25)).toBe(40_001);
    expect(normalizeLogPage(40_002, 25)).toBe(1);
    expect(normalizeLogPage(2_001, 500)).toBe(2_001);
    expect(normalizeLogPage(2_002, 500)).toBe(1);
    for (const value of [0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(normalizeLogPage(value, 25), String(value)).toBe(1);
    }
  });

  it('P07: an edited ?size=1000 falls back to a valid size instead of a 400', () => {
    const parsed = parseLogFilters(new URLSearchParams('size=1000&page=3'));
    expect(parsed.pageSize).toBe(DEFAULT_LOG_PAGE_SIZE);
    expect(parsed.page).toBe(3);
    const query = logFiltersToQuery(parsed);
    expect(query.limit).toBe(DEFAULT_LOG_PAGE_SIZE);
    expect(query.offset).toBe(2 * DEFAULT_LOG_PAGE_SIZE);

    expect(parseLogFilters(new URLSearchParams('size=501')).pageSize).toBe(DEFAULT_LOG_PAGE_SIZE);
    expect(parseLogFilters(new URLSearchParams('size=500')).pageSize).toBe(500);
    expect(parseLogFilters(new URLSearchParams('size=')).pageSize).toBe(DEFAULT_LOG_PAGE_SIZE);
  });

  it('P07: a hand-edited out-of-range page falls back to the first page', () => {
    // Default size 25: page 40001 is the last page whose offset fits, 40002 is not.
    expect(parseLogFilters(new URLSearchParams('page=40001')).page).toBe(40_001);
    expect(parseLogFilters(new URLSearchParams('page=40002')).page).toBe(1);
    // The bound moves with the page size.
    expect(parseLogFilters(new URLSearchParams('size=500&page=2001')).page).toBe(2_001);
    expect(parseLogFilters(new URLSearchParams('size=500&page=2002')).page).toBe(1);
    expect(parseLogFilters(new URLSearchParams('page=-4')).page).toBe(1);
  });

  it('P07: every parsed filter maps to a query the admin API accepts', () => {
    const pages = ['', 'page=1', 'page=40001', 'page=40002', 'page=999999'];
    const sizes = ['', 'size=1', 'size=25', 'size=500', 'size=501', 'size=1000'];
    for (const page of pages) {
      for (const size of sizes) {
        const query = logFiltersToQuery(parseLogFilters(new URLSearchParams(`${size}&${page}`)));
        expect(query.limit).toBeGreaterThanOrEqual(LOG_PAGE_SIZE_MIN);
        expect(query.limit).toBeLessThanOrEqual(LOG_PAGE_SIZE_MAX);
        expect(query.offset).toBeGreaterThanOrEqual(0);
        expect(query.offset).toBeLessThanOrEqual(LOG_OFFSET_MAX);
      }
    }
  });

  it('P07: a filter state assembled outside the URL parser is clamped at the query boundary', () => {
    expect(logFiltersToQuery({ ...DEFAULT_LOG_FILTERS, pageSize: 1000 })).toMatchObject({ limit: 25, offset: 0 });
    expect(logFiltersToQuery({ ...DEFAULT_LOG_FILTERS, pageSize: 0 })).toMatchObject({ limit: 25, offset: 0 });
    expect(logFiltersToQuery({ ...DEFAULT_LOG_FILTERS, pageSize: 50, page: 99_999 })).toMatchObject({
      limit: 50,
      offset: 0,
    });
    expect(logFiltersToQuery({ ...DEFAULT_LOG_FILTERS, page: -2 })).toMatchObject({ limit: 25, offset: 0 });
    expect(logFiltersToQuery({ ...DEFAULT_LOG_FILTERS, pageSize: 500, page: 2_001 })).toMatchObject({
      limit: 500,
      offset: 1_000_000,
    });
  });

  it('P07: a valid deep page still round-trips through the URL', () => {
    const deep = { ...DEFAULT_LOG_FILTERS, pageSize: 500, page: 2_001 };
    const parsed = parseLogFilters(serializeLogFilters(deep));
    expect(parsed).toEqual(deep);
    expect(logFiltersToQuery(parsed)).toMatchObject({ limit: 500, offset: 1_000_000 });
  });
});

describe('P07 page-size presets', () => {
  const presets = [10, 25, 50, 100];

  it('P07: a former 1000 preset is never offered to the selector', () => {
    expect(pageSizeOptions(presets, 1000)).toEqual(presets);
    expect(pageSizeOptions([10, 25, 50, 100, 1000], 25)).toEqual(presets);
    expect(pageSizeOptions(presets, 500)).toEqual([10, 25, 50, 100, 500]);
    expect(pageSizeOptions(presets, 501)).toEqual(presets);
  });

  it('P07: the Logs selector receives the already-normalized size', () => {
    const parsed = parseLogFilters(new URLSearchParams('size=1000'));
    expect(pageSizeOptions(presets, parsed.pageSize)).toContain(parsed.pageSize);
  });
});

describe('P07 Logs snap-back regression guard', () => {
  it('P07: the page count is derived from the settled payload, not the stale display total', () => {
    expect(logsSource).toContain('const settledTotal = resource.data?.total ?? 0;');
    expect(logsSource).toContain(
      'const pageCount = Math.max(1, Math.min(Math.ceil(settledTotal / pageSize), maxLogPage(pageSize)));',
    );
  });

  it('P07: the clamp effect cannot run while the payload is loading or stale', () => {
    expect(logsSource).toContain('if (resource.loading || resource.stale || !resource.data) return;');
    expect(logsSource).toContain('if (page > pageCount) setPage(pageCount);');
  });

  it('P07: page changes are bounded by the reachable page count', () => {
    expect(logsSource).toContain(
      'const changePage = (value: number): void => setPage(Math.min(Math.max(1, value), pageCount));',
    );
    expect(logsSource).toContain('onPageChange={changePage}');
    // The widget must adopt the same clamp instead of recomputing `ceil(total / pageSize)`,
    // which advertised pages past the server's offset ceiling.
    expect(logsSource).toContain('pageCount={pageCount}');
  });

  it('P07: the URL writer never stores an out-of-range page or size', () => {
    expect(logsSource).toContain('next.pageSize = normalizeLogPageSize(next.pageSize);');
    expect(logsSource).toContain('next.page = normalizeLogPage(next.page, next.pageSize);');
  });

  it('P07: the stale-payload row contract (W3) is unchanged', () => {
    expect(logsSource).toContain('const logs = resource.stale ? [] : resource.data?.logs ?? [];');
  });
});
