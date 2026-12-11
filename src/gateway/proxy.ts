import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { ProviderEvent } from '../core/events.js';
import type { ApiKeyRow, Json, ProviderRow, Surface, Usage } from '../types.js';
import { ApiError, isRetryableStatus, scrubSecrets, upstreamErrorFrom } from '../util/errors.js';
import { MAX_MODEL_ID_CHARS } from '../util/models.js';
import { SseParser } from '../util/sse.js';
import {
  upstreamFetch,
  ERROR_BODY_MAX_BYTES,
  readCappedBody,
  readTruncatedText,
  type UpstreamResponse,
} from '../util/upstream.js';
import { corsResponseHeaders } from './cors.js';
import { forwardHeaders } from './forward-headers.js';
import { sendApiError } from './errors.js';
import { emitProvider, newAttempt, recordRequestLog } from './logging.js';
import { normalizeBody } from './normalize.js';
import { gatewayState } from './preauth.js';
import { orderProviders, parseRotationStrategy } from './rotation.js';
import { securityHeaders } from './security-headers.js';
import { emptyUsage, extractUsageFromFrame, extractUsageFromJson, mergeUsage } from './usage.js';

export interface ProxyRoute {
  url: string;
  surface: Surface;
  upstreamPath: string;
  countTokens?: boolean;
  /**
   * C2: a surface with no streaming mode at all (`/v1/embeddings`). The request is always
   * handled by the buffered path, so an upstream `text/event-stream` answer is the
   * documented retryable `502 upstream_unexpected_stream` instead of being forwarded to a
   * client that never asked for SSE. The client body is still forwarded unchanged (a
   * stray `stream` field is the client's own input, not the gateway's to rewrite).
   */
  buffered?: boolean;
}

/** Hard cap on one unterminated SSE frame (GW-05); prevents unbounded buffering. */
export const SSE_MAX_FRAME_BYTES = 1024 * 1024;
/**
 * G20: the longest frame terminator is `\r\n\r\n` (4 bytes), so keeping the last 3
 * bytes of the pending window contiguous is enough to detect a terminator that
 * straddles two upstream chunks without concatenating the whole window.
 */
const FRAME_BOUNDARY_CARRY_BYTES = 3;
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
  // OpenAI Responses clients count input tokens here; it is a pass-through token
  // counter like `/messages/count_tokens`, so it must not log generation usage.
  {
    url: '/v1/responses/input_tokens',
    surface: 'responses',
    upstreamPath: '/responses/input_tokens',
    countTokens: true,
  },
  { url: '/v1/messages', surface: 'messages', upstreamPath: '/messages' },
  // C2: OpenAI Embeddings. Buffered-only (see `ProxyRoute.buffered`); usage is read from
  // `prompt_tokens`/`total_tokens`, so the row's `output_tokens` stays 0.
  { url: '/v1/embeddings', surface: 'embeddings', upstreamPath: '/embeddings', buffered: true },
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
  /**
   * G2: true when the failure was detected before any byte reached the client, so the
   * request can still fail over to the next provider. Only a failure that was never
   * written is retryable; a mid-stream failure is already committed to the client.
   */
  retryable: boolean;
  /** True when the failure is the provider's fault (attempt row, cooldown, event). */
  providerFailure: boolean;
  ttfbMs: number | null;
  usage: Usage;
  errorCode: string | null;
  errorMessage: string | null;
}

/** Builds a failed surface outcome with the retry/provider-fault flags made explicit. */
function surfaceFailure(input: {
  status: number;
  retryable: boolean;
  providerFailure: boolean;
  errorCode: string;
  errorMessage: string;
  timedOut?: boolean;
  ttfbMs?: number | null;
  usage?: Usage;
}): SurfaceOutcome {
  return {
    status: input.status,
    ok: false,
    aborted: false,
    timedOut: input.timedOut ?? false,
    retryable: input.retryable,
    providerFailure: input.providerFailure,
    ttfbMs: input.ttfbMs ?? null,
    usage: input.usage ?? emptyUsage(),
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
  };
}

/** Builds the successful surface outcome (the client received the upstream response). */
function surfaceSuccess(status: number, ttfbMs: number | null, usage: Usage): SurfaceOutcome {
  return {
    status,
    ok: true,
    aborted: false,
    timedOut: false,
    retryable: false,
    providerFailure: false,
    ttfbMs,
    usage,
    errorCode: null,
    errorMessage: null,
  };
}

/**
 * A1: a client that aborted or stopped reading is not a provider fault, so the request is
 * answered as 499 with no retry and no cooldown.
 */
function surfaceAborted(input: {
  aborted: boolean;
  stalled?: boolean;
  ttfbMs: number | null;
  usage: Usage;
}): SurfaceOutcome {
  return {
    status: 499,
    ok: false,
    aborted: input.aborted,
    timedOut: false,
    retryable: false,
    providerFailure: false,
    ttfbMs: input.ttfbMs,
    usage: input.usage,
    errorCode: input.stalled === true ? 'client_stalled' : 'client_aborted',
    errorMessage:
      input.stalled === true ? 'Client stopped reading the response stream.' : 'Client aborted the request.',
  };
}

/**
 * G17: a failure that happens before any body byte is written is a gateway-side
 * failure; a `2xx` upstream status must never answer an error envelope (the SDK would
 * parse it as a completion). Mirrors `bodyReadFailureStatus`.
 */
export function preBodyWriteFailureStatus(upstreamStatus: number): number {
  return upstreamStatus >= 400 ? upstreamStatus : 502;
}

