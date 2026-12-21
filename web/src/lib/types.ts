/**
 * Types mirroring the admin API contract (docs/SPEC.md §3) and the core domain types
 * (src/types.ts). The dashboard never invents fields: anything optional here is optional
 * because a backend implementation detail may leave it out.
 */

export type Surface = 'chat' | 'responses' | 'messages' | 'embeddings';
export type StatsWindow = '1h' | '6h' | '24h' | '7d' | '30d';
type ProviderStatus = 'unknown' | 'ok' | 'error' | 'cooldown';
type ModelSource = 'sync' | 'manual';

export const STATS_WINDOWS: StatsWindow[] = ['1h', '6h', '24h', '7d', '30d'];

export interface Provider {
  id: string;
  name: string;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  enabled: boolean;
  priority: number;
  status: ProviderStatus;
  cooldownUntil: number | null;
  lastError: string | null;
  lastCheckedAt: number | null;
  lastLatencyMs: number | null;
  successCount: number;
  failureCount: number;
  createdAt: number;
  updatedAt: number;
  headerNames: string[];
  modelAliases: Record<string, string>;
  maxConcurrency: number;
  weight: number;
}

export interface ProviderInput {
  id?: string;
  name: string;
  baseUrl: string;
  apiKey?: string;
  enabled?: boolean;
  priority?: number;
  headers?: Record<string, string>;
  modelAliases?: Record<string, string>;
  maxConcurrency?: number;
  weight?: number;
}

export interface ModelCapabilities {
  tools: boolean;
  input: string[];
  output: string[];
  temperature: boolean;
}

export interface ModelReasoning {
  supported: boolean;
  efforts: string[];
  defaultEffort: string | null;
}

export interface ModelRow {
  id: string;
  name: string;
  providerId: string | null;
  contextLength: number | null;
  maxOutputTokens: number | null;
  capabilities: ModelCapabilities;
  reasoning: ModelReasoning;
  enabled: boolean;
  source: ModelSource;
  createdAt: number;
  updatedAt: number;
}

export interface ModelInput {
  id: string;
  name?: string;
  contextLength?: number | null;
  maxOutputTokens?: number | null;
  capabilities?: Partial<ModelCapabilities>;
  reasoning?: Partial<ModelReasoning>;
  enabled?: boolean;
}

export type ModelPatch = Partial<Omit<ModelInput, 'id'>>;

export type BulkAction = 'enable' | 'disable' | 'delete';

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  suffix: string;
  enabled: boolean;
  requestCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  revokedAt: number | null;
  /** C3: requests per minute allowed for this key; `0` means unlimited. */
  rateLimitRpm: number;
  /** C3: exact model ids this key may call; an empty array allows every model. */
  allowedModels: string[];
  /** F-01: optional expiry timestamp (epoch ms); null means no expiry. */
  expiresAt: number | null;
  dailyRequestLimit: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
  usage?: {
    day: { requests: number; tokens: number };
    month: { tokens: number };
  };
}

/** C3 limits accepted by `POST /admin/api/keys`. */
export interface ApiKeyLimitsInput {
  rateLimitRpm?: number;
  allowedModels?: string[];
  expiresAt?: number | null;
  dailyRequestLimit?: number;
  dailyTokenLimit?: number;
  monthlyTokenLimit?: number;
}

/** C3 limits accepted by `PATCH /admin/api/keys/:id`; omitted fields keep their value. */
export type ApiKeyLimitsPatch = ApiKeyLimitsInput;

export interface RequestLog {
  id: string;
  ts: number;
  keyId: string | null;
  keyName: string | null;
  providerId: string | null;
  providerName: string | null;
  model: string | null;
  surface: Surface;
  stream: boolean;
  status: number;
  ok: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  latencyMs: number | null;
  ttfbMs: number | null;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  attempts: number;
  clientIp: string | null;
  userAgent: string | null;
}

export interface Attempt {
  id: string;
  requestId: string;
  ts: number;
  providerId: string;
  providerName: string | null;
  attempt: number;
  status: number | null;
  ok: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  latencyMs: number | null;
}

export interface SessionInfo {
  id: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  clientIp: string | null;
  userAgent: string | null;
  current: boolean;
}

export interface AuditItem {
  id: string;
  ts: number;
  actor: string;
  action: string;
  target: string | null;
  detail: string | null;
}

/** F-03: query accepted by the audit listing/export endpoints. */
export interface AuditQuery {
  action?: string;
  actor?: string;
  since?: number;
  until?: number;
  limit?: number;
  offset?: number;
}

