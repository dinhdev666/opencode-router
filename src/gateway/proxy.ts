import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ApiKeyRow, Json, ProviderRow, Surface, Usage } from '../types.js';
import { ApiError, isRetryableStatus, scrubSecrets, upstreamErrorFrom } from '../util/errors.js';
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

/** A-01: ceiling for an upstream `Retry-After`; a broken provider cannot pin a year-long cooldown. */
export const MAX_RETRY_AFTER_MS = 3_600_000;

export interface ParsedRetryAfter {
  /** Clamped millisecond value used for the cooldown. */
  ms: number;
  /** True when the raw upstream value exceeded `MAX_RETRY_AFTER_MS` and was clamped. */
  capped: boolean;
  /** Raw header value, for a single debug log at the call site. */
  raw: string;
}

/**
 * A-01: decodes `retry-after` (delta seconds or HTTP-date) and clamps it to
 * `MAX_RETRY_AFTER_MS` on both branches.
 */
export function parseRetryAfter(value: string | null, now = Date.now()): ParsedRetryAfter | null {
  if (value === null) return null;
  const raw = value.trim();
  if (raw.length === 0) return null;
  let ms: number | null = null;
  if (/^\d+$/.test(raw)) {
    ms = Number.parseInt(raw, 10) * 1000;
  } else {
    const date = Date.parse(raw);
    if (Number.isFinite(date)) ms = Math.max(0, date - now);
  }
  if (ms === null || Number.isNaN(ms)) return null;
  if (ms > MAX_RETRY_AFTER_MS) return { ms: MAX_RETRY_AFTER_MS, capped: true, raw };
  return { ms, capped: false, raw };
}

/** Decodes `retry-after` into (clamped) milliseconds. */
export function retryAfterMs(value: string | null, now = Date.now()): number | null {
  const parsed = parseRetryAfter(value, now);
  return parsed === null ? null : parsed.ms;
}

/** `upstream_response_max_bytes` maximum (1 GiB); `0` disables the cap. */
export const MAX_UPSTREAM_RESPONSE_BYTES = 1_073_741_824;
/** Smallest meaningful non-zero cap (1 KiB); smaller values are ignored. */
export const MIN_UPSTREAM_RESPONSE_BYTES = 1_024;

/**
 * A-06: parses the `upstream_response_max_bytes` setting. `0` (the default) means
 * unlimited; a non-zero cap must be within 1 KiB..1 GiB. Anything else falls back to
 * the documented default (`0`) instead of failing every request on a bad setting.
 */
