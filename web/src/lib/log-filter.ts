/**
 * Pure Logs filter state: URL query-string round-trip and API query mapping.
 *
 * The Logs page keeps the filter state in the URL so a copied link restores the exact
 * query; that serialisation is the part worth testing, so it lives here with no React
 * or DOM dependency (vitest runs in the node environment).
 */

import { MAX_PAGE_SIZE } from './pagination.js';

const LOG_SURFACES = ['all', 'chat', 'responses', 'messages', 'embeddings'] as const;
const LOG_OK_FILTERS = ['all', 'ok', 'error'] as const;
const LOG_STREAM_FILTERS = ['all', 'stream', 'buffered'] as const;
const LOG_RANGE_FILTERS = ['any', '15m', '1h', '24h', '7d', 'custom'] as const;
/** Time column rendering: relative ("3m ago") or the absolute timestamp. */
const LOG_TIME_MODES = ['relative', 'absolute'] as const;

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

export const LOG_RANGE_MS: Record<Exclude<LogRangeFilter, 'any' | 'custom'>, number> = {
  '15m': 15 * 60_000,
  '1h': 60 * 60_000,
  '24h': 24 * 60 * 60_000,
  '7d': 7 * 24 * 60 * 60_000,
};

/**
 * F-02: mirrors `MAX_TIMESTAMP_MS` in `src/admin/util.ts` (9999-12-31T23:59:59.999Z).
 * The admin API rejects a `since`/`until` outside 0..this bound with a 400.
 */
export const LOG_TIMESTAMP_MAX = 253_402_300_799_999;

/** Every filter the Logs page owns. */
export interface LogFilters {
  surface: LogSurfaceFilter;
  ok: LogOkFilter;
  stream: LogStreamFilter;
  range: LogRangeFilter;
  /** F-02: absolute range bounds in epoch ms, URL-owned; only used by `range=custom`. */
  from: string;
  to: string;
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
  from: '',
  to: '',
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

/** Strict epoch-ms parser for the `from`/`to` URL values and `since`/`until` bounds. */
export function parseEpochMs(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > LOG_TIMESTAMP_MAX) return null;
  return parsed;
}

function pad(value: number, length = 2): string {
  return String(value).padStart(length, '0');
}

/** Renders epoch ms as the local `datetime-local` input value. */
export function epochMsToLocalInput(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0 || ms > LOG_TIMESTAMP_MAX) return '';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return date.getSeconds() === 0 ? base : `${base}:${pad(date.getSeconds())}`;
}

const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** Parses a `datetime-local` value as local wall-clock time into epoch ms. */
export function localInputToEpochMs(value: string): number | null {
  const match = LOCAL_DATE_TIME.exec(value.trim());
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  const parts = [year, month, day, hour, minute, second ?? '0'].map((part) => Number(part));
  const [y, mo, d, h, mi, s] = parts as [number, number, number, number, number, number];
  const date = new Date(y, mo - 1, d, h, mi, s, 0);
  // Reject rolled-over values such as 2026-02-31 instead of silently importing March 3.
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== mo - 1 ||
    date.getDate() !== d ||
    date.getHours() !== h ||
    date.getMinutes() !== mi ||
    date.getSeconds() !== s
  ) {
    return null;
  }
  const ms = date.getTime();
  return ms >= 0 && ms <= LOG_TIMESTAMP_MAX ? ms : null;
}

export type AbsoluteRangeValidation =
  | { ok: true; since: number; until: number }
  | { ok: false; error: string };

/** F-02: validates the custom absolute range before it reaches the admin API. */
export function validateAbsoluteRange(from: string, to: string): AbsoluteRangeValidation {
  if (from.trim() === '' || to.trim() === '') {
    return { ok: false, error: 'Choose both a start and an end time for the custom range.' };
  }
  const since = parseEpochMs(from);
  if (since === null) return { ok: false, error: 'Start time is not a valid date and time.' };
  const until = parseEpochMs(to);
  if (until === null) return { ok: false, error: 'End time is not a valid date and time.' };
  if (since >= until) return { ok: false, error: 'Start time must be before the end time.' };
  return { ok: true, since, until };
}

export function parseLogFilters(params: URLSearchParams): LogFilters {
  const pageSize = normalizeLogPageSize(Number(params.get('size')));
  return {
    surface: pickOption(params.get('surface'), LOG_SURFACES, 'all'),
    ok: pickOption(params.get('ok'), LOG_OK_FILTERS, 'all'),
    stream: pickOption(params.get('stream'), LOG_STREAM_FILTERS, 'all'),
    range: pickOption(params.get('range'), LOG_RANGE_FILTERS, 'any'),
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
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
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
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
  until?: number;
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
  if (filters.range === 'custom') {
    const range = validateAbsoluteRange(filters.from, filters.to);
    // An invalid range stays a UI error; never send a bound the admin API would reject
    // (or, worse, silently drop the range and return every row).
    if (range.ok) {
      query.since = range.since;
      query.until = range.until;
    }
  } else if (filters.range !== 'any') {
    query.since = now - LOG_RANGE_MS[filters.range];
  }
  return query;
}
