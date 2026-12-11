import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { formatCountdown, formatDuration, formatUptime, surfaceLabel } from '../../web/src/lib/format.js';
import { pageSizeOptions, paginationPageCount } from '../../web/src/lib/pagination.js';
import { isResourceLoading } from '../../web/src/lib/resource-state.js';

/**
 * Windows checkouts can materialize CRLF even though the blobs are LF; every source
 * pattern below is anchored on `\n`, so normalize before matching.
 */
function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

const miscSource = readSource('../../web/src/components/ui/misc.tsx');
const hooksSource = readSource('../../web/src/lib/hooks.ts');

describe('C2 surface labels', () => {
  it('C2: every gateway surface has a friendly label, unknown values fall back to title case', () => {
    expect(surfaceLabel('chat')).toBe('Chat');
    expect(surfaceLabel('responses')).toBe('Responses');
    expect(surfaceLabel('messages')).toBe('Messages');
    expect(surfaceLabel('embeddings')).toBe('Embeddings');
    expect(surfaceLabel('something_new')).toBe('Something New');
  });
});

describe('WEB-10 formatDuration rounding', () => {
  it('WEB-10: a sub-second value that rounds up never prints 1000ms', () => {
    expect(formatDuration(999.6)).not.toContain('ms');
    // Rounding before branching makes a value that rounds onto a boundary render exactly
    // like the boundary itself.
    expect(formatDuration(999.6)).toBe(formatDuration(1000));
    expect(formatDuration(999.6)).toBe('1.00s');
  });

  it('WEB-10: sub-second values keep rounding to the nearest millisecond', () => {
    expect(formatDuration(999.4)).toBe('999ms');
    expect(formatDuration(820.4)).toBe('820ms');
    expect(formatDuration(1)).toBe('1ms');
    expect(formatDuration(0.4)).toBe('0ms');
  });

  it('WEB-10: every branch boundary agrees with the value it rounds onto', () => {
    expect(formatDuration(9_999.6)).toBe(formatDuration(10_000));
    expect(formatDuration(10_000)).toBe('10.0s');
    expect(formatDuration(59_999.6)).toBe(formatDuration(60_000));
    expect(formatDuration(60_000)).toBe('1m 00s');
    expect(formatDuration(3_599_999.6)).toBe(formatDuration(3_600_000));
    expect(formatDuration(3_600_000)).toBe('1h 00m');
    expect(formatDuration(86_400_000)).toBe('1d 0h');
    expect(formatDuration(-999.6)).toBe('-1.00s');
  });
});

describe('WEB-9 duration placeholders', () => {
  it('WEB-9: an absent measurement renders as an em dash, never as 0ms', () => {
    for (const value of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(formatDuration(value)).toBe('—');
    }
  });

  it('WEB-9: uptime and countdown keep the same placeholder contract', () => {
    expect(formatUptime(null)).toBe('—');
    expect(formatUptime(0)).toBe('—');
    expect(formatUptime(-1)).toBe('—');
    expect(formatUptime(2_000)).toBe('2.00s');
    expect(formatCountdown(null)).toBe('—');
    expect(formatCountdown(1_500, 1_000)).toBe('500ms');
    expect(formatCountdown(1_000, 1_000)).toBe('now');
    expect(formatCountdown(500, 1_000)).toBe('now');
  });
});