/** The provider state `recordProviderFailure` will store for a given status. */
function providerFailureState(status: number | null): ProviderEvent['state'] {
  if (status === 429 || status === 503 || status === 529 || (status !== null && status >= 500)) {
    return 'cooldown';
  }
  return 'error';
}

/**
 * G9: `provider:update` fans out synchronously to every dashboard SSE client, so only
 * a real state transition (status changed, or a lapsed cooldown) is broadcast. A
 * repeated identical failure on an already-cooling provider stays silent.
 */
function emitProviderTransition(
  ctx: AppContext,
  previous: ProviderRow,
  event: { state: ProviderEvent['state']; status: number | null; message: string | null },
): void {
  const now = Date.now();
  const lapsedCooldown = previous.cooldownUntil !== null && previous.cooldownUntil <= now;
  if (previous.status === event.state && !lapsedCooldown) return;
  emitProvider(ctx, { providerId: previous.id, ...event, ts: now });
}

/** G2: a surface success is recorded only after its body/first frame was delivered. */
function recordSurfaceSuccess(
  ctx: AppContext,
  provider: ProviderRow,
  latencyMs: number,
  status: number,
): void {
  ctx.repo.recordProviderSuccess(provider.id, latencyMs);
  emitProviderTransition(ctx, provider, { state: 'ok', status, message: null });
}

