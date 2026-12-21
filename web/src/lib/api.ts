import type {
  ActivityItem,
  ApiKey,
  ApiKeyLimitsInput,
  ApiKeyLimitsPatch,
  AuditListResponse,
  AuditQuery,
  Bootstrap,
  BulkAction,
  DiagnosticsResponse,
  LogDetailResponse,
  LogListResponse,
  LogQuery,
  LoginResponse,
  ModelInput,
  ModelPatch,
  ModelRow,
  Provider,
  ProviderInput,
  RotateSecretResponse,
  SessionResponse,
  SettingsPatchResponse,
  SettingsResponse,
  SettingsImportResult,
  SettingsValues,
  StatsResponse,
  StatsWindow,
  SyncResult,
  TestResult,
} from './types';
import { downloadBlob } from './download.js';
import { shouldRedirectOnUnauthorized } from './unauthorized.js';

export const ADMIN_BASE = '/admin/api';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export type QueryValue = string | number | boolean | null | undefined;

let unauthorizedHandler: (() => void) | null = null;

/** Registered by the auth layer: called whenever any request answers 401. */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

let redirectsSuspended = false;
const suspensionListeners = new Set<() => void>();

/**
 * While suspended, a 401 no longer signs the dashboard out. Signing-secret rotation
 * invalidates every session, including the caller's, so the page holding the
 * one-time secret must survive the 401s that follow until the operator acknowledges it.
 */
export function setUnauthorizedRedirectsSuspended(suspended: boolean): void {
  if (redirectsSuspended === suspended) return;
  redirectsSuspended = suspended;
  for (const listener of suspensionListeners) listener();
}

export function isUnauthorizedRedirectsSuspended(): boolean {
  return redirectsSuspended;
}

export function subscribeUnauthorizedRedirects(listener: () => void): () => void {
  suspensionListeners.add(listener);
  return () => suspensionListeners.delete(listener);
}

function redirectUnauthorized(): void {
  if (redirectsSuspended) return;
  unauthorizedHandler?.();
}

/** Drops absent/empty query values; shared by URL building and log-export params. */
function compactQueryRecord(query: object): Record<string, QueryValue> {
  const params: Record<string, QueryValue> = {};
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params[key] = value as QueryValue;
  }
  return params;
}

function buildQuery(query?: Record<string, QueryValue>): string {
  if (!query) return '';
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(compactQueryRecord(query))) {
    params.set(key, String(value));
  }
  const encoded = params.toString();
  return encoded ? `?${encoded}` : '';
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  body?: unknown;
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
  /** Session/login probes opt out so an anonymous visitor is not redirected in a loop. */
  redirectOn401?: boolean;
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function errorFrom(payload: unknown, status: number): ApiError {
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const raw = (payload as { error: unknown }).error;
    if (raw && typeof raw === 'object') {
      const rec = raw as { message?: unknown; code?: unknown };
      const message = typeof rec.message === 'string' ? rec.message : `Request failed (${status})`;
      const code = typeof rec.code === 'string' ? rec.code : null;
      return new ApiError(message, status, code);
    }
    if (typeof raw === 'string') return new ApiError(raw, status, null);
  }
  if (typeof payload === 'string' && payload.length > 0) return new ApiError(payload, status, null);
  return new ApiError(`Request failed with status ${status}`, status, null);
}