export function parseUpstreamResponseMaxBytes(value: string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return 0;
  if (parsed === 0) return 0;
  if (parsed < MIN_UPSTREAM_RESPONSE_BYTES || parsed > MAX_UPSTREAM_RESPONSE_BYTES) return 0;
  return parsed;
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
  /** Upstream path, including the client's raw query string (A-08). */
  path: string;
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
      path: options.path,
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
      // Minimal logging (default): a first-attempt success is fully described by the
      // single request-log row (provider, status, latency, attempts=1), so only a
      // failover attempt keeps its own timeline row. `/admin/api/logs/:id` reconstructs
      // the one-entry timeline for those requests on read.
      if (options.attempt > 1) {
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
      }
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
        : upstreamErrorFrom(upstream.status, text, provider.name, [provider.apiKey]);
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
      // FEAT-01/A-01: an upstream Retry-After is authoritative when longer than the
      // configured cooldown, but it is clamped so a hostile value cannot pin the
      // provider in cooldown forever.
      const parsedRetryAfter = parseRetryAfter(upstream.headers.get('retry-after'));
      if (parsedRetryAfter?.capped === true) {
        ctx.logger.debug(
          { providerId: provider.id, retryAfter: parsedRetryAfter.raw, cappedMs: parsedRetryAfter.ms },
          'upstream Retry-After clamped',
        );
      }
      const cooldownMs =
        parsedRetryAfter === null ? options.cooldownMs : Math.max(options.cooldownMs, parsedRetryAfter.ms);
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
        : new ApiError(
            'connection_error',
            // Defence in depth (A-05/A-10): a runtime message must never carry the key.
            scrubSecrets(error instanceof Error ? error.message : String(error), [provider.apiKey]),
          );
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

/**
 * A-06: string form of `stripTopLevelXOpencode`. The caller decodes the body once and
 * reuses the returned text for the usage parse instead of decoding it twice.
 */
export function stripXOpencodeText(text: string): { text: string; changed: boolean } {
  if (!text.includes('x_opencode')) return { text, changed: false };
  try {
    const parsed = JSON.parse(text) as unknown;
    const stripped = stripXOpencode(parsed);
    if (stripped !== parsed) return { text: JSON.stringify(stripped), changed: true };
  } catch {
    /* not JSON, forward untouched */
  }
  return { text, changed: false };
}

/** Removes provider-internal `x_opencode` keys, keeping all other bytes when possible. */
export function stripTopLevelXOpencode(buffer: Buffer): Buffer {
  const result = stripXOpencodeText(buffer.toString('utf8'));
  return result.changed ? Buffer.from(result.text, 'utf8') : buffer;
}

/**
 * A-07: rewrites a single SSE frame only when it carries a provider `x_opencode` key.
 * Every `data:` line of the frame is joined (SSE semantics) before parsing, and a
 * change is re-emitted as one canonical `data:` line; an untouched frame is returned
 * byte-identical so invalid UTF-8 / BOMs are never re-encoded.
 */
export function rewriteSseFrame(frame: string): string {
  if (!frame.includes('x_opencode')) return frame;
  // SSE allows LF, CRLF and bare CR line endings; `nextBoundary` accepts all of them
  // as terminators, so detection must split on all of them too (G2). Splitting keeps
  // the line count, so the untouched-frame path still returns the original bytes.
  const lines = frame.split(/\r\n|\r|\n/);
  const dataIndexes: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.startsWith('data:')) dataIndexes.push(index);
  }
  if (dataIndexes.length === 0) return frame;
  const payload = dataIndexes.map((index) => lines[index]!.slice(5).replace(/^ /, '')).join('\n');
  if (!payload.startsWith('{')) return frame;
  try {
    const parsed = JSON.parse(payload) as unknown;
    const stripped = stripXOpencode(parsed);
    if (stripped === parsed) return frame;
    lines[dataIndexes[0]!] = `data: ${JSON.stringify(stripped)}`;
    // Drop the remaining data lines; a single canonical line stands for the frame.
    for (let index = dataIndexes.length - 1; index >= 1; index -= 1) lines.splice(dataIndexes[index]!, 1);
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

/**
 * A-07: returns the byte range of the earliest SSE frame terminator. All separators
 * Node streams may emit are recognized (`\r\n\r\n`, `\n\n`, `\r\n\n`, `\n\r\n`, `\r\r`),
 * so a provider using a mixed line ending no longer stalls until the idle timeout.
 */
export function nextBoundary(buffer: Buffer): { index: number; length: number } | null {
  let index = 0;
  while (index < buffer.length) {
    // Jump between candidate line-ending bytes so large frames are not scanned byte
    // by byte in JS (the buffers can be up to the SSE frame cap).
    const lf = buffer.indexOf(0x0a, index);
    const cr = buffer.indexOf(0x0d, index);
    if (lf === -1 && cr === -1) return null;
    index = cr === -1 ? lf : lf === -1 ? cr : Math.min(lf, cr);
    const byte = buffer[index]!;
    const second = buffer[index + 1];
    if (byte === 0x0a) {
      // \n\n / \n\r\n
      if (second === 0x0a) return { index, length: 2 };
      if (second === 0x0d && buffer[index + 2] === 0x0a) return { index, length: 3 };
    } else {
      // \r\r / \r\n\r\n / \r\n\n
      if (second === 0x0d) return { index, length: 2 };
      if (second === 0x0a) {
        if (buffer[index + 2] === 0x0d && buffer[index + 3] === 0x0a) return { index, length: 4 };
        if (buffer[index + 2] === 0x0a) return { index, length: 3 };
      }
    }
    index += 1;
  }
  return null;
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
  // `stalled` is distinct from `aborted`: the client did not hang up, it stopped
  // reading (G1), so the log row must not claim a client abort or an upstream timeout.
  let stalled = false;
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
        // The idle budget measures upstream silence, not how long the client takes to
        // drain its socket: a slow-but-connected consumer must never abort a healthy
        // upstream and be reported as `upstream_timeout` (G1). Suspend the idle timer
        // for the duration of the drain wait and re-arm it once the client caught up.
        clearIdle();
        const result = await waitForDrain(reply, guard, input.idleMs);
        if (result === 'abort') {
          aborted = true;
          break;
        }
        if (result === 'timeout') {
          stalled = true;
          upstream.abort('client stalled');
          break;
        }
        armIdle();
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
    if (aborted || stalled || frameTooLarge) {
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

  if (aborted || stalled) {
    ok = false;
    errorCode = stalled ? 'client_stalled' : 'client_aborted';
    errorMessage = stalled ? 'Client stopped reading the response stream.' : 'Client aborted the request.';
  }

  return {
    status: aborted || stalled ? 499 : timedOut ? 504 : frameTooLarge ? 502 : upstream.status,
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
  maxBytes: number,
): Promise<SurfaceOutcome> {
  let buffer: Buffer;
  try {
    // A-06: refuse an upstream that already declares an oversized body before it is
    // buffered at all; the cap is opt-in (`0` = unlimited).
    const declared = Number(upstream.headers.get('content-length'));
    if (maxBytes > 0 && Number.isFinite(declared) && declared > maxBytes) {
      try {
        await upstream.response.body?.cancel();
      } catch {
        /* body already gone */
      }
      return tooLargeOutcome(ttfbMs, maxBytes);
    }
    buffer = Buffer.from(await upstream.response.arrayBuffer());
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
  // Decode the buffered body exactly once and reuse the text for the x_opencode strip
  // and the usage parse (A-06); the original bytes are kept for byte-faithful output.
  const decoded = buffer.toString('utf8');
  const stripped = stripXOpencodeText(decoded);
  const bodyText = stripped.text;
  const body = stripped.changed ? Buffer.from(bodyText, 'utf8') : buffer;
  if (maxBytes > 0 && body.byteLength > maxBytes) return tooLargeOutcome(ttfbMs, maxBytes);
  const usage = mergeUsage(emptyUsage(), extractUsageFromJson(parseJson(bodyText)));
  // GW-09: forward the upstream retry/rate-limit/request-id headers; the router and
  // the rewritten body (content-type/length) always win.
  const headers = forwardedResponseHeaders(upstream.headers, {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
    'content-length': String(body.byteLength),
    ...routerHeaders(provider, requestId, attempts),
  });
  try {
    reply.hijack();
    reply.raw.writeHead(upstream.status, headers);
    reply.raw.end(body);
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

/** A-06: failure outcome for an upstream body that exceeds the configured cap. */
function tooLargeOutcome(ttfbMs: number | null, maxBytes: number): SurfaceOutcome {
  return {
    status: 502,
    ok: false,
    aborted: false,
    timedOut: false,
    ttfbMs,
    usage: emptyUsage(),
    errorCode: 'upstream_response_too_large',
    errorMessage: `Upstream response exceeds the configured upstream_response_max_bytes limit (${maxBytes} bytes).`,
  };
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
    // G3: the body is forwarded byte-for-byte, so a truthy non-boolean `stream`
    // (e.g. "true", 1) would reach the provider as a streaming request that the
    // gateway then buffers as JSON (usage 0, ttfb = completion). Reject it instead.
    if (body.stream !== undefined && typeof body.stream !== 'boolean') {
      throw new ApiError('invalid_request_error', 'Field "stream" must be a boolean when present.', {
        code: 'invalid_stream',
        param: 'stream',
      });
    }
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
    // Forward the client bytes verbatim when normalization changed nothing; the
    // explicit flag replaces the old double JSON.stringify comparison (A-04).
    const upstreamBody = rawBody !== null && !normalized.changed ? null : normalizedBody;
    // A-08: provider-specific query flags (`?beta=true`, `?version=…`) must survive.
    const queryIndex = request.url.indexOf('?');
    const upstreamPath = `${route.upstreamPath}${queryIndex === -1 ? '' : request.url.slice(queryIndex)}`;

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
    // A-06: opt-in ceiling for buffered (non-streaming) upstream response bodies.
    const upstreamResponseMaxBytes = parseUpstreamResponseMaxBytes(
      ctx.repo.getSetting('upstream_response_max_bytes'),
    );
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
        path: upstreamPath,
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
          : await jsonSurface(
              reply,
              surface,
              requestId,
              fresh,
              attempt.response,
              attempts,
              attempt.latencyMs,
              upstreamResponseMaxBytes,
            );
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
        // A-02: real attempts happened, so the log row and router headers are
        // attributed to the last provider that answered.
        provider = lastAttemptProvider;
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
        // A-02: attribute the aggregated failure to the last attempted provider
        // (null when nothing was attempted, e.g. every candidate cooling down).
        provider = lastAttemptProvider;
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