/** G2: a pre-write or mid-stream failure is a real provider failure (cooldown + event). */
function recordSurfaceFailure(
  ctx: AppContext,
  provider: ProviderRow,
  outcome: SurfaceOutcome,
  cooldownMs: number,
): void {
  // A timed-out read is a network failure, so the status column stays `error`
  // (SPEC §2.2); a truncated/stream-protocol failure keeps its gateway-visible status.
  const status = outcome.timedOut ? null : outcome.status;
  const message = outcome.errorMessage ?? 'The upstream response could not be forwarded.';
  ctx.repo.recordProviderFailure(provider.id, status, message, cooldownMs);
  emitProviderTransition(ctx, provider, { state: providerFailureState(status), status, message });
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

/**
 * A2/G1/A6: cancels a body nobody is going to read (best effort) before releasing the
 * upstream socket, so an abandoned response cannot keep the provider connection open.
 */
async function discardUpstream(upstream: UpstreamResponse): Promise<void> {
  try {
    await upstream.response.body?.cancel();
  } catch {
    /* body already gone */
  }
  disposeUpstream(upstream);
}

/* ------------------------------------------------------------------ upstream */

type AttemptResult =
  | { kind: 'ok'; response: UpstreamResponse; latencyMs: number }
  | { kind: 'retry'; status: number | null; error: ApiError; latencyMs: number }
  | {
      kind: 'fatal';
      status: number | null;
      error: ApiError;
      latencyMs: number;
      /**
       * Set when the upstream rejected a request parameter it does not implement
       * (`400 unsupported_parameter`); the value is the parameter name the gateway knows
       * how to drop for a single compatibility retry (see `unsupportedParameterName`).
       */
      unsupportedParam?: string | null;
    }
  | { kind: 'abort'; latencyMs: number; timedOut: boolean; error: ApiError | null };

/**
 * Parameters the gateway may drop for one compatibility retry when a provider answers
 * `400 unsupported_parameter`. Only hints that cannot change the model output qualify:
 * `prompt_cache_key` is a cache-routing hint, so a provider without prompt caching can
 * still serve the exact same completion. Correctness-affecting fields are never dropped.
 */
const COMPAT_STRIP_PARAMS: readonly string[] = ['prompt_cache_key'];

/**
 * Detects an upstream `400 unsupported_parameter` that names a droppable hint. Both the
 * OpenAI envelope (`{error:{code,param,message}}`) and the flat variant some gateways
 * return (`{code,message}`) are recognized, because providers that reject the parameter
 * are exactly the ones likely to deviate from the envelope.
 */
export function unsupportedParameterName(status: number, body: string): string | null {
  if (status !== 400 || body.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const nested =
    record.error !== null && typeof record.error === 'object' && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : record;
  const code = typeof nested.code === 'string' ? nested.code : null;
  if (code !== 'unsupported_parameter') return null;
  const haystack = [nested.param, nested.message, record.param, record.message]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
  return COMPAT_STRIP_PARAMS.find((param) => haystack.includes(param)) ?? null;
}

/**
 * A3: reads an upstream error body through a byte cap. Only ~500 characters are ever
 * surfaced, so a broken/hostile provider cannot make the router buffer megabytes per
 * failed attempt; the prefix is enough for `upstreamErrorFrom` to map the envelope.
 * P02: the read deliberately propagates its error so a client abort or the request
 * deadline stays visible to `runAttempt`; the caller falls back to an empty prefix for
 * a body that merely broke.
 */
async function readResponseText(response: Response, maxBytes: number): Promise<string> {
  return readTruncatedText(response, maxBytes);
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
  /** A3: byte ceiling for reading an upstream error body (min of setting / built-in cap). */
  errorBodyMaxBytes: number;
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
      // G2: a `2xx` only means the headers arrived. Success (and its provider counter /
      // event) is recorded by the caller once the body was read or the first frame was
      // forwarded, so a truncated body cannot mark a broken provider healthy.
      return { kind: 'ok', response: upstream, latencyMs };
    }

    // The error body is fully read here, so the upstream timeout/abort wiring is
    // released before the failover decision (FIX-04 keeps no stray timers). A3: the
    // read is byte-capped because only the leading characters are ever surfaced.
    let text: string;
    try {
      text = await readResponseText(upstream.response, options.errorBodyMaxBytes);
    } catch (error) {
      // P02: a client abort or the request deadline that fires while the error body is
      // being read must keep its documented classification (499 `client_aborted` /
      // 504 `upstream_timeout`) instead of cooling a healthy provider down as if the
      // upstream had answered normally. Any other read failure keeps the historical
      // empty prefix so `upstreamErrorFrom` still maps the upstream status.
      if (options.signal.aborted || isTimeoutReason(upstream.abortReason)) {
        disposeUpstream(upstream);
        throw error;
      }
      text = '';
    }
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
      emitProviderTransition(ctx, provider, {
        state: 'error',
        status: upstream.status,
        message: mapped.message,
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
      emitProviderTransition(ctx, provider, {
        state: 'cooldown',
        status: upstream.status,
        message: mapped.message,
      });
      return { kind: 'retry', status: upstream.status, error: mapped, latencyMs };
    }

    // 400/401/403/404/422 & friends: the client request is at fault, do not burn other providers.
    // For a droppable cache hint (`prompt_cache_key`) the answer is a 400
    // `unsupported_parameter`: the request itself is fine, the provider simply lacks the
    // feature, so the caller (attempt loop) may retry once without that hint.
    return {
      kind: 'fatal',
      status: upstream.status,
      error: mapped,
      latencyMs,
      unsupportedParam: unsupportedParameterName(upstream.status, text),
    };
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
      emitProviderTransition(ctx, provider, {
        state: 'error',
        status: null,
        message: timeoutError.message,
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
    emitProviderTransition(ctx, provider, {
      state: 'error',
      status: null,
      message: apiError.message,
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
  /**
   * C1: the CORS response headers for this request (empty unless the caller sent an
   * allowlisted `Origin`). A hijacked head bypasses the `onSend` hook, so it must carry
   * them itself.
   */
  cors: Record<string, string>;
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
  let writeFailure: Error | null = null;
  let headersWritten = false;
  // P01: set when the upstream stream drained without forwarding a single frame; the
  // request must fail over instead of writing an empty `2xx` head.
  let emptyStream = false;

  // G1: a provider that ignores `stream:true` and answers with a JSON body must not be
  // relayed as `text/event-stream` (the SDK's SSE reader would yield nothing and report
  // an empty success). Nothing has been written yet, so the request may fail over.
  const rawContentType = upstream.headers.get('content-type');
  if (!(rawContentType ?? '').toLowerCase().includes('text/event-stream')) {
    await discardUpstream(upstream);
    return surfaceFailure({
      status: 502,
      retryable: true,
      providerFailure: true,
      errorCode: 'upstream_not_streaming',
      errorMessage: `Upstream provider "${provider.name}" answered HTTP ${upstream.status} with "${rawContentType ?? 'no content-type'}" instead of an SSE stream.`,
    });
  }

  // G2: the response head is written only once the stream proved healthy (first frame).
  // Writing it before the first read turned a pre-body failure into a successful empty
  // 200 and made failover impossible.
  const writeHead = (): void => {
    // GW-09: forward the upstream retry/rate-limit/request-id headers alongside the SSE
    // framing; content-length is intentionally absent (chunked stream).
    reply.raw.writeHead(
      upstream.status,
      forwardedResponseHeaders(upstream.headers, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        // A7: a hijacked reply bypasses the global `onSend` hook, so the router-owned
        // head must carry the same static security headers as every other response.
        ...securityHeaders(),
        ...routerHeaders(provider, requestId, attempts),
        ...input.cors,
      }),
    );
    // Hijack only after `writeHead` accepted every header value, so a throwing write can
    // still be answered by the normal error handler with a 502 (G17) instead of leaving
    // a hijacked, never-sent reply behind.
    reply.hijack();
    reply.raw.flushHeaders();
    headersWritten = true;
  };

  const body = upstream.response.body;
  if (!body || upstream.status === 204) {
    // A6: a bodyless status (204) can never produce a frame, so it must not be booked
    // as a provider success (SPEC §2.1 step 9 requires the first frame to be forwarded).
    // Nothing was written yet, so the documented retryable `upstream_not_streaming`
    // failure can still fail over to the next provider.
    await discardUpstream(upstream);
    return surfaceFailure({
      status: 502,
      retryable: true,
      providerFailure: true,
      errorCode: 'upstream_not_streaming',
      errorMessage: `Upstream provider "${provider.name}" answered HTTP ${upstream.status} without a streaming body.`,
    });
  }

  const reader = body.getReader();
  const sse = new SseParser();
  // G20: only the last `FRAME_BOUNDARY_CARRY_BYTES` bytes of the pending window stay
  // contiguous — exactly enough to detect a terminator that straddles two chunks. The
  // rest lives in a chunk list, so an unterminated 1 MiB frame no longer triggers a
  // `Buffer.concat` per chunk (quadratic copying up to the cap).
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;
  let carry = Buffer.alloc(0);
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
  const resetPending = (): void => {
    pendingChunks = [];
    pendingBytes = 0;
    carry = Buffer.alloc(0);
  };
  const appendPending = (chunk: Buffer): void => {
    pendingChunks.push(chunk);
    pendingBytes += chunk.byteLength;
    carry =
      chunk.byteLength >= FRAME_BOUNDARY_CARRY_BYTES
        ? Buffer.from(chunk.subarray(chunk.byteLength - FRAME_BOUNDARY_CARRY_BYTES))
        : Buffer.from(Buffer.concat([carry, chunk]).subarray(-FRAME_BOUNDARY_CARRY_BYTES));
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
      const incoming = Buffer.from(value);
      // Probe only the carry + the new chunk. The full pending window is materialized
      // once, and only when a frame terminator is actually present in it.
      const probe = carry.byteLength === 0 ? incoming : Buffer.concat([carry, incoming]);
      if (nextBoundary(probe) === null) {
        appendPending(incoming);
        // GW-05: a provider streaming bytes without `\n\n` would otherwise buffer the
        // whole response in memory (the request bodyLimit does not apply here).
        if (pendingBytes > SSE_MAX_FRAME_BYTES) {
          frameTooLarge = true;
          upstream.abort('upstream_frame_too_large');
          break;
        }
        continue;
      }
      const merged = pendingChunks.length === 0 ? incoming : Buffer.concat([...pendingChunks, incoming]);
      resetPending();
      let offset = 0;
      let writeFailed = false;
      let boundary = nextBoundary(merged);
      while (boundary) {
        const end = offset + boundary.index;
        const frame = merged.subarray(offset, end);
        const delimiter = merged.subarray(end, end + boundary.length);
        for (const message of sse.push(`${frame.toString('utf8')}\n\n`)) {
          usage = mergeUsage(usage, extractUsageFromFrame(message.data));
        }
        try {
          if (!headersWritten) writeHead();
        } catch (error) {
          writeFailure = error instanceof Error ? error : new Error(String(error));
          break;
        }
        if (!writeFrame(reply, frame, delimiter)) {
          writeFailed = true;
          break;
        }
        offset = end + boundary.length;
        boundary = nextBoundary(merged.subarray(offset));
      }
      if (writeFailure !== null) break;
      if (writeFailed || guard.aborted || reply.raw.destroyed) {
        aborted = true;
        break;
      }
      if (offset < merged.length) appendPending(merged.subarray(offset));
      if (pendingBytes > SSE_MAX_FRAME_BYTES) {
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
      // Nothing was written when the cap tripped on the very first frame: leave the
      // reply untouched so the caller can answer a real 502.
      if (headersWritten) {
        try {
          reply.raw.end();
        } catch {
          /* already closed */
        }
      }
    } else if (writeFailure === null && !aborted) {
      if (guard.aborted) {
        // The client hung up while the upstream was still silent: the documented outcome
        // is a client abort, never a provider failure or an empty success.
        aborted = true;
      } else if (!headersWritten && pendingBytes === 0) {
        // P01: headers arrived as a `2xx text/event-stream` but the reader drained
        // without a single frame (or trailing pending bytes). Writing the head here used
        // to book a broken provider as a success; SPEC §2.1 steps 6/9 make a bodyless
        // stream a retryable `upstream_not_streaming` failure, so nothing is written and
        // the caller can still fail over. The reader is cancelled in `finally`.
        emptyStream = true;
      } else {
        if (!headersWritten) {
          try {
            writeHead();
          } catch (error) {
            writeFailure = error instanceof Error ? error : new Error(String(error));
          }
        }
        if (writeFailure === null) {
          if (pendingBytes > 0) {
            const pending = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks);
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
      if (headersWritten) {
        try {
          reply.raw.end();
        } catch {
          /* already closed */
        }
      }
    } else {
      ok = false;
      // G2: a read failure before the first frame is the same class as a truncated JSON
      // body (retryable); after the first frame the client already holds a partial stream.
      errorCode = headersWritten ? 'stream_error' : 'upstream_body_failed';
      errorMessage = error instanceof Error ? error.message : String(error);
      if (headersWritten) {
        try {
          reply.raw.end();
        } catch {
          /* already closed */
        }
      }
    }
  } finally {
    clearIdle();
    guard.signal.removeEventListener('abort', onClientAbort);
    if (aborted || stalled || frameTooLarge || writeFailure !== null || emptyStream) {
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

  if (writeFailure !== null) {
    return surfaceFailure({
      status: preBodyWriteFailureStatus(upstream.status),
      retryable: false,
      providerFailure: false,
      ttfbMs,
      usage,
      errorCode: 'response_write_failed',
      errorMessage: writeFailure.message,
    });
  }

  if (frameTooLarge) {
    return surfaceFailure({
      status: 502,
      retryable: false,
      providerFailure: false,
      ttfbMs,
      usage,
      errorCode: 'upstream_frame_too_large',
      errorMessage: `Upstream SSE frame exceeded ${SSE_MAX_FRAME_BYTES} bytes without a frame delimiter.`,
    });
  }

  if (emptyStream) {
    return surfaceFailure({
      status: 502,
      retryable: true,
      providerFailure: true,
      ttfbMs,
      usage,
      errorCode: 'upstream_not_streaming',
      errorMessage: `Upstream provider "${provider.name}" closed the event stream without sending a frame.`,
    });
  }

  if (aborted || stalled) {
    return surfaceAborted({ aborted, stalled, ttfbMs, usage });
  }

  if (timedOut) {
    return surfaceFailure({
      status: 504,
      timedOut: true,
      // A timeout before the first frame wrote nothing, so another provider may still
      // serve the request (G2); a post-first-frame timeout is already committed.
      retryable: !headersWritten,
      providerFailure: true,
      ttfbMs,
      usage,
      errorCode: 'upstream_timeout',
      errorMessage: 'Upstream stream idle timeout.',
    });
  }

  if (!ok) {
    return surfaceFailure({
      status: headersWritten ? upstream.status : 502,
      retryable: !headersWritten,
      providerFailure: true,
      ttfbMs,
      usage,
      errorCode: errorCode ?? 'stream_error',
      errorMessage: errorMessage ?? 'The upstream stream could not be forwarded.',
    });
  }

  return surfaceSuccess(upstream.status, ttfbMs, usage);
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
  requestId: string,
  provider: ProviderRow,
  upstream: UpstreamResponse,
  guard: RequestGuard,
  attempts: number,
  ttfbMs: number,
  maxBytes: number,
  extractUsage: boolean,
  cors: Record<string, string>,
): Promise<SurfaceOutcome> {
  // G1 inverse: a provider that streams when the client asked for JSON would be
  // buffered whole and re-served as one JSON body containing raw SSE text. Nothing was
  // written, so the request may fail over to a provider that honors `stream:false`.
  if ((upstream.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
    await discardUpstream(upstream);
    return surfaceFailure({
      status: 502,
      retryable: true,
      providerFailure: true,
      ttfbMs,
      errorCode: 'upstream_unexpected_stream',
      errorMessage: `Upstream provider "${provider.name}" answered HTTP ${upstream.status} with an event stream but the client requested a JSON response.`,
    });
  }
  let buffer: Buffer;
  try {
    // A2: a non-zero cap streams the body through a byte counter (and the declared
    // `content-length` fast path inside the reader), so a chunked oversized body is
    // aborted as soon as the cap is crossed instead of after being fully buffered.
    buffer =
      maxBytes > 0
        ? await readCappedBody(upstream.response, maxBytes)
        : Buffer.from(await upstream.response.arrayBuffer());
  } catch (error) {
    // A1: a client disconnect is the client's fault, not a provider fault. Without this
    // check the guard's abort surfaces as `upstream_body_failed` and cools a healthy
    // provider down; the streaming path already classifies it as `client_aborted`/499.
    if (guard.aborted || upstream.abortReason === 'client aborted') {
      return surfaceAborted({ aborted: true, ttfbMs, usage: emptyUsage() });
    }
    // A2: the capped reader aborts the upstream and signals the documented outcome.
    if (error instanceof ApiError && error.code === 'upstream_response_too_large') {
      return tooLargeOutcome(ttfbMs, maxBytes);
    }
    // Nothing has been written to the client yet, so the caller can still return
    // an error response; a timeout must not surface as the upstream's 2xx status.
    const timedOut = isTimeoutReason(upstream.abortReason);
    // Nothing has been written to the client yet, so the caller can fail over (G2); a
    // timeout must not surface as the upstream's 2xx status.
    return surfaceFailure({
      status: bodyReadFailureStatus(upstream.status, timedOut),
      timedOut,
      retryable: true,
      providerFailure: true,
      ttfbMs,
      errorCode: timedOut ? 'upstream_timeout' : 'upstream_body_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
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
  // G18: `/v1/messages/count_tokens` answers with a token count, not a generation, so
  // its `input_tokens` must never be logged as request usage (it would inflate the
  // dashboard KPIs). The log row itself is still written exactly once.
  const usage = extractUsage
    ? mergeUsage(emptyUsage(), extractUsageFromJson(parseJson(bodyText)))
    : emptyUsage();
  // GW-09: forward the upstream retry/rate-limit/request-id headers; the router and
  // the rewritten body (content-type/length) always win.
  const headers = forwardedResponseHeaders(upstream.headers, {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
    'content-length': String(body.byteLength),
    // A7: hijacked replies skip the global `onSend` hook, so the router-owned head
    // carries the same static security headers as every other response.
    ...securityHeaders(),
    ...routerHeaders(provider, requestId, attempts),
    ...cors,
  });
  try {
    // Write the head first: if a header value is rejected, nothing was sent and the
    // reply is not hijacked, so the caller can still answer a real 502 (G17).
    reply.raw.writeHead(upstream.status, headers);
    reply.hijack();
    reply.raw.end(body);
  } catch (error) {
    return surfaceFailure({
      status: preBodyWriteFailureStatus(upstream.status),
      retryable: false,
      providerFailure: false,
      ttfbMs,
      usage,
      errorCode: 'response_write_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
  }
  return surfaceSuccess(upstream.status, ttfbMs, usage);
}

/** A-06: failure outcome for an upstream body that exceeds the configured cap. */
function tooLargeOutcome(ttfbMs: number | null, maxBytes: number): SurfaceOutcome {
  return {
    status: 502,
    ok: false,
    aborted: false,
    timedOut: false,
    // Operator-level cap, not a provider fault: no cooldown, no failover.
    retryable: false,
    providerFailure: false,
    ttfbMs,
    usage: emptyUsage(),
    errorCode: 'upstream_response_too_large',
    errorMessage: `Upstream response exceeds the configured upstream_response_max_bytes limit (${maxBytes} bytes).`,
  };
}

/* --------------------------------------------------------------- G3 model affinity */

/**
 * G3: how long a learned `model -> owner` affinity is trusted. Long enough that one
 * rotation mismatch is not re-paid for every request in a burst, short enough that a
 * re-synced catalog (or a model that moved to another provider) is re-learned quickly.
 */
export const MODEL_OWNER_AFFINITY_TTL_MS = 10 * 60 * 1000;
/** G3: hard cap on learned entries, so a long-running process cannot grow the map unbounded. */
export const MODEL_OWNER_AFFINITY_MAX_ENTRIES = 500;

interface ModelAffinityEntry {
  providerId: string;
  expiresAt: number;
}

/**
 * G3: `modelId -> owning providerId` learned from an observed 404 mismatch. A synced
 * catalog is normally shared by every interchangeable provider account, so owner-first
 * ordering must not be applied up front: that would pin every synced model to the
 * syncing provider and silently disable round-robin. Only a provider that answered 404
 * for a synced model proves the owner preference is needed, and only then is it learned.
 */
const modelAffinity = new Map<string, ModelAffinityEntry>();

/** Learned owner for `modelId`, or null when it was never learned or has expired. */
export function learnedModelOwner(modelId: string, now = Date.now()): string | null {
  const entry = modelAffinity.get(modelId);
  if (entry === undefined) return null;
  if (entry.expiresAt <= now) {
    modelAffinity.delete(modelId);
    return null;
  }
  return entry.providerId;
}

/**
 * Remembers the owner for `modelId` for one TTL. Expired entries are pruned on every
 * write and the map is capped, so neither a busy process nor an idle one keeps stale
 * state around.
 */
export function rememberModelOwner(modelId: string, providerId: string, now = Date.now()): void {
  for (const [key, entry] of modelAffinity) {
    if (entry.expiresAt <= now) modelAffinity.delete(key);
  }
  // Deleting before setting refreshes the insertion position, so the cap below evicts
  // the least recently learned entry rather than a warm one.
  modelAffinity.delete(modelId);
  modelAffinity.set(modelId, { providerId, expiresAt: now + MODEL_OWNER_AFFINITY_TTL_MS });
  while (modelAffinity.size > MODEL_OWNER_AFFINITY_MAX_ENTRIES) {
    const oldest = modelAffinity.keys().next();
    if (oldest.done === true) break;
    modelAffinity.delete(oldest.value);
  }
}

/** Test seam: drops every learned affinity entry. */
export function resetModelAffinity(): void {
  modelAffinity.clear();
}

/** Test seam: tracked entry count after pruning whatever already expired. */
export function modelAffinitySize(now = Date.now()): number {
  for (const [key, entry] of modelAffinity) {
    if (entry.expiresAt <= now) modelAffinity.delete(key);
  }
  return modelAffinity.size;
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
    // B03: the admin API caps model ids at `MAX_MODEL_ID_CHARS`, but the gateway path had no
    // bound at all — and this value is persisted verbatim in `request_logs.model` (retained
    // for `log_retention_days`) and then materialised by `GET /admin/api/logs` and the
    // dashboard. With the 128 MiB default `BODY_LIMIT`, one request could write a ~100 MB
    // row and wedge the dashboard, so the id is length-checked *before* it is published to
    // the request state and rejected before any provider is touched (which also keeps it a
    // single request_logs row, with no model recorded).
    const trimmedModel = requestedModel.trim();
    if (trimmedModel.length > MAX_MODEL_ID_CHARS) {
      throw new ApiError(
        'invalid_request_error',
        `Field "model" must be at most ${MAX_MODEL_ID_CHARS} characters.`,
        { code: 'invalid_request', param: 'model' },
      );
    }
    modelId = trimmedModel;
    // G3: the body is forwarded byte-for-byte, so a truthy non-boolean `stream`
    // (e.g. "true", 1) would reach the provider as a streaming request that the
    // gateway then buffers as JSON (usage 0, ttfb = completion). Reject it instead.
    if (body.stream !== undefined && typeof body.stream !== 'boolean') {
      throw new ApiError('invalid_request_error', 'Field "stream" must be a boolean when present.', {
        code: 'invalid_stream',
        param: 'stream',
      });
    }
    // B15: `normalizeBody` reads `stream_options` through the same `asJson` guard as every
    // other object field, so a truthy non-object (`true`, a string, an array) returned `null`
    // and was silently replaced by `{ include_usage: true }` — the client's own value was
    // rewritten with no diagnostic. It is the client's input, so it is rejected like a
    // non-boolean `stream` already is. Only the chat surface consumes the field, so the other
    // surfaces keep forwarding it byte-for-byte (pass-through fidelity).
    if (surface === 'chat' && body.stream_options !== undefined) {
      const options = body.stream_options;
      if (options === null || typeof options !== 'object' || Array.isArray(options)) {
        throw new ApiError(
          'invalid_request_error',
          'Field "stream_options" must be an object when present.',
          { code: 'invalid_stream_options', param: 'stream_options' },
        );
      }
    }
    // A token counter and the buffered-only embeddings surface are never negotiated as
    // streaming, whatever the client body says.
    stream = route.countTokens === true || route.buffered === true ? false : body.stream === true;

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
    // C3: a key with an allowlist may only call the exact model ids it lists. The registry
    // check above still wins, so an unknown model stays a 404; this rejection happens
    // before any provider is selected and therefore burns no attempt and no cooldown.
    const allowedModels = state.key?.allowedModels ?? [];
    if (allowedModels.length > 0 && !allowedModels.includes(modelId)) {
      throw new ApiError(
        'permission_error',
        `This API key is not allowed to use model "${modelId}".`,
        { status: 403, code: 'model_not_allowed', param: 'model' },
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
    // A3: an upstream *error* body only needs its leading characters (the mapped message
    // is clamped to 500), so it is read through the same cap bounded by a small ceiling.
    const upstreamErrorBodyMaxBytes =
      upstreamResponseMaxBytes > 0
        ? Math.min(upstreamResponseMaxBytes, ERROR_BODY_MAX_BYTES)
        : ERROR_BODY_MAX_BYTES;
    const strategy = parseRotationStrategy(ctx.repo.getSetting('rotation_strategy'));
    const requestHeaders = forwardHeaders(request.headers, { acceptJson: !stream || route.countTokens === true });

    // C1: computed once, then handed to both hijacked write paths (the `onSend` hook
    // cannot reach a head the router writes itself).
    const corsHeaders = corsResponseHeaders(ctx.config.gatewayCorsOrigins, request.headers);
    guard = createRequestGuard(request, reply);
    // G3: the sync-maintained owner (`models.provider_id`) is NOT applied up front. A
    // shared synced catalog would be pinned to the syncing provider, so rotation stays
    // pure until a non-owner provider actually answers 404 for this model (see below).
    // Manual/unknown models (source !== 'sync' or no provider id) never learn either.
    const syncedOwnerProviderId = model !== null && model.source === 'sync' ? model.providerId : null;
    const ownerProviderId = syncedOwnerProviderId === null ? null : learnedModelOwner(modelId);
    const rotation = orderProviders(providers, Date.now(), strategy, { ownerProviderId });
    const ordered = rotation.candidates;
    let lastStatus: number | null = null;
    let lastError: ApiError | null = null;
    let fatalError: ApiError | null = null;
    // G3: the last non-owner 404 for a synced model. When every remaining candidate is
    // exhausted without another failure, the client must still see the same
    // `model_not_found` envelope a fatal 404 produced before mismatch failover existed.
    let mismatchError: ApiError | null = null;
    let lastAttemptProvider: ProviderRow | null = null;
    let everyFailureRateLimited = true;
    let everyFailureTimeout = true;
    // G5: terminal aggregation must not discard a specific code that every attempt
    // shared (`invalid_provider_credentials`) nor the surface-specific body-read code
    // that the single-provider contract documents (`upstream_body_failed`).
    let commonFailureCode: string | null = null;
    let commonFailureCodeStable = true;
    let aborted = false;
    // At most one compatibility retry per client request: the first upstream 400 that
    // names a droppable hint (`prompt_cache_key`) drops it and resends to the same provider.
    let compatRetryDone = false;

    const noteFailureCode = (code: string | null): void => {
      const normalized = code ?? 'api_error';
      if (commonFailureCode === null) commonFailureCode = normalized;
      else if (commonFailureCode !== normalized) commonFailureCodeStable = false;
    };

    // Indexed (not `for..of`) because a mismatch reorders the remaining candidates in
    // place so the learned owner is attempted next without restarting the attempt budget.
    for (let index = 0; index < ordered.length; index += 1) {
      const candidate = ordered[index]!;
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
      lastAttemptProvider = fresh;
      let attempt = await runAttempt(ctx, fresh, route, {
        requestId,
        attempt: attempts,
        path: upstreamPath,
        timeoutMs,
        cooldownMs,
        userAgent: upstreamUserAgent,
        signal: guard.signal,
        headers: requestHeaders,
        rawBody: upstreamBody === null ? rawBody : null,
        body: normalizedBody,
        stream,
        errorBodyMaxBytes: upstreamErrorBodyMaxBytes,
      });

      // Upstream compatibility retry. `prompt_cache_key` only routes prompt caching, so a
      // provider that does not implement it can still serve the identical completion; it
      // just rejects the whole request with `400 unsupported_parameter`. Dropping the hint
      // and resending once to the same provider keeps standard OpenAI clients working
      // without weakening pass-through for providers that do support it. The retry is an
      // ordinary logged attempt (no cooldown, no provider event, still one client log row)
      // and is allowed once beyond `max_retries` so a tight budget cannot skip the fix.
      const rejectParam = attempt.kind === 'fatal' ? (attempt.unsupportedParam ?? null) : null;
      if (
        !compatRetryDone &&
        rejectParam !== null &&
        Object.prototype.hasOwnProperty.call(normalizedBody, rejectParam)
      ) {
        compatRetryDone = true;
        const compatBody: Json = { ...normalizedBody };
        delete compatBody[rejectParam];
        ctx.logger.debug(
          {
            providerId: fresh.id,
            requestId,
            param: rejectParam,
            droppedForRetry: true,
          },
          'upstream rejected a droppable parameter; retrying once without it',
        );
        attempts += 1;
        attempt = await runAttempt(ctx, fresh, route, {
          requestId,
          attempt: attempts,
          path: upstreamPath,
          timeoutMs,
          cooldownMs,
          userAgent: upstreamUserAgent,
          signal: guard.signal,
          headers: requestHeaders,
          // The compatibility body is JSON: raw bytes would still carry the hint.
          rawBody: null,
          body: compatBody,
          stream,
          errorBodyMaxBytes: upstreamErrorBodyMaxBytes,
        });
      }

      if (attempt.kind === 'abort') {
        if (attempt.timedOut) {
          // GW-01: a timed-out attempt is already logged and cooled down by
          // `runAttempt`; fail over to the next candidate and answer the aggregated
          // 504 only after every candidate is exhausted.
          lastStatus = null;
          lastError = attempt.error;
          everyFailureRateLimited = false;
          noteFailureCode(attempt.error?.code ?? attempt.error?.type ?? null);
          continue;
        }
        aborted = true;
        break;
      }

      if (attempt.kind === 'ok') {
        // G2: `recordProviderSuccess` runs only after the body was read (JSON) or the
        // first frame was forwarded (stream), so a 2xx with an unreadable body can no
        // longer mark the provider healthy or hide a failover.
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
              cors: corsHeaders,
            })
          : await jsonSurface(
              reply,
              requestId,
              fresh,
              attempt.response,
              guard,
              attempts,
              attempt.latencyMs,
              upstreamResponseMaxBytes,
              // G18: `/messages/count_tokens` returns a token count, not a generation.
              route.countTokens !== true,
              corsHeaders,
            );
        usage = outcome.usage;
        ttfbMs = outcome.ttfbMs;
        logStatus = outcome.status;
        logOk = outcome.ok;
        logErrorCode = outcome.errorCode;
        logErrorMessage = outcome.errorMessage;

        if (outcome.ok) {
          // Minimal logging (default): a first-attempt success is fully described by the
          // single request-log row, so only a failover attempt keeps a timeline row.
          if (attempts > 1) {
            ctx.repo.insertAttempt(
              newAttempt({
                requestId,
                providerId: fresh.id,
                providerName: fresh.name,
                attempt: attempts,
                status: outcome.status,
                ok: true,
                errorCode: null,
                errorMessage: null,
                latencyMs: attempt.latencyMs,
              }),
            );
          }
          recordSurfaceSuccess(ctx, fresh, attempt.latencyMs, outcome.status);
          provider = fresh;
          break;
        }

        if (outcome.aborted) {
          // The client is gone: no provider failure and nothing to fail over to.
          provider = fresh;
          aborted = true;
          break;
        }

        ctx.repo.insertAttempt(
          newAttempt({
            requestId,
            providerId: fresh.id,
            providerName: fresh.name,
            attempt: attempts,
            status: outcome.timedOut ? null : outcome.status,
            ok: false,
            errorCode: outcome.errorCode,
            errorMessage: outcome.errorMessage,
            latencyMs: attempt.latencyMs,
          }),
        );
        if (outcome.providerFailure) recordSurfaceFailure(ctx, fresh, outcome, cooldownMs);

        const surfaceError = new ApiError(
          outcome.timedOut ? 'timeout_error' : 'api_error',
          outcome.errorMessage ?? 'The upstream response could not be forwarded.',
          { status: outcome.status, code: outcome.errorCode ?? undefined },
        );
        lastStatus = outcome.status;
        lastError = surfaceError;
        everyFailureRateLimited = false;
        if (!outcome.timedOut) everyFailureTimeout = false;
        noteFailureCode(outcome.errorCode);
        if (outcome.retryable && !reply.raw.headersSent && !reply.raw.writableEnded) {
          // G2: nothing reached the client, so a body-read/stream-protocol failure takes
          // the same path as any other retryable attempt and the loop continues.
          continue;
        }
        // A failure the client cannot recover from (write failure, oversized body):
        // attribute it and answer the surface-shaped error.
        provider = fresh;
        throw surfaceError;
      }

      lastStatus = attempt.status;
      lastError = attempt.error;
      if (attempt.status !== 429) everyFailureRateLimited = false;
      // Only a real deadline abort makes the whole request a timeout: a refused
      // connection (or any other network error) is still `all_providers_failed`.
      if (attempt.status !== null || !isTimeoutFailure(attempt.error)) everyFailureTimeout = false;
      noteFailureCode(attempt.error.code ?? attempt.error.type);
      if (attempt.kind === 'fatal') {
        // G3: a 404 from a provider that does not own a synced model is a catalog
        // mismatch, not a client error. The provider is healthy — it simply does not
        // serve that model — so it gets no cooldown and no provider event, only its
        // attempt row (already written by `runAttempt`). Remember the owner and try it
        // next instead of failing the request on the first rotation past a non-owner.
        if (attempt.status === 404 && syncedOwnerProviderId !== null && fresh.id !== syncedOwnerProviderId) {
          mismatchError = attempt.error;
          rememberModelOwner(modelId, syncedOwnerProviderId);
          // Move the owner (when still ahead in the queue) directly after this attempt;
          // the loop head still bounds the request by `maxRetries`.
          const ownerIndex = ordered.findIndex(
            (entry, position) => position > index && entry.id === syncedOwnerProviderId,
          );
          if (ownerIndex > index + 1) {
            const [owner] = ordered.splice(ownerIndex, 1);
            ordered.splice(index + 1, 0, owner!);
          }
          continue;
        }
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
      } else if (mismatchError !== null && lastError === mismatchError) {
        // G3: every candidate 404'd on a synced model (or the owner was never reachable),
        // so answer the same upstream `model_not_found` envelope a fatal 404 produced
        // before mismatch failover existed rather than a mislabelled aggregate. A later
        // failure of another kind overwrites `lastError`, which keeps the aggregate path.
        provider = lastAttemptProvider;
        throw mismatchError;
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
      } else if (attempts > 0 && commonFailureCodeStable && commonFailureCode === 'invalid_provider_credentials') {
        // G5: the documented `502 invalid_provider_credentials` used to be unreachable
        // because the terminal error was always rebuilt as `all_providers_failed`.
        // Preserve the specific code when every failed attempt carried it.
        provider = lastAttemptProvider;
        throw new ApiError('api_error', lastError?.message ?? 'Provider credentials are invalid', {
          status: 502,
          code: 'invalid_provider_credentials',
        });
      } else if (
        attempts > 0 &&
        commonFailureCodeStable &&
        (commonFailureCode === 'upstream_body_failed' ||
          commonFailureCode === 'upstream_not_streaming' ||
          commonFailureCode === 'upstream_unexpected_stream')
      ) {
        // G2: an unreadable/unnegotiable upstream body keeps its specific code when no
        // provider could serve the request, so a single-provider failure still answers
        // the documented 502 instead of a generic `all_providers_failed`.
        provider = lastAttemptProvider;
        throw new ApiError('api_error', lastError?.message ?? 'The upstream response could not be forwarded.', {
          status: lastStatus !== null && lastStatus >= 400 ? lastStatus : 502,
          code: commonFailureCode,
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