async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, query, signal, redirectOn401 = true } = options;
  let response: Response;
  try {
    response = await fetch(`${ADMIN_BASE}${path}${buildQuery(query)}`, {
      method,
      credentials: 'include',
      signal,
      headers: body === undefined ? { accept: 'application/json' } : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    throw new ApiError(
      cause instanceof Error ? `Network error: ${cause.message}` : 'Network error reaching the gateway',
      0,
      'network_error',
    );
  }

  const payload = await readBody(response);
  // B-19: only an expired/missing session signs the dashboard out. A 401 carrying
  // `invalid_password` (backup/restore confirmation typo) belongs to the calling form.
  if (response.status === 401 && redirectOn401 && shouldRedirectOnUnauthorized(response.status, payload)) {
    redirectUnauthorized();
  }
  if (!response.ok) throw errorFrom(payload, response.status);
  return payload as T;
}

function absolute(path: string, query?: Record<string, QueryValue>): string {
  return `${ADMIN_BASE}${path}${buildQuery(query)}`;
}

/** `request()` deliberately lets abort errors through; the export paths must do the same. */
function rethrowAbort(cause: unknown): void {
  if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
}

/**
 * Shared fetch for the download surfaces (`logs.exportFile`, `settings.exportSnapshot`).
 * They cannot go through `request()` — the response body/headers are read directly — but
 * they must keep the same contracts: the 401 redirect honours the suspension guard, and an
 * abort rejects with the original `AbortError` instead of a synthetic `ApiError`.
 */
async function fetchExport(path: string, init: RequestInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(absolute(path), { credentials: 'include', ...init });
  } catch (cause) {
    rethrowAbort(cause);
    throw new ApiError(
      cause instanceof Error ? `Network error: ${cause.message}` : 'Network error reaching the gateway',
      0,
      'network_error',
    );
  }
  if (response.status === 401) {
    // The caller still needs the original response body for its inline error, so inspect
    // a clone; an unreadable/empty clone is not proof of an expired session.
    let payload: unknown = null;
    try {
      payload = (await response.clone().json()) as unknown;
    } catch {
      payload = null;
    }
    if (shouldRedirectOnUnauthorized(response.status, payload)) redirectUnauthorized();
  }
  return response;
}

