/**
 * Pure Logs filter state: URL query-string round-trip and API query mapping.
 *
 * The Logs page keeps the filter state in the URL so a copied link restores the exact
 * query; that serialisation is the part worth testing, so it lives here with no React
 * or DOM dependency (vitest runs in the node environment).
 */

import { MAX_PAGE_SIZE } from './pagination.js';

export const LOG_SURFACES = ['all', 'chat', 'responses', 'messages', 'embeddings'] as const;
export const LOG_OK_FILTERS = ['all', 'ok', 'error'] as const;
export const LOG_STREAM_FILTERS = ['all', 'stream', 'buffered'] as const;
export const LOG_RANGE_FILTERS = ['any', '15m', '1h', '24h', '7d'] as const;
/** Time column rendering: relative ("3m ago") or the absolute timestamp. */
export const LOG_TIME_MODES = ['relative', 'absolute'] as const;

export type LogSurfaceFilter = (typeof LOG_SURFACES)[number];
export type LogOkFilter = (typeof LOG_OK_FILTERS)[number];
export type LogStreamFilter = (typeof LOG_STREAM_FILTERS)[number];
export type LogRangeFilter = (typeof LOG_RANGE_FILTERS)[number];
export type LogTimeMode = (typeof LOG_TIME_MODES)[number];

export const DEFAULT_LOG_PAGE_SIZE = 25;

/**
 * Server bounds mirrored from `src/admin/util.ts#parseLogQuery`: `limit` is an integer in
 * 1..500 and `offset` is an integer in 0..1_000_000. A query outside them is answered with
 * a 400, which used to dead-end the Logs view in an error + "no logs" state.
 */
export const LOG_PAGE_SIZE_MIN = 1;
export const LOG_PAGE_SIZE_MAX = MAX_PAGE_SIZE;
export const LOG_OFFSET_MAX = 1_000_000;

/** Route of the filtered Logs view; drill-down links share this base. */
export const LOGS_ROUTE = '/dashboard/logs';

export const LOG_RANGE_MS: Record<Exclude<LogRangeFilter, 'any'>, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
};

/** Every filter the Logs page owns. */
export interface LogFilters {
  surface: LogSurfaceFilter;
  ok: LogOkFilter;
  stream: LogStreamFilter;
  range: LogRangeFilter;
  model: string;
  providerId: string;
  keyId: string;
  search: string;
  page: number;
  pageSize: number;
  liveTail: boolean;
  /** Display preference, but URL-owned so a copied Logs link restores the full view. */
  timeMode: LogTimeMode;
}

export const DEFAULT_LOG_FILTERS: LogFilters = {
  surface: 'all',
  ok: 'all',
  stream: 'all',
  range: 'any',
  model: '',
  providerId: '',
  keyId: '',
  search: '',
  page: 1,
  pageSize: DEFAULT_LOG_PAGE_SIZE,
  liveTail: false,
  timeMode: 'relative',
};

function pickOption<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return value !== null && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/**
 * P07: `size` comes from an editable URL, so a hand-edited `?size=1000` must not reach the
 * admin API. A value outside the server bounds falls back to the default rather than the
 * nearest bound: a bogus link renders the standard page size instead of an arbitrary one,
 * and the value always matches a `pageSizeOptions` entry.
 */
export function normalizeLogPageSize(value: number): number {
  if (!Number.isInteger(value) || value < LOG_PAGE_SIZE_MIN || value > LOG_PAGE_SIZE_MAX) {
    return DEFAULT_LOG_PAGE_SIZE;
  }
  return value;
}

/** Largest 1-based page whose offset `(page - 1) * pageSize` still fits `LOG_OFFSET_MAX`. */
export function maxLogPage(pageSize: number): number {
  return Math.floor(LOG_OFFSET_MAX / normalizeLogPageSize(pageSize)) + 1;
}

/**
 * P07: a page whose offset would exceed the server's `offset` ceiling falls back to the
 * first page, so the API can never answer `400 offset must be between 0 and 1000000`.
 */
