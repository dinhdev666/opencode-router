import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decActiveRequests, incActiveRequests, type AppContext } from '../core/context.js';
import type { ApiKeyRow, Json, ProviderRow, Surface, Usage } from '../types.js';
import { ApiError, isRetryableStatus, upstreamErrorFrom } from '../util/errors.js';
import { SseParser } from '../util/sse.js';
import { upstreamFetch, type UpstreamResponse } from '../util/upstream.js';
import { forwardHeaders } from './forward-headers.js';
import { sendApiError } from './errors.js';
import { emitProvider, newAttempt, recordRequestLog } from './logging.js';
import { normalizeBody } from './normalize.js';
import { gatewayState } from './preauth.js';
import { orderProviders, parseRotationStrategy } from './rotation.js';
import { emptyUsage, extractUsageFromFrame, extractUsageFromJson, mergeUsage } from './usage.js';

export interface ProxyRoute {
  url: string;
  surface: Surface;
  upstreamPath: string;
  countTokens?: boolean;
}

/** Hard cap on one unterminated SSE frame (GW-05); prevents unbounded buffering. */
export const SSE_MAX_FRAME_BYTES = 1024 * 1024;
/** `stream_idle_timeout_ms` bounds (SPEC §2.5). */
const MIN_STREAM_IDLE_MS = 1_000;
const DEFAULT_STREAM_IDLE_MS = 120_000;

/** Upstream response headers that are meaningful to SDK clients (GW-09). */
const RESPONSE_HEADER_ALLOWLIST = [
  'retry-after',
  'request-id',
  'x-request-id',
  'openai-processing-ms',
  'openai-version',
  'anthropic-version',
] as const;
const RESPONSE_HEADER_PREFIXES = ['x-ratelimit-', 'anthropic-ratelimit-', 'x-stainless-'] as const;

const PROXY_ROUTES: ProxyRoute[] = [
  { url: '/v1/chat/completions', surface: 'chat', upstreamPath: '/chat/completions' },
  { url: '/v1/responses', surface: 'responses', upstreamPath: '/responses' },
  { url: '/v1/messages', surface: 'messages', upstreamPath: '/messages' },
  {
    url: '/v1/messages/count_tokens',
    surface: 'messages',
    upstreamPath: '/messages/count_tokens',
    countTokens: true,
  },
];

/** Decodes `retry-after` (delta seconds or HTTP-date) into milliseconds. */
export function retryAfterMs(value: string | null, now = Date.now()): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10) * 1000;
  const date = Date.parse(trimmed);
  if (!Number.isFinite(date)) return null;
  return Math.max(0, date - now);
}

function isTimeoutReason(reason: string | null): boolean {
  if (reason === null) return false;
  return reason === 'upstream timeout' || reason.includes('idle timeout');
}

/** True when a failed attempt was actually a deadline abort (not e.g. ECONNREFUSED). */
function isTimeoutFailure(error: ApiError | null | undefined): boolean {
  if (!error) return false;
  return error.type === 'timeout_error' || error.code === 'upstream_timeout';
}

/**
 * HTTP status for a failure that happened while reading an upstream response body
 * (GW-03). A truncated body on a `2xx` upstream response is a gateway-side failure
 * and must never be answered with that 2xx status, or SDKs parse the error envelope
 * as a completion. An upstream status that is already an error is kept as is.
 */
export function bodyReadFailureStatus(upstreamStatus: number, timedOut: boolean): number {
  if (timedOut) return 504;
  return upstreamStatus >= 400 ? upstreamStatus : 502;
}

/** Smallest still-active cooldown across enabled providers, or null (FEAT-06). */
export function smallestCooldownUntil(providers: ProviderRow[], now = Date.now()): number | null {
  let smallest: number | null = null;
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const until = provider.cooldownUntil;
    if (until === null || until <= now) continue;
    if (smallest === null || until < smallest) smallest = until;
  }
  return smallest;
}

/** `Retry-After` is whole seconds and never 0 for a rate-limit answer (FEAT-06). */
export function retryAfterSeconds(cooldownUntil: number | null, now = Date.now()): number {
  if (cooldownUntil === null) return 1;
  return Math.max(1, Math.ceil((cooldownUntil - now) / 1000));
}

/**
 * Drops every character Node refuses in a header value (`ERR_INVALID_CHAR`): control
 * characters, CR/LF injection attempts and anything outside Latin-1 (GW-10).
 */
export function sanitizeHeaderValue(value: string): string {
  return value.replace(/[^\t\x20-\x7E\x80-\xFF]/g, '');
}

/**
 * Picks the upstream response headers worth forwarding to the SDK client (GW-09):
 * retry/backoff and rate-limit signals plus request ids. `overrides` (router
 * headers, content-type/length, SSE framing) always win, and `content-encoding`
 * never ships because the gateway already decoded the body.
 */
