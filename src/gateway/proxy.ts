import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { decActiveRequests, incActiveRequests, type AppContext } from '../core/context.js';
import type { ApiKeyRow, Json, ProviderRow, RequestLogRow, Surface, Usage } from '../types.js';
import { uuid } from '../util/crypto.js';
import { ApiError, isRetryableStatus, upstreamErrorFrom } from '../util/errors.js';
import { SseParser } from '../util/sse.js';
import { upstreamFetch, type UpstreamResponse } from '../util/upstream.js';
import { authenticate } from './auth.js';
import { sendApiError } from './errors.js';
import { newAttempt } from './logging.js';
import { normalizeBody } from './normalize.js';
import { orderProviders } from './rotation.js';
import { emptyUsage, extractUsageFromFrame, extractUsageFromJson, mergeUsage } from './usage.js';

export interface ProxyRoute {
  url: string;
  surface: Surface;
  upstreamPath: string;
  countTokens?: boolean;
}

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

export function registerProxyRoutes(app: FastifyInstance, ctx: AppContext): void {
  for (const route of PROXY_ROUTES) {
    app.post(route.url, async (request: FastifyRequest, reply: FastifyReply) => {
      await handleProxyRequest(ctx, request, reply, route);
    });
  }
}

interface SurfaceOutcome {
  status: number;
  ok: boolean;
  aborted: boolean;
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
  return {
    'x-opencode-router-provider': provider.id,
    'x-opencode-router-name': provider.name,
    'x-opencode-router-request-id': requestId,
    'x-opencode-router-attempts': String(attempts),
  };
}

/* ------------------------------------------------------------------ upstream */

type AttemptResult =
  | { kind: 'ok'; response: UpstreamResponse; latencyMs: number }
  | { kind: 'retry' | 'fatal'; status: number | null; error: ApiError; latencyMs: number }
  | { kind: 'abort'; latencyMs: number };

async function readResponseText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