describe('WEB-5 page-size options', () => {
  const presets = [10, 25, 50, 100];

  it('WEB-5: a non-preset size from the URL stays selectable, in ascending order', () => {
    expect(pageSizeOptions(presets, 20)).toEqual([10, 20, 25, 50, 100]);
    expect(pageSizeOptions(presets, 500)).toEqual([10, 25, 50, 100, 500]);
    expect(pageSizeOptions(presets, 1)).toEqual([1, 10, 25, 50, 100]);
  });

  it('WEB-5: a preset size produces the untouched list', () => {
    for (const preset of presets) expect(pageSizeOptions(presets, preset)).toEqual(presets);
  });

  it('WEB-5: a malformed size never reaches the markup', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 0, -3, 2.5]) {
      expect(pageSizeOptions(presets, value)).toEqual(presets);
    }
  });

  it('WEB-5: the caller list is never mutated', () => {
    const input = [10, 25];
    pageSizeOptions(input, 30);
    expect(input).toEqual([10, 25]);
  });

  it('WEB-5: Pagination renders the merged option list', () => {
    expect(miscSource).toContain('const sizes = pageSizeOptions(pageSizes, pageSize);');
    expect(miscSource).toContain('{sizes.map((size) => (');
  });

  it('WEB-5: an explicit page count wins so a capped server window is not advertised', () => {
    // P07: Logs clamps its page to the server's offset ceiling; without the override the
    // widget recomputed `ceil(total / pageSize)` and offered unreachable pages.
    expect(miscSource).toContain('const pageCount = paginationPageCount(total, pageSize, pageCountOverride);');
    expect(paginationPageCount(1_000, 25, 40)).toBe(40);
    // Every other caller keeps the total-derived default.
    expect(paginationPageCount(1_000, 25)).toBe(40);
    expect(paginationPageCount(0, 25)).toBe(1);
    expect(paginationPageCount(25, 25)).toBe(1);
    expect(paginationPageCount(1_000_000, 25, 40_001)).toBe(40_001);
    // A malformed or absent override is ignored, never collapsing the widget below one page.
    expect(paginationPageCount(100, 25, 0)).toBe(1);
    expect(paginationPageCount(100, 25, -3)).toBe(1);
    expect(paginationPageCount(100, 25, 2.5)).toBe(2);
    expect(paginationPageCount(100, 25, Number.NaN)).toBe(4);
    expect(paginationPageCount(100, 25, Number.POSITIVE_INFINITY)).toBe(4);
    expect(paginationPageCount(100, 25, null)).toBe(4);
    expect(paginationPageCount(100, 25, undefined)).toBe(4);
  });
});

describe('WEB-2 resource loading flag', () => {
  it('WEB-2: a refresh without a payload is a loading state', () => {
    expect(isResourceLoading(false, true, false)).toBe(true);
  });

  it('WEB-2: a refresh that already has a payload keeps rendering it', () => {
    expect(isResourceLoading(false, true, true)).toBe(false);
  });

  it('WEB-2: an idle resource and a first load behave as before', () => {
    expect(isResourceLoading(false, false, false)).toBe(false);
    expect(isResourceLoading(false, false, true)).toBe(false);
    expect(isResourceLoading(true, false, false)).toBe(true);
  });

  it('WEB-2: useResource exposes the combined flag and decides first load on data', () => {
    expect(hooksSource).toContain('const loadingExposed = isResourceLoading(loading, refreshing, data !== null);');
    expect(hooksSource).toContain('loading: loadingExposed');
    expect(hooksSource).toContain('if (data === null) setLoading(true);');
    // The old ref-based "first load ever" decision must be gone, or a re-enabled
    // resource would still expose `loading: false` while it refetches.
    expect(hooksSource).not.toContain('loadedOnce');
  });

  it('WEB-2: the poll cadence lives in a ref, so changing it never reloads the resource', () => {
    // Item 4: Overview flips `pollMs` with the realtime mode; the load effect must stay
    // keyed on `deps`/`nonce` while the timer reads the cadence through `pollRef`.
    expect(hooksSource).toContain('const pollRef = useRef(pollMs);');
    expect(hooksSource).toContain('pollRef.current = pollMs;');
    expect(hooksSource).toContain('const intervalMs = pollRef.current;');
    expect(hooksSource).toContain('window.setInterval(() => setNonce((value) => value + 1), intervalMs);');
    expect(hooksSource).toContain('}, [enabled, nonce, ...deps]);');
  });
});

describe('WEB-18 shared visibility store and tickers', () => {
  it('WEB-18: the module reaches the DOM only inside effects, never at import time', () => {
    // hooks.ts is imported by the dashboard bundle (DOM) and must stay import-safe for the
    // Node-side suites, so every browser global is read inside a callback instead of at
    // module scope. `web/tsconfig.json` (DOM lib) is the authoritative type check.
    expect(hooksSource).not.toMatch(/^(const|let|var)\s+\w+\s*=\s*(window|document)\b/m);
    expect(hooksSource).toContain('export function useDocumentVisible()');
    expect(hooksSource).toContain('export function useInterval(');
    expect(hooksSource).toContain('export function useNow(');
  });

  it('WEB-18: one visibility listener and one ticker per interval value', () => {
    expect(hooksSource.match(/addEventListener\('visibilitychange'/g)?.length ?? 0).toBe(1);
    expect(hooksSource).toContain('const tickers = new Map<number, IntervalTicker>();');
    expect(hooksSource).toContain('useSyncExternalStore(subscribeVisibility, readVisible, () => true)');
    expect(hooksSource).toContain('useSyncExternalStore(subscribe, getSnapshot, getServerNow)');
  });
});
