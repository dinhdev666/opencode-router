/**
 * Shared domain types for OpenCode Router.
 * These types are the frozen contract between the DB layer, the gateway and the admin API.
 */

/**
 * Gateway API surfaces. `chat`/`responses`/`embeddings` are OpenAI-shaped (their error
 * envelopes come from the same branch of `ApiError.toJSON`); `messages` is Anthropic.
 */
export type Surface = 'chat' | 'responses' | 'messages' | 'embeddings';

export type ProviderStatus = 'unknown' | 'ok' | 'error' | 'cooldown';

export interface ProviderRow {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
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
  headers: Record<string, string>;
  modelAliases: Record<string, string>;
  maxConcurrency: number;
  weight: number;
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
  source: 'sync' | 'manual';
  createdAt: number;
  updatedAt: number;
}

export interface ApiKeyRow {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  keySuffix: string;
  enabled: boolean;
  requestCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  revokedAt: number | null;
  /** C3: requests allowed per minute for this key; `0` means unlimited. */
  rateLimitRpm: number;
  /** C3: exact model ids this key may call; an empty array allows every model. */
  allowedModels: string[];
  /** F-01: optional expiry timestamp (epoch ms); null/undefined means no expiry. */
  expiresAt: number | null;
  dailyRequestLimit: number;
  dailyTokenLimit: number;
  monthlyTokenLimit: number;
}

/** Optional C3 limits accepted by `Repo.createApiKey`. */
export interface ApiKeyLimitsInput {
  rateLimitRpm?: number;
  allowedModels?: string[];
  expiresAt?: number | null;
  dailyRequestLimit?: number;
  dailyTokenLimit?: number;
  monthlyTokenLimit?: number;
}

/** The request-budget / allowlist half of `Repo.updateApiKey`'s patch. */
export interface ApiKeyLimitsPatch {
  rateLimitRpm?: number;
  allowedModels?: string[];
  expiresAt?: number | null;
  dailyRequestLimit?: number;
  dailyTokenLimit?: number;
  monthlyTokenLimit?: number;
}

export interface RequestLogRow {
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
  upstreamRequestId?: string | null;
}

export interface AttemptRow {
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
  upstreamRequestId?: string | null;
}

export interface SessionRow {
  id: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
  clientIp: string | null;
  userAgent: string | null;
}

export interface AuditRow {
  id: string;
  ts: number;
  actor: string;
  action: string;
  target: string | null;
  detail: string | null;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
}

export const EMPTY_USAGE: Usage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
};

export type Json = Record<string, unknown>;