export interface AuditListResponse {
  items: AuditItem[];
  total: number;
  limit: number;
  offset: number;
}

export interface StatsSeriesPoint {
  t: number;
  requests: number;
  errors: number;
  tokens: number;
}

interface StatsTotals {
  requests: number;
  ok: number;
  errors: number;
  successRate: number;
  streaming: number;
  tokensIn: number;
  tokensOut: number;
  tokensTotal: number;
  reasoningTokens: number;
  cachedTokens: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  avgTtfbMs: number;
}

interface ProviderHealth {
  id: string;
  name: string;
  status: ProviderStatus;
  enabled: boolean;
  cooldownUntil: number | null;
  lastLatencyMs: number | null;
  successCount: number;
  failureCount: number;
  lastError: string | null;
  lastCheckedAt: number | null;
}

interface StatsHealth {
  /** `down` is emitted when no enabled provider exists; `degraded` when every enabled one is failing. */
  status: StatsHealthStatus;
  activeRequests: number;
  providers: ProviderHealth[];
  modelsEnabled: number;
  keysActive: number;
}

type StatsHealthStatus = ProviderStatus | 'ok' | 'degraded' | 'down';

export interface StatsResponse {
  window: StatsWindow;
  windowMs: number;
  activeRequests: number;
  /** Exact counts for the trailing 60s, independent of the series bucket size. */
  requestsLast60s: number;
  errorsLast60s: number;
  totals: StatsTotals;
  series: StatsSeriesPoint[];
  byModel: Array<{ model: string; requests: number; tokens: number; errors: number; avgLatencyMs: number }>;
  byProvider: Array<{ providerId: string; providerName: string; requests: number; errors: number; avgLatencyMs: number }>;
  bySurface: Array<{ surface: string; requests: number; errors: number }>;
  byKey: Array<{ keyId: string; keyName: string; requests: number; tokens: number }>;
  byStatus: Array<{ status: number; requests: number }>;
  recentErrors: Array<{
    ts: number;
    model: string | null;
    providerName: string | null;
    status: number;
    errorCode: string | null;
    errorMessage: string | null;
  }>;
  health: StatsHealth;
}

export interface Bootstrap {
  version: string;
  uptimeMs: number;
  startedAt: number;
  gatewayReady: boolean;
  hasProviders: boolean;
  hasApiKeys: boolean;
  hasModels: boolean;
  providerCount: number;
  modelCount: number;
  keyCount: number;
  syncedAt: number | null;
  syncProviderId: string | null;
  activeRequests: number;
  settings: SettingsView;
}

export type SettingsValues = Record<string, string>;

/**
 * The settings map as the admin API serializes it: every stored key plus a boolean
 * `passwordSet` flag (the password hash itself never leaves the server).
 */
export type SettingsView = SettingsValues & { passwordSet?: boolean };

/** Drops the non-string flags (`passwordSet`) so the map can be edited as text. */
export function settingsValues(view: SettingsView | null | undefined): SettingsValues {
  const values: SettingsValues = {};
  for (const [key, value] of Object.entries(view ?? {})) {
    if (typeof value === 'string') values[key] = value;
  }
  return values;
}

interface ServerCounts {
  providers?: number;
  models?: number;
  modelsEnabled?: number;
  keys?: number;
  keysActive?: number;
  logs?: number;
  sessions?: number;
  sessionsActive?: number;
  audit?: number;
  [key: string]: number | undefined;
}

export interface SettingsResponse {
  settings: SettingsView;
  sessions: SessionInfo[];
  dbPath: string;
  dataDir: string;
  version: string;
  uptimeMs: number;
  startedAt?: number;
  syncedAt?: number | null;
  syncProviderId?: string | null;
  counts: ServerCounts;
}

export interface SettingsPatchResponse {
  settings: SettingsView;
  /** Keys the server applied. */
  changed: string[];
  /** Keys the server did not recognise or rejected; the UI must surface these. */
  ignored: string[];
}

/**
 * A settings backup produced by `POST /admin/api/settings/export`. It holds live secrets
 * (provider API keys, gateway key hashes, the dashboard password hash) and never any
 * request logs, so it must be handled like a credential file.
 */
export interface SettingsSnapshot {
  kind: 'opencode-router.settings';
  version: 1;
  exportedAt: number;
  app: { name: string; version: string };
  settings: SettingsValues;
  providers: unknown[];
  models: unknown[];
  apiKeys: unknown[];
}