export function forwardedResponseHeaders(
  upstream: Headers,
  overrides: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  upstream.forEach((value, name) => {
    const lower = name.toLowerCase();
    const allowed =
      (RESPONSE_HEADER_ALLOWLIST as readonly string[]).includes(lower) ||
      RESPONSE_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
    if (allowed && value.length > 0) out[lower] = value;
  });
  for (const [name, value] of Object.entries(overrides)) out[name] = value;
  return out;
}

interface SurfaceOutcome {
  status: number;
  ok: boolean;
  aborted: boolean;
  timedOut: boolean;
  ttfbMs: number | null;
  usage: Usage;
  errorCode: string | null;
  errorMessage: string | null;
}

interface RequestGuard {
  readonly signal: AbortSignal;
  readonly aborted: boolean;
  dispose(): void;
}

/** Tracks client disconnects and aborts the upstream request when the client goes away. */
function createRequestGuard(request: FastifyRequest, reply: FastifyReply): RequestGuard {
  const controller = new AbortController();
  const socket = request.raw.socket;
  let aborted = false;
  const markAborted = (): void => {
    if (reply.raw.writableEnded) return;
    aborted = true;
    if (!controller.signal.aborted) controller.abort(new Error('client aborted'));
  };
  const onReplyClose = (): void => markAborted();
  const onRequestClose = (): void => markAborted();
  const onSocketClose = (): void => markAborted();
  reply.raw.on('close', onReplyClose);
  // Note: `request.raw`'s own 'close' fires when the request message completes,
  // not when the client disconnects, so only the socket + response are watched.
  request.raw.on('aborted', onRequestClose);
  socket?.once('close', onSocketClose);
  return {
    signal: controller.signal,
    get aborted(): boolean {
      return aborted;
    },
    dispose(): void {
      reply.raw.off('close', onReplyClose);
      request.raw.off('aborted', onRequestClose);
      socket?.off('close', onSocketClose);
    },
  };
}

function readBody(request: FastifyRequest): Json {
  const body = request.body;
  if (body === undefined || body === null) {
    throw new ApiError('invalid_request_error', 'Request body is required.', { code: 'invalid_request' });
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError('invalid_request_error', 'Request body must be a JSON object.', {
      code: 'invalid_request',
    });
  }
  return body as Json;
}

function routerHeaders(provider: ProviderRow, requestId: string, attempts: number): Record<string, string> {
  // GW-10: provider ids/names are operator supplied; a CR/LF or a non-Latin-1
  // character would make Node throw ERR_INVALID_CHAR for every request.
  return {
    'x-opencode-router-provider': sanitizeHeaderValue(provider.id),
    'x-opencode-router-name': sanitizeHeaderValue(provider.name),
    'x-opencode-router-request-id': sanitizeHeaderValue(requestId),
    'x-opencode-router-attempts': String(attempts),
  };
}

function disposeUpstream(upstream: UpstreamResponse): void {
  try {
    upstream.dispose();
  } catch {
    /* already released */
  }
}

/* ------------------------------------------------------------------ upstream */

type AttemptResult =
  | { kind: 'ok'; response: UpstreamResponse; latencyMs: number }
  | { kind: 'retry' | 'fatal'; status: number | null; error: ApiError; latencyMs: number }
  | { kind: 'abort'; latencyMs: number; timedOut: boolean; error: ApiError | null };

async function readResponseText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

interface AttemptOptions {
  requestId: string;
  attempt: number;
  /** Total deadline for the whole upstream exchange (headers + body). */
  timeoutMs: number;
  cooldownMs: number;
  userAgent: string;
  signal: AbortSignal;
  headers: Record<string, string>;
  /** Raw client bytes; forwarded verbatim so no byte is rewritten (FIX-09/GW-08). */
  rawBody: Buffer | null;
  body: Json;
  /** Streaming chat needs an SSE accept header when the client did not send one. */
  stream: boolean;
}

