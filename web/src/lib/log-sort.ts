/**
 * Client-side sorting for the Logs table (WEB-22). Extracted from `pages/Logs.tsx` so the
 * null-last ordering and direction flip are unit tested in the node vitest environment.
 */

// Explicit `.js` extension: this module is also type-checked by the NodeNext test
// config, where extensionless relative imports are rejected.
import type { RequestLog } from './types.js';

export type LogSortKey = 'ts' | 'status' | 'latencyMs' | 'totalTokens';
export type LogSortDirection = 'asc' | 'desc';

export interface LogSort {
  key: LogSortKey;
  dir: LogSortDirection;
}

/** Sortable value per column; `null` means "no value" and sorts last in both directions. */
export function sortValue(log: RequestLog, key: LogSortKey): number | null {
  switch (key) {
    case 'ts':
      return log.ts;
    case 'status':
      return log.status;
    case 'latencyMs':
      return log.latencyMs;
    case 'totalTokens':
      return log.totalTokens;
  }
}

/**
 * The server order (ts desc) is kept as-is; every other sort is client-side over the rows
 * already fetched. Ties keep their input order and null values always sort last, so a
 * missing latency never looks like the fastest request.
 */
export function sortLogs(logs: ReadonlyArray<RequestLog>, sort: LogSort): RequestLog[] {
  if (sort.key === 'ts' && sort.dir === 'desc') return [...logs];
  const direction = sort.dir === 'asc' ? 1 : -1;
  return [...logs].sort((left, right) => {
    const a = sortValue(left, sort.key);
    const b = sortValue(right, sort.key);
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    return a < b ? -direction : direction;
  });
}

/** The sort applied by a header click: a new column starts descending, the active one flips. */
export function toggleSort(current: LogSort, key: LogSortKey): LogSort {
  return current.key === key ? { key, dir: current.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'desc' };
}

/** `aria-sort` value for a header cell. */
export function ariaSortFor(sort: LogSort, key: LogSortKey): 'ascending' | 'descending' | 'none' {
  return sort.key === key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
}