async function runAttempt(
  ctx: AppContext,
  provider: ProviderRow,
  route: ProxyRoute,
  body: Json,
  options: { requestId: string; attempt: number; timeoutMs: number; cooldownMs: number; userAgent: string; signal: AbortSignal },
): Promise<AttemptResult> {
  const startedAt = Date.now();
  try {
    const response = await upstreamFetch({
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      path: route.upstreamPath,
      method: 'POST',
      body,
      timeoutMs: options.timeoutMs,
      userAgent: options.userAgent,
      signal: options.signal,
    });
    const latencyMs = Date.now() - startedAt;

    if (response.ok) {
      ctx.repo.insertAttempt(
        newAttempt({
          requestId: options.requestId,
          providerId: provider.id,
          providerName: provider.name,
          attempt: options.attempt,
          status: response.status,
          ok: true,
          errorCode: null,
          errorMessage: null,
          latencyMs,
        }),
      );
      ctx.repo.recordProviderSuccess(provider.id, latencyMs);
      ctx.events.emitProvider({
        providerId: provider.id,
        state: 'ok',
        status: response.status,
        message: null,
        ts: Date.now(),
      });
      return { kind: 'ok', response, latencyMs };
    }

    const text = await readResponseText(response.response);
    const mapped = upstreamErrorFrom(response.status, text, provider.name);
    ctx.repo.insertAttempt(
      newAttempt({
        requestId: options.requestId,
        providerId: provider.id,
        providerName: provider.name,
        attempt: options.attempt,
        status: response.status,
        ok: false,
        errorCode: mapped.code ?? mapped.type,
        errorMessage: mapped.message,
        latencyMs,
      }),
    );

    if (isRetryableStatus(response.status)) {
      ctx.repo.recordProviderFailure(provider.id, response.status, mapped.message, options.cooldownMs);
      ctx.events.emitProvider({
        providerId: provider.id,
        state: 'cooldown',
        status: response.status,
        message: mapped.message,
        ts: Date.now(),
      });
      return { kind: 'retry', status: response.status, error: mapped, latencyMs };
    }

    // 400/401/403/404/422 & friends: the client request is at fault, do not burn other providers.
    return { kind: 'fatal', status: response.status, error: mapped, latencyMs };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    if (options.signal.aborted) return { kind: 'abort', latencyMs };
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
    ctx.events.emitProvider({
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

function writeRaw(reply: FastifyReply, text: string): boolean {
  if (reply.raw.writableEnded || reply.raw.destroyed) return false;
  try {
    reply.raw.write(Buffer.from(text, 'utf8'));
    return true;
  } catch {
    return false;
  }
}

function nextBoundary(text: string): { index: number; length: number } | null {
  const lf = text.indexOf('\n\n');
  const crlf = text.indexOf('\r\n\r\n');
  if (lf === -1 && crlf === -1) return null;
  if (crlf !== -1 && (lf === -1 || crlf < lf)) return { index: crlf, length: 4 };
  return { index: lf, length: 2 };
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
  void surface;
  const buffer = stripTopLevelXOpencode(Buffer.from(await upstream.response.arrayBuffer()));
  const usage = mergeUsage(emptyUsage(), extractUsageFromJson(parseJson(buffer.toString('utf8'))));
  const headers: Record<string, string> = {
    'content-type': upstream.headers.get('content-type') ?? 'application/json',
    'content-length': String(buffer.byteLength),
    ...routerHeaders(provider, requestId, attempts),
  };
  try {
    reply.hijack();
    reply.raw.writeHead(upstream.status, headers);
    reply.raw.end(buffer);
  } catch (error) {
    return {
      status: upstream.status,
      ok: false,
      aborted: false,
      ttfbMs,
      usage,
      errorCode: 'response_write_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
  return { status: upstream.status, ok: true, aborted: false, ttfbMs, usage, errorCode: null, errorMessage: null };
}

async function streamSurface(
  reply: FastifyReply,
  surface: Surface,
  requestId: string,
  provider: ProviderRow,
  upstream: UpstreamResponse,
  attempts: number,
  requestStartedAt: number,
  guard: RequestGuard,
): Promise<SurfaceOutcome> {
  void surface;
  let usage = emptyUsage();
  let ttfbMs: number | null = null;
  let aborted = false;
  let ok = true;
  let errorCode: string | null = null;
  let errorMessage: string | null = null;

  try {
    reply.hijack();
    reply.raw.writeHead(upstream.status, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...routerHeaders(provider, requestId, attempts),
    });
    reply.raw.flushHeaders();
  } catch (error) {
    return {
      status: upstream.status,
      ok: false,
      aborted: false,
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
    return { status: upstream.status, ok: true, aborted: false, ttfbMs: null, usage, errorCode: null, errorMessage: null };
  }

  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  const sse = new SseParser();
  let buffer = '';

  try {
    while (true) {
      if (guard.aborted) {
        aborted = true;
        break;
      }
      const chunk = await reader.read();
      if (chunk.done) break;
      if (ttfbMs === null) ttfbMs = Date.now() - requestStartedAt;
      buffer += decoder.decode(chunk.value, { stream: true });

      let boundary = nextBoundary(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.index);
        const delimiter = buffer.slice(boundary.index, boundary.index + boundary.length);
        buffer = buffer.slice(boundary.index + boundary.length);
        for (const message of sse.push(`${frame}\n\n`)) {
          usage = mergeUsage(usage, extractUsageFromFrame(message.data));
        }
        if (!writeRaw(reply, `${rewriteSseFrame(frame)}${delimiter}`)) {
          aborted = true;
          break;
        }
        boundary = nextBoundary(buffer);
      }
      if (aborted) break;
    }

    if (!aborted) {
      buffer += decoder.decode();
      if (buffer.length > 0) {
        for (const message of sse.push(`${buffer}\n\n`)) {
          usage = mergeUsage(usage, extractUsageFromFrame(message.data));
        }
        writeRaw(reply, rewriteSseFrame(buffer));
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
    if (aborted) {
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
  }

  if (aborted) {
    ok = false;
    errorCode = 'client_aborted';
    errorMessage = 'Client aborted the request.';
  }

  return {
    status: aborted ? 499 : upstream.status,
    ok,
    aborted,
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

/* -------------------------------------------------------------------- handler */

async function handleProxyRequest(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  route: ProxyRoute,
): Promise<void> {
  const startedAt = Date.now();
  const requestId = uuid();
  const surface = route.surface;
  const clientIp = request.ip ?? null;
  const userAgentHeader = request.headers['user-agent'];
  const clientUserAgent = typeof userAgentHeader === 'string' ? userAgentHeader : null;

  incActiveRequests();

  let key: ApiKeyRow | null = null;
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
    key = authenticate(ctx, request.headers);
    ctx.events.emitRequestStart({
      id: requestId,
      ts: startedAt,
      surface,
      model: null,
      stream: false,
      keyName: key.name,
    });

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
    if (ctx.repo.enabledModelIds().length === 0 && !allowUnknown) {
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
    const upstreamBody = normalized.body;

    const cooldownMs = Math.max(0, ctx.repo.getInt('provider_cooldown_ms', 60_000));
    const maxRetries = Math.max(1, ctx.repo.getInt('max_retries', 3));
    const timeoutMs = Math.max(1_000, ctx.repo.getInt('request_timeout_ms', 600_000));
    const upstreamUserAgent = ctx.repo.getSetting('upstream_user_agent') ?? 'opencode-router/1.0';

    guard = createRequestGuard(request, reply);
    const rotation = orderProviders(providers, Date.now());
    const ordered = rotation.candidates;
    let lastStatus: number | null = null;
    let lastError: ApiError | null = null;
    let fatalError: ApiError | null = null;
    let everyFailureRateLimited = true;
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
      // Re-check the cooldown at attempt time; when every candidate is cooling
      // down the request is a best-effort fallback and we try anyway.
      if (!rotation.cooldownFallback && fresh.cooldownUntil !== null && fresh.cooldownUntil > Date.now()) {
        attemptNo += 1;
        ctx.repo.insertAttempt(
          newAttempt({
            requestId,
            providerId: fresh.id,
            providerName: fresh.name,
            attempt: attemptNo,
            status: null,
            ok: false,
            errorCode: 'provider_cooldown',
            errorMessage: 'Provider is cooling down; attempt skipped.',
            latencyMs: null,
          }),
        );
        continue;
      }

      attempts += 1;
      attemptNo += 1;
      const attempt = await runAttempt(ctx, fresh, route, upstreamBody, {
        requestId,
        attempt: attemptNo,
        timeoutMs,
        cooldownMs,
        userAgent: upstreamUserAgent,
        signal: guard.signal,
      });

      if (attempt.kind === 'abort') {
        aborted = true;
        break;
      }

      if (attempt.kind === 'ok') {
        provider = fresh;
        const outcome = stream
          ? await streamSurface(reply, surface, requestId, fresh, attempt.response, attempts, startedAt, guard)
          : await jsonSurface(reply, surface, requestId, fresh, attempt.response, attempts, attempt.latencyMs);
        usage = outcome.usage;
        ttfbMs = outcome.ttfbMs;
        logStatus = outcome.status;
        logOk = outcome.ok;
        logErrorCode = outcome.errorCode;
        logErrorMessage = outcome.errorMessage;
        if (outcome.aborted) aborted = true;
        break;
      }

      lastStatus = attempt.status;
      lastError = attempt.error;
      if (attempt.status !== 429) everyFailureRateLimited = false;
      if (attempt.kind === 'fatal') {
        fatalError = attempt.error;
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
        throw new ApiError('rate_limit_error', 'All providers are rate limited (HTTP 429). Try again shortly.', {
          code: 'all_providers_rate_limited',
          status: 429,
        });
      } else {
        const status = lastStatus ?? 502;
        throw new ApiError(
          lastError?.type ?? 'api_error',
          lastError?.message ?? 'No provider could serve the request; every provider is cooling down.',
          { status, code: 'all_providers_failed' },
        );
      }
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
      sendApiError(reply, surface, apiError, requestId);
    }
  } finally {
    guard?.dispose();
    decActiveRequests();
    const log: RequestLogRow = {
      id: requestId,
      ts: startedAt,
      keyId: key?.id ?? null,
      keyName: key?.name ?? null,
      providerId: provider?.id ?? null,
      providerName: provider?.name ?? null,
      model: modelId,
      surface,
      stream,
      status: logStatus,
      ok: logOk,
      errorCode: logErrorCode,
      errorMessage: logErrorMessage,
      latencyMs: Date.now() - startedAt,
      ttfbMs,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      reasoningTokens: usage.reasoningTokens,
      cachedTokens: usage.cachedTokens,
      attempts,
      clientIp,
      userAgent: clientUserAgent,
    };
    try {
      ctx.repo.insertLog(log);
    } catch (error) {
      ctx.logger.warn({ err: error, requestId }, 'failed to insert gateway request log');
    }
    ctx.events.emitRequestEnd({ log });
  }
}