async function runAttempt(
  ctx: AppContext,
  provider: ProviderRow,
  route: ProxyRoute,
  options: AttemptOptions,
): Promise<AttemptResult> {
  const startedAt = Date.now();
  let upstream: UpstreamResponse | null = null;
  try {
    upstream = await upstreamFetch({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      path: route.upstreamPath,
      method: 'POST',
      ...(options.rawBody !== null ? { rawBody: options.rawBody } : { body: options.body }),
      headers: options.headers,
      timeoutMs: options.timeoutMs,
      userAgent: options.userAgent,
      signal: options.signal,
      stream: options.stream,
      // GW-07: only the Anthropic Messages surface gets an anthropic-version default.
      anthropic: route.surface === 'messages',
      // 3xx never followed: the provider key must not cross origins (FIX-08).
      redirect: 'manual',
    });
    const latencyMs = Date.now() - startedAt;

    if (upstream.ok) {
      ctx.repo.insertAttempt(
        newAttempt({
          requestId: options.requestId,
          providerId: provider.id,
          providerName: provider.name,
          attempt: options.attempt,
          status: upstream.status,
          ok: true,
          errorCode: null,
          errorMessage: null,
          latencyMs,
        }),
      );
      ctx.repo.recordProviderSuccess(provider.id, latencyMs);
      emitProvider(ctx, {
        providerId: provider.id,
        state: 'ok',
        status: upstream.status,
        message: null,
        ts: Date.now(),
      });
      return { kind: 'ok', response: upstream, latencyMs };
    }

    // The error body is fully read here, so the upstream timeout/abort wiring is
    // released before the failover decision (FIX-04 keeps no stray timers).
    const text = await readResponseText(upstream.response);
    disposeUpstream(upstream);
    const mapped =
      upstream.status >= 300 && upstream.status < 400
        ? new ApiError('api_error', `Upstream provider "${provider.name}" tried to redirect the request (HTTP ${upstream.status}); redirects are not followed.`, {
            status: 502,
            code: 'upstream_redirect',
          })
        : upstreamErrorFrom(upstream.status, text, provider.name);
    ctx.repo.insertAttempt(
      newAttempt({
        requestId: options.requestId,
        providerId: provider.id,
        providerName: provider.name,
        attempt: options.attempt,
        status: upstream.status,
        ok: false,
        errorCode: mapped.code ?? mapped.type,
        errorMessage: mapped.message,
        latencyMs,
      }),
    );

    if (upstream.status >= 300 && upstream.status < 400) {
      // FIX-08: a redirect is a provider misconfiguration, not a rate limit.
      // It is fatal for this request (single attempt, logged, cooled down) so the
      // credentials are never replayed to the redirect target.
      ctx.repo.recordProviderFailure(provider.id, upstream.status, mapped.message, options.cooldownMs);
      emitProvider(ctx, {
        providerId: provider.id,
        state: 'error',
        status: upstream.status,
        message: mapped.message,
        ts: Date.now(),
      });
      return { kind: 'fatal', status: upstream.status, error: mapped, latencyMs };
    }

    if (isRetryableStatus(upstream.status)) {
      // FEAT-01: an upstream Retry-After is authoritative when longer than the
      // configured cooldown, so the provider is not retried before it recovers.
      const retryAfter = retryAfterMs(upstream.headers.get('retry-after'));
      const cooldownMs = retryAfter === null ? options.cooldownMs : Math.max(options.cooldownMs, retryAfter);
      ctx.repo.recordProviderFailure(provider.id, upstream.status, mapped.message, cooldownMs);
      emitProvider(ctx, {
        providerId: provider.id,
        state: 'cooldown',
        status: upstream.status,
        message: mapped.message,
        ts: Date.now(),
      });
      return { kind: 'retry', status: upstream.status, error: mapped, latencyMs };
    }

    // 400/401/403/404/422 & friends: the client request is at fault, do not burn other providers.
    return { kind: 'fatal', status: upstream.status, error: mapped, latencyMs };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const abortReason = upstream?.abortReason ?? null;
    if (options.signal.aborted) {
      return {
        kind: 'abort',
        latencyMs,
        timedOut: false,
        error: new ApiError('connection_error', 'Client aborted the request.', { code: 'client_aborted' }),
      };
    }
    if (isTimeoutReason(abortReason)) {
      const timeoutError =
        error instanceof ApiError
          ? error
          : new ApiError('timeout_error', `Upstream provider "${provider.name}" timed out.`, {
              code: 'upstream_timeout',
            });
      // GW-02: a timed-out attempt is an ordinary failed attempt: it gets its
      // `request_attempts` row, a provider cooldown and a provider event, so the
      // provider is not retried first on the next request.
      ctx.repo.insertAttempt(
        newAttempt({
          requestId: options.requestId,
          providerId: provider.id,
          providerName: provider.name,
          attempt: options.attempt,
          status: null,
          ok: false,
          errorCode: timeoutError.code ?? timeoutError.type,
          errorMessage: timeoutError.message,
          latencyMs,
        }),
      );
      ctx.repo.recordProviderFailure(provider.id, null, timeoutError.message, options.cooldownMs);
      emitProvider(ctx, {
        providerId: provider.id,
        state: 'error',
        status: null,
        message: timeoutError.message,
        ts: Date.now(),
      });
      return { kind: 'abort', latencyMs, timedOut: true, error: timeoutError };
    }
    const apiError =
      error instanceof ApiError
        ? error
        : new ApiError('connection_error', error instanceof Error ? error.message : String(error));
    ctx.repo.insertAttempt(
      newAttempt({
        requestId: options.requestId,
        providerId: provider.id,
        providerName: provider.name,
        attempt: options.attempt,
        status: null,
        ok: false,
        errorCode: apiError.code ?? apiError.type,
        errorMessage: apiError.message,
        latencyMs,
      }),
    );
    ctx.repo.recordProviderFailure(provider.id, null, apiError.message, options.cooldownMs);
    emitProvider(ctx, {
      providerId: provider.id,
      state: 'error',
      status: null,
      message: apiError.message,
      ts: Date.now(),
    });
    return { kind: 'retry', status: null, error: apiError, latencyMs };
  }
}

