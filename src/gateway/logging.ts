import type { AppContext } from '../core/context.js';
import type { ApiKeyRow, AttemptRow, ProviderRow, RequestLogRow, Surface, Usage } from '../types.js';
import { uuid } from '../util/crypto.js';
import { emptyUsage } from './usage.js';

export function newAttempt(input: {
  requestId: string;
  providerId: string;
  providerName: string | null;
  attempt: number;
  status: number | null;
  ok: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  latencyMs: number | null;
}): AttemptRow {
  return {
    id: uuid(),
    requestId: input.requestId,
    ts: Date.now(),
    providerId: input.providerId,
    providerName: input.providerName,
    attempt: input.attempt,
    status: input.status,
    ok: input.ok,
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    latencyMs: input.latencyMs,
  };
}

export interface RequestLogInput {
  requestId: string;
  startedAt: number;
  key: ApiKeyRow | null;
  provider?: ProviderRow | null;
  model: string | null;
  surface: Surface;
  stream: boolean;
  status: number;
  ok: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  ttfbMs: number | null;
  usage?: Usage | null;
  attempts: number;
  clientIp: string | null;
  userAgent: string | null;
}

/**
 * Writes the single `request_logs` row for a gateway request and emits the
 * paired `request:end` event (golden rule 3). Logging failures never break the
 * response, so they are reported through the server logger instead.
 */
export function recordRequestLog(ctx: AppContext, input: RequestLogInput): RequestLogRow {
  const usage = input.usage ?? emptyUsage();
  const log: RequestLogRow = {
    id: input.requestId,
    ts: input.startedAt,
    keyId: input.key?.id ?? null,
    keyName: input.key?.name ?? null,
    providerId: input.provider?.id ?? null,
    providerName: input.provider?.name ?? null,
    model: input.model,
    surface: input.surface,
    stream: input.stream,
    status: input.status,
    ok: input.ok,
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    latencyMs: Date.now() - input.startedAt,
    ttfbMs: input.ttfbMs,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    reasoningTokens: usage.reasoningTokens,
    cachedTokens: usage.cachedTokens,
    attempts: input.attempts,
    clientIp: input.clientIp,
    userAgent: input.userAgent,
  };
  try {
    ctx.repo.insertLog(log);
  } catch (error) {
    ctx.logger.warn({ err: error, requestId: input.requestId }, 'failed to insert gateway request log');
  }
  ctx.events.emitRequestEnd({ log });
  return log;
}