export const api = {
  /* ---------------------------------------------------------------- auth */
  login(password: string): Promise<LoginResponse> {
    return request<LoginResponse>('/login', { method: 'POST', body: { password }, redirectOn401: false });
  },
  logout(): Promise<{ ok: true }> {
    return request<{ ok: true }>('/logout', {
      method: 'POST',
      redirectOn401: false,
      signal: AbortSignal.timeout(8_000),
    });
  },
  session(signal?: AbortSignal): Promise<SessionResponse> {
    return request<SessionResponse>('/session', { signal, redirectOn401: false });
  },

  /* ------------------------------------------------------- bootstrap etc */
  bootstrap(signal?: AbortSignal): Promise<Bootstrap> {
    return request<Bootstrap>('/bootstrap', { signal });
  },
  stats(window: StatsWindow = '24h', signal?: AbortSignal): Promise<StatsResponse> {
    return request<StatsResponse>('/stats', { query: { window }, signal });
  },
  activity(limit = 20, signal?: AbortSignal): Promise<{ items: ActivityItem[] }> {
    return request<{ items: ActivityItem[] }>('/activity', { query: { limit }, signal });
  },
  /** I-06: typed diagnostics through the shared request handling (401 redirect included). */
  diagnostics(signal?: AbortSignal): Promise<DiagnosticsResponse> {
    return request<DiagnosticsResponse>('/diagnostics', { signal });
  },

  /* ------------------------------------------------------------ providers */
  providers: {
    list(signal?: AbortSignal): Promise<{ providers: Provider[] }> {
      return request<{ providers: Provider[] }>('/providers', { signal });
    },
    create(input: ProviderInput): Promise<{ provider: Provider }> {
      return request<{ provider: Provider }>('/providers', { method: 'POST', body: input });
    },
    update(id: string, patch: Partial<ProviderInput>): Promise<{ provider: Provider }> {
      return request<{ provider: Provider }>(`/providers/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: patch,
      });
    },
    remove(id: string): Promise<{ ok: true }> {
      return request<{ ok: true }>(`/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    test(id: string): Promise<TestResult> {
      return request<TestResult>(`/providers/${encodeURIComponent(id)}/test`, { method: 'POST' });
    },
    testModel(
      id: string,
      model: string,
    ): Promise<{ ok: boolean; status: number; latencyMs: number; error: string | null; kind: string }> {
      return request(`/providers/${encodeURIComponent(id)}/test-model`, {
        method: 'POST',
        body: { model },
      });
    },
    /**
     * Probes a draft endpoint. With `id` and no `apiKey` the server reuses the
     * stored key, so edit mode can test an unsaved base URL.
     */
    testDraft(input: { baseUrl: string; apiKey?: string; id?: string }): Promise<TestResult> {
      return request<TestResult>('/providers/test', { method: 'POST', body: input });
    },
    syncModels(id: string): Promise<SyncResult> {
      return request<SyncResult>(`/providers/${encodeURIComponent(id)}/sync-models`, { method: 'POST' });
    },
  },

  /* --------------------------------------------------------------- models */
  models: {
    list(signal?: AbortSignal): Promise<{
      models: ModelRow[];
      syncedAt: number | null;
      syncProviderId: string | null;
      providers: Array<{ id: string; name: string }>;
    }> {
      return request<{
        models: ModelRow[];
        syncedAt: number | null;
        syncProviderId: string | null;
        providers: Array<{ id: string; name: string }>;
      }>('/models', { signal });
    },
    create(input: ModelInput): Promise<{ model: ModelRow }> {
      return request<{ model: ModelRow }>('/models', { method: 'POST', body: input });
    },
    update(id: string, patch: ModelPatch): Promise<{ model: ModelRow }> {
      return request<{ model: ModelRow }>(`/models/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
    },
    remove(id: string): Promise<{ ok: true }> {
      return request<{ ok: true }>(`/models/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    bulk(action: BulkAction, ids: string[]): Promise<{ updated: number }> {
      return request<{ updated: number }>('/models/bulk', { method: 'POST', body: { action, ids } });
    },
    sync(providerId?: string): Promise<SyncResult> {
      return request<SyncResult>('/models/sync', { method: 'POST', body: providerId ? { providerId } : {} });
    },
  },

  /* ---------------------------------------------------------------- keys */
  keys: {
    list(signal?: AbortSignal): Promise<{ keys: ApiKey[] }> {
      return request<{ keys: ApiKey[] }>('/keys', { signal });
    },
    create(name: string, limits: ApiKeyLimitsInput = {}): Promise<{ key: ApiKey; plaintext: string }> {
      return request<{ key: ApiKey; plaintext: string }>('/keys', {
        method: 'POST',
        body: { name, ...limits },
      });
    },
    update(
      id: string,
      patch: { name?: string; enabled?: boolean } & ApiKeyLimitsPatch,
    ): Promise<{ key: ApiKey }> {
      return request<{ key: ApiKey }>(`/keys/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
    },
    revoke(id: string): Promise<{ key: ApiKey }> {
      return request<{ key: ApiKey }>(`/keys/${encodeURIComponent(id)}/revoke`, { method: 'POST' });
    },
    /** Replaces the secret material, keeping the row id and its request counter. */
    rotate(id: string): Promise<{ key: ApiKey; plaintext: string }> {
      return request<{ key: ApiKey; plaintext: string }>(`/keys/${encodeURIComponent(id)}/rotate`, {
        method: 'POST',
      });
    },
    remove(id: string): Promise<{ ok: true }> {
      return request<{ ok: true }>(`/keys/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
  },

  /* ---------------------------------------------------------------- logs */
  logs: {
    list(query: LogQuery, signal?: AbortSignal): Promise<LogListResponse> {
      return request<LogListResponse>('/logs', { query: logQueryParams(query), signal });
    },
    get(id: string, signal?: AbortSignal): Promise<LogDetailResponse> {
      return request<LogDetailResponse>(`/logs/${encodeURIComponent(id)}`, { signal });
    },
    clear(): Promise<{ ok: true; removed: number }> {
      return request<{ ok: true; removed: number }>('/logs', { method: 'DELETE' });
    },
    prune(days: number): Promise<{ removed: number }> {
      return request<{ removed: number }>('/logs/prune', { method: 'POST', body: { days } });
    },
    /**
     * Downloads the export for the current filter through `fetch` so the
     * `X-Export-Truncated` header is readable: exports are capped at 500 rows and
     * an `<a download>` navigation can never see that.
     */
    async exportFile(format: 'json' | 'csv', query: LogQuery = {}): Promise<LogExportResult> {
      const response = await fetchExport(`/logs/export${buildQuery({ ...logQueryParams(query), format })}`, {
        headers: { accept: format === 'csv' ? 'text/csv' : 'application/json' },
      });
      if (!response.ok) throw errorFrom(await readBody(response), response.status);
      const blob = await response.blob();
      const filename = filenameFromDisposition(response.headers.get('content-disposition'), `opencode-router-logs.${format}`);
      downloadBlob(blob, filename);
      return { truncated: response.headers.get('x-export-truncated') === 'true', filename };
    },
  },

  /* ------------------------------------------------------------ settings */
  settings: {
    get(signal?: AbortSignal): Promise<SettingsResponse> {
      return request<SettingsResponse>('/settings', { signal });
    },
    patch(values: Partial<SettingsValues>): Promise<SettingsPatchResponse> {
      return request<SettingsPatchResponse>('/settings', { method: 'PATCH', body: values });
    },
    password(currentPassword: string, newPassword: string): Promise<{ ok: true }> {
      return request<{ ok: true }>('/settings/password', {
        method: 'POST',
        body: { currentPassword, newPassword },
      });
    },
    revokeSessions(): Promise<{ ok: true; revoked: number }> {
      return request<{ ok: true; revoked: number }>('/settings/sessions', { method: 'DELETE' });
    },
    /** Revokes one session; the current session is rejected by the server (400 cannot_revoke_current). */
    revokeSession(id: string): Promise<{ ok: true }> {
      return request<{ ok: true }>(`/settings/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },
    rotateSecret(): Promise<RotateSecretResponse> {
      return request<RotateSecretResponse>('/settings/rotate-secret', { method: 'POST' });
    },
    audit(query: AuditQuery = {}, signal?: AbortSignal): Promise<AuditListResponse> {
      return request<AuditListResponse>('/audit', { query: { ...query }, signal });
    },
    async auditExport(
      format: 'json' | 'csv',
      query: AuditQuery = {},
    ): Promise<{ truncated: boolean; filename: string }> {
      const response = await fetchExport(
        `/audit/export${buildQuery({ ...compactQueryRecord(query), format })}`,
        { headers: { accept: format === 'csv' ? 'text/csv' : 'application/json' } },
      );
      if (!response.ok) throw errorFrom(await readBody(response), response.status);
      const blob = await response.blob();
      const filename = filenameFromDisposition(
        response.headers.get('content-disposition'),
        `opencode-router-audit.${format}`,
      );
      downloadBlob(blob, filename);
      return { truncated: response.headers.get('x-export-truncated') === 'true', filename };
    },
    /**
     * Downloads every stored setting — providers, models, gateway keys and the settings
     * map, password hash included — as one JSON snapshot. The response is read through
     * `fetch` so its `content-disposition` filename survives; the body is handed back
     * untouched and must never be logged.
     */
    async exportSnapshot(password: string, encrypt = false): Promise<{ snapshot: unknown; filename: string }> {
      const response = await fetchExport('/settings/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ password, encrypt }),
      });
      const payload = await readBody(response);
      if (!response.ok) throw errorFrom(payload, response.status);
      return {
        snapshot: payload,
        // The server names the file; an empty header means the caller builds a timestamped
        // name from the snapshot's own `exportedAt`.
        filename: filenameFromDisposition(response.headers.get('content-disposition'), ''),
      };
    },
    /** Replaces providers, models, gateway keys and settings with a snapshot. */
    importSnapshot(password: string, data: unknown): Promise<SettingsImportResult> {
      return request<SettingsImportResult>('/settings/import', { method: 'POST', body: { password, data } });
    },
    testAlert(): Promise<{ ok: true }> {
      return request<{ ok: true }>('/alerts/test', { method: 'POST' });
    },
  },
};

export interface LogExportResult {
  /** The server set `X-Export-Truncated`: only the first 500 matching rows were written. */
  truncated: boolean;
  filename: string;
}

function filenameFromDisposition(header: string | null, fallback: string): string {
  if (header) {
    const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(header);
    const candidate = match?.[1]?.trim();
    if (candidate) {
      try {
        return decodeURIComponent(candidate);
      } catch {
        return candidate;
      }
    }
  }
  return fallback;
}

export function extractErrorMessage(error: unknown, fallback = 'Something went wrong'): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return fallback;
}

export function eventStreamUrl(): string {
  return `${ADMIN_BASE}/events`;
}

/** Flattens the log filter into a query record, dropping empty values. */
function logQueryParams(query: LogQuery): Record<string, QueryValue> {
  return compactQueryRecord(query);
}
