import { ApiError } from './errors.js';

export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  // A base that already ends in /v1 should not get a duplicated prefix.
  return `${base}${suffix}`;
}

export interface UpstreamRequest {
  baseUrl: string;
  apiKey: string;
  path: string;
  method?: string;
  /** Structured body: serialized with JSON.stringify unless `rawBody` is set. */
  body?: unknown;
  /** Client body kept byte-for-byte; takes precedence over `body`. */
  rawBody?: Buffer;
  /** Extra request headers (client beta/trace headers); router auth headers win. */
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal | null;
  userAgent?: string;
  /** True for a streaming request: `accept` defaults to `text/event-stream`. */
  stream?: boolean;
  /** True for the Anthropic Messages surface: `anthropic-version` gets a default. */
  anthropic?: boolean;
  /** `manual` (default) refuses to follow redirects so credentials never leave the origin. */
  redirect?: 'manual' | 'follow';
}

/**
 * Removes userinfo and query from a URL before it is embedded in an error message
 * that reaches `request_logs.error_message`, `providers.last_error` or the client
 * (GW-12: `https://user:pass@host/v1` must never leak the credentials).
 */
export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return raw;
  }
}

export interface UpstreamResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  response: Response;
  /**
   * Releases the internal timeout + abort listener. Call it when the body has been
   * consumed or cancelled, otherwise the timeout keeps ticking (which is what makes
   * `timeoutMs` a real total deadline for streaming responses).
   */
  dispose(): void;
  /** Aborts the in-flight upstream request/body read (idle timeout, client gone). */
  abort(reason: string): void;
  /** Reason passed to the last `abort()` call, or null. */
  readonly abortReason: string | null;
}

/**
 * Scrubs credentials a runtime error may quote verbatim. `fetch` itself rejects a
 * credentialed URL with the full URL in its message, so redacting only the URL the
 * gateway composes is not enough (GW-12).
 */
export function redactMessage(message: string, url: string): string {
  let out = message.split(url).join(redactUrl(url));
  out = out.replace(/(\/\/)[^/@\s]+@/g, '$1');
  out = out.replace(
    /([?&](?:api[_-]?key|key|token|access[_-]?token|password)=)[^&\s]*/gi,
    '$1REDACTED',
  );
  return out;
}

/**
 * Performs a request against an OpenAI/Anthropic compatible provider endpoint.
 * Network level failures are converted into ApiError instances.
 */
export async function upstreamFetch(req: UpstreamRequest): Promise<UpstreamResponse> {
  const url = joinUrl(req.baseUrl, req.path);
  const controller = new AbortController();
  let abortReason: string | null = null;
  const abortWith = (reason: string): void => {
    if (abortReason === null) abortReason = reason;
    if (!controller.signal.aborted) controller.abort(new Error(reason));
  };
  const onSignalAbort = (): void => abortWith('client aborted');
  if (req.signal) {
    if (req.signal.aborted) onSignalAbort();
    else req.signal.addEventListener('abort', onSignalAbort, { once: true });
  }

  // Kept alive until dispose(): a streamed body must stay bounded by the timeout too.
  const timeout =
    req.timeoutMs === undefined
      ? null
      : setTimeout(() => abortWith('upstream timeout'), Math.max(1, req.timeoutMs));

  const detach = (): void => {
    if (timeout) clearTimeout(timeout);
    if (req.signal) req.signal.removeEventListener('abort', onSignalAbort);
  };

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    // GW-06: a streaming client that sent no `Accept` must still advertise SSE,
    // otherwise providers that branch on the header answer with a JSON body.
    accept: req.stream === true ? 'text/event-stream' : 'application/json',
    authorization: `Bearer ${req.apiKey}`,
    'x-api-key': req.apiKey,
    'user-agent': req.userAgent ?? 'opencode-router/1.0',
    // GW-07: the Anthropic API version is only a default for the Messages surface;
    // a client-supplied value (forwarded via `headers`) wins over it.
    ...(req.anthropic === true ? { 'anthropic-version': '2023-06-01' } : {}),
    ...(req.headers ?? {}),
  };
  // Router-supplied credentials always win over caller-supplied header echoes.
  headers.authorization = `Bearer ${req.apiKey}`;
  headers['x-api-key'] = req.apiKey;
  delete headers.host;
  delete headers['content-length'];
  delete headers.connection;

  try {
    const response = await fetch(url, {
      method: req.method ?? 'POST',
      headers,
      body: req.rawBody ?? (req.body === undefined ? undefined : JSON.stringify(req.body)),
      signal: controller.signal,
      redirect: req.redirect ?? 'manual',
    });
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      response,
      dispose: detach,
      abort: abortWith,
      get abortReason(): string | null {
        return abortReason;
      },
    };
  } catch (error) {
    detach();
    const rawMessage = error instanceof Error ? error.message : String(error);
    // GW-12: neither the composed URL nor the runtime's own message may echo
    // `https://user:pass@host` or a query-string secret into logs / client bodies.
    const message = redactMessage(rawMessage, url);
    const safeUrl = redactUrl(url);
    if (abortReason === 'client aborted') {
      throw new ApiError('connection_error', 'Client aborted the request.', { code: 'client_aborted' });
    }
    if (abortReason !== null) {
      throw new ApiError('timeout_error', `Upstream request to ${safeUrl} timed out: ${message}`, {
        code: 'upstream_timeout',
      });
    }
    throw new ApiError('connection_error', `Cannot reach upstream provider at ${safeUrl}: ${message}`, {
      code: 'upstream_unreachable',
    });
  }
}

export async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