/** Result of `POST /admin/api/settings/import`. */
export interface SettingsImportResult {
  ok: true;
  imported: { settings: number; providers: number; models: number; apiKeys: number };
  /** Dashboard sessions other than the caller's that the restore signed out. */
  sessionsRevoked: number;
}

/** One row of `GET /admin/api/activity`: a request log row or a provider audit entry. */
export interface ActivityItem {
  id: string;
  type: 'request' | 'provider';
  ts: number;
  title: string;
  status: number | null;
  ok: boolean;
  model: string | null;
  providerName: string | null;
  keyName: string | null;
  latencyMs: number | null;
  totalTokens: number;
  errorCode: string | null;
  errorMessage: string | null;
  stream: boolean;
}

export interface LogQuery {
  limit?: number;
  offset?: number;
  surface?: string;
  model?: string;
  providerId?: string;
  keyId?: string;
  ok?: boolean | string;
  stream?: boolean | string;
  search?: string;
  since?: number;
  until?: number;
}

export interface LogListResponse {
  logs: RequestLog[];
  total: number;
  limit: number;
  offset: number;
}

export interface LogDetailResponse {
  log: RequestLog;
  attempts: Attempt[];
}

/** B-21: one entry of the additive per-provider report from `POST /models/sync`. */
export interface SyncProviderOutcome {
  providerId: string;
  providerName: string;
  ok: boolean;
  /** Set when the upstream answered 2xx without a recognizable model list. */
  warning: string | null;
  /** Client-safe failure message; the upstream detail stays server-side. */
  error: string | null;
  added: number;
  updated: number;
  removed: number;
  total: number;
  latencyMs: number;
}

export interface SyncResult {
  added: number;
  updated: number;
  removed: number;
  total: number;
  providerId?: string | null;
  syncedAt?: number;
  /** Round-trip time measured by the server for a single-provider sync. */
  latencyMs?: number;
  /** B-21: present when the upstream answered without a recognizable model list. */
  warning?: string;
  /** B-21: per-provider outcomes when the bare `/models/sync` route ran. */
  providers?: SyncProviderOutcome[];
}

/* ------------------------------------------------------- diagnostics (C-06) */

export type DiagnosticStatus = 'ok' | 'warn' | 'fail';

export interface DiagnosticCheck {
  id: string;
  status: DiagnosticStatus;
  detail: string;
}

export interface DiagnosticsResponse {
  scheduler: {
    running: boolean;
    lastSyncAt: number | null;
    lastSyncError: string | null;
    nextSyncInMs: number | null;
    lastRecoveryAt: number | null;
  };
  storage: {
    dbPath: string;
    walSizeBytes: number | null;
    dbSizeBytes: number | null;
    busyTimeoutMs: number | null;
    logRows: number | null;
    attemptRows: number | null;
    sessionRows: number | null;
    oldestLogTs: number | null;
  };
  checks: DiagnosticCheck[];
}

export interface TestResult {
  ok: boolean;
  status: number | null;
  latencyMs: number | null;
  models: number;
  error: string | null;
}

export interface LoginResponse {
  ok: true;
  expiresAt: number;
}

export interface RotateSecretResponse {
  ok: true;
  secret: string;
  sessionsRevoked: number | boolean;
  notes: string;
}

export interface SessionResponse {
  authenticated: boolean;
  expiresAt?: number;
  version: string;
  uptimeMs: number;
  startedAt: number;
}

export interface LiveStats {
  activeRequests: number;
  requestsLast60s: number;
  errorsLast60s: number;
  at: number;
}

export interface RequestStartEvent {
  id: string;
  ts: number;
  surface: Surface;
  model: string | null;
  stream: boolean;
  keyName: string | null;
}

export interface RequestEndEvent {
  log: RequestLog;
}

export interface ProviderUpdateEvent {
  providerId: string;
  state: string;
  status: number | null;
  message: string | null;
  ts: number;
}

export const SURFACES: Surface[] = ['chat', 'responses', 'messages', 'embeddings'];

export const DEFAULT_MODEL_CAPABILITIES: ModelCapabilities = {
  tools: true,
  input: ['text'],
  output: ['text'],
  temperature: true,
};

export const DEFAULT_MODEL_REASONING: ModelReasoning = {
  supported: false,
  efforts: [],
  defaultEffort: null,
};

export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const IO_MODALITIES = ['text', 'image', 'audio', 'video', 'pdf'] as const;