export function normalizeLogPage(value: number, pageSize: number): number {
  if (!Number.isInteger(value) || value < 1 || value > maxLogPage(pageSize)) return 1;
  return value;
}

export function parseLogFilters(params: URLSearchParams): LogFilters {
  const pageSize = normalizeLogPageSize(Number(params.get('size')));
  return {
    surface: pickOption(params.get('surface'), LOG_SURFACES, 'all'),
    ok: pickOption(params.get('ok'), LOG_OK_FILTERS, 'all'),
    stream: pickOption(params.get('stream'), LOG_STREAM_FILTERS, 'all'),
    range: pickOption(params.get('range'), LOG_RANGE_FILTERS, 'any'),
    // Kept raw (not trimmed) so the controlled inputs echo exactly what was typed.
    model: params.get('model') ?? '',
    providerId: params.get('provider') ?? '',
    keyId: params.get('key') ?? '',
    search: params.get('q') ?? '',
    page: normalizeLogPage(Number(params.get('page')), pageSize),
    pageSize,
    liveTail: params.get('tail') === '1',
    timeMode: pickOption(params.get('time'), LOG_TIME_MODES, 'relative'),
  };
}

/** Serialises only the non-default values so a shared URL stays short and readable. */
export function serializeLogFilters(filters: LogFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.surface !== 'all') params.set('surface', filters.surface);
  if (filters.ok !== 'all') params.set('ok', filters.ok);
  if (filters.stream !== 'all') params.set('stream', filters.stream);
  if (filters.range !== 'any') params.set('range', filters.range);
  if (filters.model) params.set('model', filters.model);
  if (filters.providerId) params.set('provider', filters.providerId);
  if (filters.keyId) params.set('key', filters.keyId);
  if (filters.search) params.set('q', filters.search);
  if (filters.page > 1) params.set('page', String(filters.page));
  if (filters.pageSize !== DEFAULT_LOG_PAGE_SIZE) params.set('size', String(filters.pageSize));
  if (filters.liveTail) params.set('tail', '1');
  if (filters.timeMode !== 'relative') params.set('time', filters.timeMode);
  return params;
}

/**
 * Absolute path of the Logs view for a filter state; cross-page drill-down links
 * (Overview cards, Logs cells) build on the same serialisation the URL itself uses.
 */
export function logsHref(filters: LogFilters): string {
  const query = serializeLogFilters(filters).toString();
  return query ? `${LOGS_ROUTE}?${query}` : LOGS_ROUTE;
}

/** Query record accepted by `api.logs.list`; structural so no type import is needed. */
export interface LogQueryRecord {
  limit: number;
  offset: number;
  surface?: Exclude<LogSurfaceFilter, 'all'>;
  ok?: boolean;
  stream?: boolean;
  model?: string;
  providerId?: string;
  keyId?: string;
  search?: string;
  since?: number;
}

/**
 * Maps the URL filter state to the admin API query. `now` is injected so a relative
 * range ("15m") can be resolved deterministically in tests while still sliding with the
 * clock at runtime.
 */
export function logFiltersToQuery(filters: LogFilters, now: number = Date.now()): LogQueryRecord {
  // P07: last line of defence before the admin API. A filter state assembled outside the
  // URL parser (a programmatic patch, a saved view, a deep link) must still map to a
  // `limit`/`offset` pair the server accepts.
  const limit = normalizeLogPageSize(filters.pageSize);
  const query: LogQueryRecord = {
    limit,
    offset: (normalizeLogPage(filters.page, limit) - 1) * limit,
  };
  if (filters.surface !== 'all') query.surface = filters.surface;
  if (filters.ok === 'ok') query.ok = true;
  if (filters.ok === 'error') query.ok = false;
  if (filters.stream !== 'all') query.stream = filters.stream === 'stream';
  if (filters.model.trim()) query.model = filters.model.trim();
  if (filters.providerId) query.providerId = filters.providerId;
  if (filters.keyId) query.keyId = filters.keyId;
  if (filters.search.trim()) query.search = filters.search.trim();
  if (filters.range !== 'any') query.since = now - LOG_RANGE_MS[filters.range];
  return query;
}
