import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ProviderEvent, RequestEndEvent, RequestStartEvent } from '../core/events.js';
import type { ApiKeyRow, AttemptRow, ProviderRow, RequestLogRow, Surface, Usage } from '../types.js';
import { uuid } from '../util/crypto.js';
import { sanitizeErrorCode, sanitizeErrorMessage, type ApiError } from '../util/errors.js';
import { MAX_MODEL_ID_CHARS } from '../util/models.js';
import { recordRequestMetrics } from '../admin/metrics.js';
import { emptyUsage } from './usage.js';

/**
 * GW-14: dashboard SSE listeners run synchronously inside the request path, so a
 * throwing listener must never take the reply (or the log row) down with it.
 */
function guardedEmit(ctx: AppContext, name: string, emit: () => void): void {
  try {
    emit();
  } catch (error) {
    ctx.logger.warn({ err: error, event: name }, 'gateway event listener threw');
  }
}

export function emitRequestStart(ctx: AppContext, event: RequestStartEvent): void {
  guardedEmit(ctx, 'request:start', () => ctx.events.emitRequestStart(event));
}

function emitRequestEnd(ctx: AppContext, event: RequestEndEvent): void {
  guardedEmit(ctx, 'request:end', () => ctx.events.emitRequestEnd(event));
}

export function emitProvider(ctx: AppContext, event: ProviderEvent): void {
  guardedEmit(ctx, 'provider:update', () => ctx.events.emitProvider(event));
}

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
  upstreamRequestId?: string | null;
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
    errorCode: input.errorCode === null ? null : sanitizeErrorCode(input.errorCode),
    errorMessage: input.errorMessage === null ? null : sanitizeErrorMessage(input.errorMessage),
    latencyMs: input.latencyMs,
    upstreamRequestId: input.upstreamRequestId ?? null,
  };
}

/**
 * Minimal logging by default: a `User-Agent` is unbounded client input, so only a short
 * prefix is persisted — enough to tell SDKs/clients apart without storing kilobytes per
 * request (the dashboard never needs the full value).
 */
export const MAX_LOG_USER_AGENT_CHARS = 120;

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
  upstreamRequestId?: string | null;
}

/**
 * Writes the single `request_logs` row for a gateway request and emits the
 * paired `request:end` event (golden rule 3). Logging failures never break the
 * response, so they are reported through the server logger instead.
 */
export function recordRequestLog(ctx: AppContext, input: RequestLogInput): RequestLogRow {
  const usage = input.usage ?? emptyUsage();
  // A5: this is the single choke point every gateway path writes through, so the
  // SPEC §2.6 clamp/control-strip/scrub cannot be bypassed by a producer (connection
  // errors, body/stream failures, write failures) that forgot to sanitize its message.
  const errorMessage =
    input.errorMessage === null
      ? null
      : sanitizeErrorMessage(input.errorMessage, input.provider ? [input.provider.apiKey] : []);
  const log: RequestLogRow = {
    id: input.requestId,
    ts: input.startedAt,
    keyId: input.key?.id ?? null,
    keyName: input.key?.name ?? null,
    providerId: input.provider?.id ?? null,
    providerName: input.provider?.name ?? null,
    model:
      input.model === null
        ? null
        : input.model.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_MODEL_ID_CHARS) || null,
    surface: input.surface,
    stream: input.stream,
    status: input.status,
    ok: input.ok,
    errorCode: input.errorCode === null ? null : sanitizeErrorCode(input.errorCode),
    errorMessage,
    latencyMs: Date.now() - input.startedAt,
    ttfbMs: input.ttfbMs,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    reasoningTokens: usage.reasoningTokens,
    cachedTokens: usage.cachedTokens,
    attempts: input.attempts,
    clientIp: input.clientIp,
    userAgent:
      input.userAgent === null || input.userAgent === undefined
        ? null
        : input.userAgent.slice(0, MAX_LOG_USER_AGENT_CHARS),
    upstreamRequestId: input.upstreamRequestId ?? null,
  };
  recordRequestMetrics(log);
  try {
    ctx.repo.insertLog(log);
  } catch (error) {
    ctx.logger.warn({ err: error, requestId: input.requestId }, 'failed to insert gateway request log');
  }
  emitRequestEnd(ctx, { log });
  return log;
}

/**
 * The gateway request-state fields `logRejectedRequest` touches. Structural on purpose:
 * `preauth.ts` already imports this module, so importing `GatewayRequestState` back would
 * create a cycle.
 */
export interface RejectedRequestState {
  requestId: string;
  startedAt: number;
  key: ApiKeyRow | null;
  logged: boolean;
}

/**
 * Writes the single `request_logs` row for a request the gateway rejected before any
 * provider attempt (golden rule 3). Rejections that happen before the pre-auth hook
 * emitted `request:start` pass `emitStart` so the log row never becomes an orphan
 * `request:end`. The caller still answers with `sendApiError`.
 */
export function logRejectedRequest(
  ctx: AppContext,
  request: FastifyRequest,
  state: RejectedRequestState,
  surface: Surface,
  error: ApiError,
  options: { emitStart?: boolean; model?: string | null } = {},
): void {
  if (options.emitStart === true) {
    emitRequestStart(ctx, {
      id: state.requestId,
      ts: state.startedAt,
      surface,
      model: options.model ?? null,
      stream: false,
      keyName: state.key?.name ?? null,
    });
  }
  recordRequestLog(ctx, {
    requestId: state.requestId,
    startedAt: state.startedAt,
    key: state.key,
    model: options.model ?? null,
    surface,
    stream: false,
    status: error.status,
    ok: false,
    errorCode: sanitizeErrorCode(error.code ?? error.type),
    errorMessage: error.message,
    ttfbMs: null,
    attempts: 0,
    clientIp: request.ip ?? null,
    userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
  });
  state.logged = true;
}