/* ---------------------------------------------------------------- passthrough */

/**
 * Removes provider-internal `x_opencode` keys from a parsed payload: at its top
 * level and inside the known event wrappers (`response`, `message`) that the
 * Responses / Messages SSE surfaces use. Returns the input untouched when there
 * is nothing to strip so byte-faithful forwarding is preserved.
 */
export function stripXOpencode(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = { ...record };
  if ('x_opencode' in out) {
    delete out.x_opencode;
    changed = true;
  }
  for (const wrapper of ['response', 'message']) {
    const nested = out[wrapper];
    if (
      nested &&
      typeof nested === 'object' &&
      !Array.isArray(nested) &&
      'x_opencode' in (nested as Record<string, unknown>)
    ) {
      const nestedCopy = { ...(nested as Record<string, unknown>) };
      delete nestedCopy.x_opencode;
      out[wrapper] = nestedCopy;
      changed = true;
    }
  }
  return changed ? out : value;
}

/** Removes provider-internal `x_opencode` keys, keeping all other bytes when possible. */
export function stripTopLevelXOpencode(buffer: Buffer): Buffer {
  const text = buffer.toString('utf8');
  if (!text.includes('x_opencode')) return buffer;
  try {
    const parsed = JSON.parse(text) as unknown;
    const stripped = stripXOpencode(parsed);
    if (stripped !== parsed) return Buffer.from(JSON.stringify(stripped), 'utf8');
  } catch {
    /* not JSON, forward untouched */
  }
  return buffer;
}

/** Rewrites a single SSE frame only when it carries a provider `x_opencode` key. */
export function rewriteSseFrame(frame: string): string {
  if (!frame.includes('x_opencode')) return frame;
  const lines = frame.split('\n');
  const index = lines.findIndex((line) => line.startsWith('data:'));
  if (index === -1) return frame;
  const payload = lines[index]!.slice(5).replace(/^ /, '');
  if (!payload.startsWith('{')) return frame;
  try {
    const parsed = JSON.parse(payload) as unknown;
    const stripped = stripXOpencode(parsed);
    if (stripped === parsed) return frame;
    lines[index] = `data: ${JSON.stringify(stripped)}`;
    return lines.join('\n');
  } catch {
    return frame;
  }
}

/**
 * Forwards one completed frame. The original bytes are written untouched; the
 * frame is decoded only to look for `x_opencode` and re-encoded only when the
 * rewrite actually changed it (FIX-03: invalid UTF-8 and BOMs stay verbatim).
 */
function writeFrame(reply: FastifyReply, frame: Buffer, delimiter: Buffer): boolean {
  if (reply.raw.writableEnded || reply.raw.destroyed) return false;
  const text = frame.toString('utf8');
  const rewritten = rewriteSseFrame(text);
  const bytes = rewritten === text ? frame : Buffer.from(rewritten, 'utf8');
  try {
    reply.raw.write(bytes);
    reply.raw.write(delimiter);
    return true;
  } catch {
    return false;
  }
}

/** Returns the byte range of the frame terminator, favouring CRLFCRLF when earlier. */
function nextBoundary(buffer: Buffer): { index: number; length: number } | null {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return null;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
}

/**
 * Waits for the response socket to drain after `write()` returned false, racing
 * the client-abort signal and the upstream timeout so a stalled client cannot
 * pin a request forever (FIX-05).
 */
function waitForDrain(reply: FastifyReply, guard: RequestGuard, timeoutMs: number): Promise<'drain' | 'abort' | 'timeout'> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: 'drain' | 'abort' | 'timeout'): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onDrain = (): void => finish('drain');
    const onAbort = (): void => finish('abort');
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      reply.raw.off('drain', onDrain);
      guard.signal.removeEventListener('abort', onAbort);
    };
    reply.raw.once('drain', onDrain);
    guard.signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface StreamContext {
  reply: FastifyReply;
  requestId: string;
  provider: ProviderRow;
  upstream: UpstreamResponse;
  attempts: number;
  requestStartedAt: number;
  guard: RequestGuard;
  /** Idle gap allowed between upstream chunks before the stream is aborted. */
  idleMs: number;
}

async function streamSurface(input: StreamContext): Promise<SurfaceOutcome> {
  const { reply, requestId, provider, upstream, attempts, requestStartedAt, guard } = input;
  let usage = emptyUsage();
  let ttfbMs: number | null = null;
  let aborted = false;
  let timedOut = false;
  let frameTooLarge = false;
  let ok = true;
  let errorCode: string | null = null;
  let errorMessage: string | null = null;

  try {
    reply.hijack();
    // GW-09: forward the upstream retry/rate-limit/request-id headers alongside the
    // SSE framing; content-length is intentionally absent (chunked stream).
    reply.raw.writeHead(
      upstream.status,
      forwardedResponseHeaders(upstream.headers, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...routerHeaders(provider, requestId, attempts),
      }),
    );
    reply.raw.flushHeaders();
  } catch (error) {
    disposeUpstream(upstream);
    return {
      status: upstream.status,
      ok: false,
      aborted: false,
      timedOut: false,
      ttfbMs: null,
      usage,
      errorCode: 'response_write_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }

  const body = upstream.response.body;
  if (!body) {
    try {
      reply.raw.end();
    } catch {
      /* already closed */
    }
    disposeUpstream(upstream);
    return {
      status: upstream.status,
      ok: true,
      aborted: false,
      timedOut: false,
      ttfbMs: null,
      usage,
      errorCode: null,
      errorMessage: null,
    };
  }

  const reader = body.getReader();
  const sse = new SseParser();
  let pending: Buffer = Buffer.alloc(0);
  // The idle timer aborts the upstream when the provider stops sending bytes;
  // upstreamFetch's own timer stays alive until dispose() as the total deadline.
  let idleTimer: NodeJS.Timeout | null = null;
  const armIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => upstream.abort('idle timeout'), input.idleMs);
  };
  const clearIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };

  const onClientAbort = (): void => {
    upstream.abort('client aborted');
  };
  guard.signal.addEventListener('abort', onClientAbort, { once: true });

  try {
    if (guard.aborted) throw new Error('client aborted');
    armIdle();
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (ttfbMs === null) ttfbMs = Date.now() - requestStartedAt;
      armIdle();
      if (guard.aborted) {
        aborted = true;
        break;
      }
      const value = chunk.value;
      if (!value || value.byteLength === 0) continue;
      const merged = pending.length === 0 ? Buffer.from(value) : Buffer.concat([pending, Buffer.from(value)]);
      let boundary = nextBoundary(merged);
      let offset = 0;
      let writeFailed = false;
      while (boundary) {
        const start = offset;
        const end = offset + boundary.index;
        const frame = merged.subarray(start, end);
        const delimiter = merged.subarray(end, end + boundary.length);
        for (const message of sse.push(`${frame.toString('utf8')}\n\n`)) {
          usage = mergeUsage(usage, extractUsageFromFrame(message.data));
        }
        if (!writeFrame(reply, frame, delimiter)) {
          writeFailed = true;
          break;
        }
        offset = end + boundary.length;
        boundary = nextBoundary(merged.subarray(offset));
      }
      if (writeFailed || guard.aborted || reply.raw.destroyed) {
        aborted = true;
        break;
      }
      pending = offset >= merged.length ? Buffer.alloc(0) : merged.subarray(offset);
      // GW-05: a provider streaming bytes without `\n\n` would otherwise buffer the
      // whole response in memory (the request bodyLimit does not apply here).
      if (pending.length > SSE_MAX_FRAME_BYTES) {
        frameTooLarge = true;
        upstream.abort('upstream_frame_too_large');
        break;
      }
      if (reply.raw.writableNeedDrain) {
        const result = await waitForDrain(reply, guard, input.idleMs);
        if (result !== 'drain') {
          aborted = true;
          break;
        }
      }
    }

    if (frameTooLarge) {
      try {
        reply.raw.end();
      } catch {
        /* already closed */
      }
    } else if (!aborted) {
      if (pending.length > 0) {
        const text = pending.toString('utf8');
        for (const message of sse.push(`${text}\n\n`)) {
          usage = mergeUsage(usage, extractUsageFromFrame(message.data));
        }
        const rewritten = rewriteSseFrame(text);
        const bytes = rewritten === text ? pending : Buffer.from(rewritten, 'utf8');
        try {
          reply.raw.write(bytes);
        } catch {
          /* peer already gone */
        }
      }
      for (const message of sse.flush()) usage = mergeUsage(usage, extractUsageFromFrame(message.data));
      try {
        reply.raw.end();
      } catch {
        /* already closed */
      }
    }
  } catch (error) {
    if (guard.aborted) {
      aborted = true;
    } else if (isTimeoutReason(upstream.abortReason)) {
      timedOut = true;
      ok = false;
      errorCode = 'upstream_timeout';
      errorMessage = 'Upstream stream idle timeout.';
      try {
        reply.raw.end();
      } catch {
        /* already closed */
      }
    } else {
      ok = false;
      errorCode = 'stream_error';
      errorMessage = error instanceof Error ? error.message : String(error);
      try {
        reply.raw.end();
      } catch {
        /* already closed */
      }
    }
  } finally {
    clearIdle();
    guard.signal.removeEventListener('abort', onClientAbort);
    if (aborted || frameTooLarge) {
      try {
        await reader.cancel();
      } catch {
        /* upstream already gone */
      }
    }
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
    disposeUpstream(upstream);
  }

  if (frameTooLarge) {
    ok = false;
    errorCode = 'upstream_frame_too_large';
    errorMessage = `Upstream SSE frame exceeded ${SSE_MAX_FRAME_BYTES} bytes without a frame delimiter.`;
  }

  if (aborted) {
    ok = false;
    errorCode = 'client_aborted';
    errorMessage = 'Client aborted the request.';
  }

  return {
    status: aborted ? 499 : timedOut ? 504 : frameTooLarge ? 502 : upstream.status,
    ok,
    aborted,
    timedOut,
    ttfbMs,
    usage,
    errorCode,
    errorMessage,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function jsonSurface(
  reply: FastifyReply,
  surface: Surface,
  requestId: string,
  provider: ProviderRow,
  upstream: UpstreamResponse,
  attempts: number,
  ttfbMs: number,
): Promise<SurfaceOutcome> {
  let buffer: Buffer;
  try {
    buffer = stripTopLevelXOpencode(Buffer.from(await upstream.response.arrayBuffer()));
  } catch (error) {
    // Nothing has been written to the client yet, so the caller can still return
    // an error response; a timeout must not surface as the upstream's 2xx status.
    const timedOut = isTimeoutReason(upstream.abortReason);
    return {
      status: bodyReadFailureStatus(upstream.status, timedOut),
      ok: false,
      aborted: false,
      timedOut,
      ttfbMs,
      usage: emptyUsage(),
      errorCode: timedOut ? 'upstream_timeout' : 'upstream_body_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  } finally {
    disposeUpstream(upstream);
  }
  const usage = mergeUsage(emptyUsage(), extractUsageFromJson(parseJson(buffer.toString('utf8'))));
  // GW-09: forward the upstream retry/rate-limit/request-id headers; the router and
  // the rewritten body (content-type/length) always win.
  const headers = forwardedResponseHeaders(upstream.headers, {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
    'content-length': String(buffer.byteLength),
    ...routerHeaders(provider, requestId, attempts),
  });
  try {
    reply.hijack();
    reply.raw.writeHead(upstream.status, headers);
    reply.raw.end(buffer);
  } catch (error) {
    return {
      status: upstream.status,
      ok: false,
      aborted: false,
      timedOut: false,
      ttfbMs,
      usage,
      errorCode: 'response_write_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    status: upstream.status,
    ok: true,
    aborted: false,
    timedOut: false,
    ttfbMs,
    usage,
    errorCode: null,
    errorMessage: null,
  };
}

/**
 * `normalizeBody` returned a shallow copy; the raw bytes can only be reused when
 * no logical change happened. The JSON round-trip is the documented comparison
 * (FIX-09) and only decides *which* representation is sent, never rewrites it.
 */
function hasLogicalChange(original: Json, normalized: Json): boolean {
  return JSON.stringify(normalized) !== JSON.stringify(original);
}

/* -------------------------------------------------------------------- handler */

async function handleProxyRequest(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  route: ProxyRoute,
): Promise<void> {
  const state = gatewayState(request);
  const startedAt = state.startedAt;
  const requestId = state.requestId;
  const surface = route.surface;
  const clientIp = request.ip ?? null;
  const userAgentHeader = request.headers['user-agent'];
  const clientUserAgent = typeof userAgentHeader === 'string' ? userAgentHeader : null;

  incActiveRequests();

  const key: ApiKeyRow | null = state.key;
  let modelId: string | null = null;
  let stream = false;
  let provider: ProviderRow | null = null;
  let attempts = 0;
  let guard: RequestGuard | null = null;
  let usage = emptyUsage();
  let ttfbMs: number | null = null;
  let logStatus = 200;
  let logOk = false;
  let logErrorCode: string | null = null;
  let logErrorMessage: string | null = null;

  try {
    const body = readBody(request);
    const requestedModel = body.model;
    if (typeof requestedModel !== 'string' || requestedModel.trim().length === 0) {
      throw new ApiError('invalid_request_error', 'Missing required field "model".', {
        code: 'model_required',
        param: 'model',
      });
    }
    modelId = requestedModel.trim();
    stream = route.countTokens === true ? false : body.stream === true;

    const allowUnknown = ctx.repo.getBool('model_allow_unknown');
    const providers = ctx.repo.listProviders().filter((candidate) => candidate.enabled);
    if (providers.length === 0) {
      throw new ApiError(
        'api_error',
        'No provider is configured or enabled. Add a provider in the dashboard (Providers tab).',
        { code: 'no_provider_configured', status: 503 },
      );
    }
    if (!ctx.repo.hasEnabledModel() && !allowUnknown) {
      throw new ApiError(
        'api_error',
        'No models are enabled. Sync or enable models in the dashboard (Models tab).',
        { code: 'no_models_configured', status: 503 },
      );
    }
    const modelRow = ctx.repo.getModel(modelId);
    const model = modelRow && modelRow.enabled ? modelRow : null;
    if (!model && !allowUnknown) {
      throw new ApiError(
        'not_found_error',
        `Model "${modelId}" is not available. Add or enable it in the dashboard (Models tab), or set model_allow_unknown=true.`,
        { code: 'model_not_found', param: 'model' },
      );
    }

    const normalized = normalizeBody(surface, body, model, { countTokens: route.countTokens === true });
    const normalizedBody = normalized.body;
    const rawBody = state.rawBody;
    // Forward the client bytes verbatim whenever normalization changed nothing.
    const upstreamBody = rawBody !== null && !hasLogicalChange(body, normalizedBody) ? null : normalizedBody;

    const cooldownMs = Math.max(0, ctx.repo.getInt('provider_cooldown_ms', 60_000));
    const maxRetries = Math.max(1, ctx.repo.getInt('max_retries', 3));
    const timeoutMs = Math.max(1_000, ctx.repo.getInt('request_timeout_ms', 600_000));
    // GW-05: the stream idle gap is its own setting (min 1s); `timeoutMs` stays the
    // total deadline enforced by upstreamFetch.
    const streamIdleMs = Math.max(
      MIN_STREAM_IDLE_MS,
      ctx.repo.getInt('stream_idle_timeout_ms', DEFAULT_STREAM_IDLE_MS),
    );
    const upstreamUserAgent = ctx.repo.getSetting('upstream_user_agent') ?? 'opencode-router/1.0';
    const strategy = parseRotationStrategy(ctx.repo.getSetting('rotation_strategy'));
    const requestHeaders = forwardHeaders(request.headers, { acceptJson: !stream || route.countTokens === true });

    guard = createRequestGuard(request, reply);
    const rotation = orderProviders(providers, Date.now(), strategy);
    const ordered = rotation.candidates;
    let lastStatus: number | null = null;
    let lastError: ApiError | null = null;
    let fatalError: ApiError | null = null;
    let lastAttemptProvider: ProviderRow | null = null;
    let everyFailureRateLimited = true;
    let everyFailureTimeout = true;
    let attemptNo = 0;
    let aborted = false;

    for (const candidate of ordered) {
      if (attempts >= maxRetries) break;
      if (guard.aborted) {
        aborted = true;
        break;
      }
      const fresh = ctx.repo.getProvider(candidate.id);
      if (!fresh || !fresh.enabled) continue;
      // Cooldown-skipped providers are not upstream calls: no attempt row, and no
      // increment of the attempts counter (FIX-17 keeps the header/timeline honest).
      if (!rotation.cooldownFallback && fresh.cooldownUntil !== null && fresh.cooldownUntil > Date.now()) {
        continue;
      }

      attempts += 1;
      attemptNo += 1;
      lastAttemptProvider = fresh;
      const attempt = await runAttempt(ctx, fresh, route, {
        requestId,
        attempt: attemptNo,
        timeoutMs,
        cooldownMs,
        userAgent: upstreamUserAgent,
        signal: guard.signal,
        headers: requestHeaders,
        rawBody: upstreamBody === null ? rawBody : null,
        body: normalizedBody,
        stream,
      });

      if (attempt.kind === 'abort') {
        if (attempt.timedOut) {
          // GW-01: a timed-out attempt is already logged and cooled down by
          // `runAttempt`; fail over to the next candidate and answer the aggregated
          // 504 only after every candidate is exhausted.
          lastStatus = null;
          lastError = attempt.error;
          everyFailureRateLimited = false;
          continue;
        }
        aborted = true;
        break;
      }

      if (attempt.kind === 'ok') {
        provider = fresh;
        const outcome = stream
          ? await streamSurface({
              reply,
              requestId,
              provider: fresh,
              upstream: attempt.response,
              attempts,
              requestStartedAt: startedAt,
              guard,
              idleMs: streamIdleMs,
            })
          : await jsonSurface(reply, surface, requestId, fresh, attempt.response, attempts, attempt.latencyMs);
        usage = outcome.usage;
        ttfbMs = outcome.ttfbMs;
        logStatus = outcome.status;
        logOk = outcome.ok;
        logErrorCode = outcome.errorCode;
        logErrorMessage = outcome.errorMessage;
        if (outcome.aborted) aborted = true;
        if (!outcome.ok && !outcome.aborted && !reply.raw.headersSent && !reply.raw.writableEnded) {
          // A failure detected before any bytes were written still owes the client
          // a surface-shaped error (a response body that timed out mid-read).
          throw new ApiError(
            outcome.timedOut ? 'timeout_error' : 'api_error',
            outcome.errorMessage ?? 'The upstream response could not be forwarded.',
            { status: outcome.status, code: outcome.errorCode ?? undefined },
          );
        }
        break;
      }

      lastStatus = attempt.status;
      lastError = attempt.error;
      if (attempt.status !== 429) everyFailureRateLimited = false;
      // Only a real deadline abort makes the whole request a timeout: a refused
      // connection (or any other network error) is still `all_providers_failed`.
      if (attempt.status !== null || !isTimeoutFailure(attempt.error)) everyFailureTimeout = false;
      if (attempt.kind === 'fatal') {
        fatalError = attempt.error;
        // Attribute the log row and `x-opencode-router-provider` to the provider
        // that actually answered, even though the error is re-thrown (FIX-18).
        provider = fresh;
        break;
      }
    }

    if (provider === null) {
      if (aborted) {
        logStatus = 499;
        logOk = false;
        logErrorCode = 'client_aborted';
        logErrorMessage = 'Client aborted the request.';
      } else if (fatalError) {
        // Client error: surface the upstream error untouched, no failover.
        throw fatalError;
      } else if (attempts > 0 && everyFailureRateLimited && lastStatus === 429) {
        // FEAT-06: hand SDK clients a concrete backoff instead of a hot retry loop.
        const cooldownUntil = smallestCooldownUntil(ctx.repo.listProviders());
        const retryAfter = retryAfterSeconds(cooldownUntil);
        reply.header('retry-after', String(retryAfter));
        reply.header('x-opencode-router-cooldown-until', String(cooldownUntil ?? Date.now() + retryAfter * 1000));
        throw new ApiError('rate_limit_error', 'All providers are rate limited (HTTP 429). Try again shortly.', {
          code: 'all_providers_rate_limited',
          status: 429,
        });
      } else if (attempts > 0 && everyFailureTimeout) {
        // Every provider failed on a network/timeout path: the deadline, not the
        // provider, is what the client hit (FIX-04). GW-02: attribute the log row to
        // the provider that actually timed out.
        provider = lastAttemptProvider;
        throw new ApiError('timeout_error', lastError?.message ?? 'Every provider timed out.', {
          status: 504,
          code: 'upstream_timeout',
        });
      } else {
        // A 3xx from upstream is never replayed to the client as a redirect
        // (FIX-08), so only real error statuses are forwarded.
        const status = lastStatus !== null && lastStatus >= 400 ? lastStatus : (lastError?.status ?? 502);
        throw new ApiError(
          lastError?.type ?? 'api_error',
          lastError?.message ?? 'No provider could serve the request; every provider is cooling down.',
          { status, code: 'all_providers_failed' },
        );
      }
    }
    if (fatalError) {
      // The provider is already attributed (FIX-18) but the client error must
      // still be re-thrown instead of leaving the reply empty.
      throw fatalError;
    }
  } catch (error) {
    if (guard?.aborted) {
      logStatus = 499;
      logOk = false;
      logErrorCode = 'client_aborted';
      logErrorMessage = 'Client aborted the request.';
    } else {
      const apiError =
        error instanceof ApiError
          ? error
          : new ApiError('api_error', error instanceof Error ? error.message : String(error), { status: 500 });
      logStatus = apiError.status;
      logOk = false;
      logErrorCode = apiError.code ?? apiError.type;
      logErrorMessage = apiError.message;
      // A fatal upstream error still answered by a provider: keep the router
      // attribution headers truthful (FIX-18) alongside the error body.
      if (provider !== null && !reply.raw.headersSent && !reply.raw.writableEnded) {
        for (const [name, value] of Object.entries(routerHeaders(provider, requestId, attempts))) {
          reply.header(name, value);
        }
      }
      sendApiError(reply, surface, apiError, requestId);
    }
  } finally {
    guard?.dispose();
    decActiveRequests();
    state.logged = true;
    recordRequestLog(ctx, {
      requestId,
      startedAt,
      key,
      provider,
      model: modelId,
      surface,
      stream,
      status: logStatus,
      ok: logOk,
      errorCode: logErrorCode,
      errorMessage: logErrorMessage,
      ttfbMs,
      usage,
      attempts,
      clientIp,
      userAgent: clientUserAgent,
    });
  }
}

export function registerProxyRoutes(app: FastifyInstance, ctx: AppContext): void {
  for (const route of PROXY_ROUTES) {
    app.post(route.url, async (request: FastifyRequest, reply: FastifyReply) => {
      await handleProxyRequest(ctx, request, reply, route);
    });
  }
}
