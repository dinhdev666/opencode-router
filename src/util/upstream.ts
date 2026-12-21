import { ApiError, sanitizeErrorMessage, scrubSecrets } from './errors.js';

/**
 * Joins a provider base URL with an upstream path, keeping a query string that is
 * already part of the base and appending with `&` instead of a second `?` (A-08).
 */
export function joinUrl(baseUrl: string, path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  const hashIndex = baseUrl.indexOf('#');
  const withoutHash = hashIndex === -1 ? baseUrl : baseUrl.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  const basePath = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const baseQuery = queryIndex === -1 ? '' : withoutHash.slice(queryIndex + 1);
  const base = basePath.replace(/\/+$/, '');
  // A base that already ends in /v1 should not get a duplicated prefix.
  const joined = `${base}${suffix}`;
  if (baseQuery.length === 0) return joined;
  return joined.includes('?') ? `${joined}&${baseQuery}` : `${joined}?${baseQuery}`;
}

/**
 * A-10: a provider key with CR/LF/NUL would be smuggled into a header value; strip
 * those characters before the credential is used.
 */
function sanitizeCredential(value: string): string {
  return value.replace(/[\r\n\0]/g, '');
}

/**
 * Header values Node accepts: horizontal tab plus ASCII 0x20-0x7E and Latin-1
 * 0x80-0xFF. Anything else makes `fetch` throw with the raw value in the message.
 */
function isValidHeaderValue(value: string): boolean {
  return !/[^\t\x20-\x7E\x80-\xFF]/.test(value);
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
  // Redirects are never followed: both authorization and x-api-key would otherwise be
  // replayable across origins (fetch strips only authorization on cross-origin redirects).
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
function redactMessage(message: string, url: string): string {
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
  // A-10: a malformed key must fail with a fixed, value-free error instead of an
  // undici `Headers.append` TypeError whose message quotes the raw credential.
  const apiKey = sanitizeCredential(req.apiKey);
  const authorization = `Bearer ${apiKey}`;
  if (!isValidHeaderValue(authorization) || !isValidHeaderValue(apiKey)) {
    throw new ApiError('api_error', 'Provider credentials are invalid', {
      status: 502,
      code: 'invalid_provider_credentials',
    });
  }
  const userAgent =
    req.userAgent !== undefined && isValidHeaderValue(req.userAgent)
      ? req.userAgent
      : 'opencode-router/1.0';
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
    authorization,
    'x-api-key': apiKey,
    'user-agent': userAgent,
  };
  // GW-07: the Anthropic API version is only a default for the Messages surface;
  // a client-supplied value (forwarded via `headers`) wins over it.
  if (req.anthropic === true) headers['anthropic-version'] = '2023-06-01';
  // Header names are case-insensitive in Fetch. Fold caller names to lowercase and drop
  // every reserved/hop-by-hop name so a differently-cased key cannot duplicate or
  // override router credentials or break the computed body length.
  const reserved = new Set([
    'authorization',
    'x-api-key',
    'host',
    'content-length',
    'connection',
    'transfer-encoding',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'upgrade',
    'keep-alive',
  ]);
  for (const [name, value] of Object.entries(req.headers ?? {})) {
    const lower = name.toLowerCase();
    if (reserved.has(lower)) continue;
    headers[lower] = value;
  }
  // Router-supplied credentials always win over caller-supplied header echoes.
  headers.authorization = authorization;
  headers['x-api-key'] = apiKey;

  try {
    const response = await fetch(url, {
      method: req.method ?? 'POST',
      headers,
      body: req.rawBody ?? (req.body === undefined ? undefined : JSON.stringify(req.body)),
      signal: controller.signal,
      redirect: 'manual',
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
    // GW-12 + A-05: neither the composed URL nor the runtime's own message may echo
    // `https://user:pass@host`, a query-string secret or the provider key itself, and
    // the result is clamped/control-stripped so a producer cannot bypass SPEC §2.6.
    const message = sanitizeErrorMessage(scrubSecrets(redactMessage(rawMessage, url), [req.apiKey]));
    const safeUrl = redactUrl(url);
    if (abortReason === 'client aborted') {
      throw new ApiError('connection_error', 'Client aborted the request.', { code: 'client_aborted' });
    }
    if (abortReason !== null) {
      throw new ApiError(
        'timeout_error',
        sanitizeErrorMessage(`Upstream request to ${safeUrl} timed out: ${message}`),
        { code: 'upstream_timeout' },
      );
    }
    throw new ApiError(
      'connection_error',
      sanitizeErrorMessage(`Cannot reach upstream provider at ${safeUrl}: ${message}`),
      { code: 'upstream_unreachable' },
    );
  }
}

/** Built-in ceiling for an upstream *error* body read (A3); only ~500 chars are ever used. */
export const ERROR_BODY_MAX_BYTES = 256 * 1024;

function normaliseCap(maxBytes: number): number {
  return Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : 0;
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    /* body already gone */
  }
}

/**
 * Streams a response body through a byte counter. A cap of `0` means unlimited (the
 * historical `arrayBuffer()` behaviour); otherwise the upstream is cancelled as soon as
 * the cap is crossed and the offending chunk is kept as a truncated prefix.
 */
async function readBodyBytes(
  response: Response,
  maxBytes: number,
  prefixMode = false,
  onFirstByte?: () => void,
): Promise<{ body: Buffer; exceeded: boolean }> {
  const cap = normaliseCap(maxBytes);
  // O07: `Number('1e9')` is a finite 1e9 but is not what an HTTP `content-length` may be, and
  // `Number('4096, 4096')` is NaN — either silently skips this declared-size fast path. Only
  // the strict digit form counts, so a hostile encoding falls through to the streaming cap
  // below (which is correctness-preserving, just not optimised).
  const declaredRaw = response.headers.get('content-length');
  const declared = declaredRaw !== null && /^\d+$/.test(declaredRaw.trim()) ? Number(declaredRaw.trim()) : Number.NaN;
  if (cap > 0 && !prefixMode && Number.isFinite(declared) && declared > cap) {
    await cancelBody(response);
    return { body: Buffer.alloc(0), exceeded: true };
  }
  const body = response.body;
  if (!body) return { body: Buffer.alloc(0), exceeded: false };
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let exceeded = false;
  let sawFirstByte = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value = chunk.value;
      if (!value || value.byteLength === 0) continue;
      if (!sawFirstByte) {
        sawFirstByte = true;
        onFirstByte?.();
      }
      if (cap === 0) {
        chunks.push(Buffer.from(value));
        total += value.byteLength;
        continue;
      }
      const remaining = cap - total;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(Buffer.from(value.subarray(0, remaining)));
          total = cap;
        }
        exceeded = true;
        try {
          await reader.cancel();
        } catch {
          /* upstream already gone */
        }
        break;
      }
      chunks.push(Buffer.from(value));
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  return { body: Buffer.concat(chunks), exceeded };
}

/**
 * A2: buffers a response body while enforcing `maxBytes`, cancelling the upstream as
 * soon as the cap is crossed instead of after the whole body was materialized. Throws
 * the documented `upstream_response_too_large` ApiError when the cap is exceeded.
 */
export async function readCappedBody(
  response: Response,
  maxBytes: number,
  onFirstByte?: () => void,
): Promise<Buffer> {
  const cap = normaliseCap(maxBytes);
  const { body, exceeded } = await readBodyBytes(response, cap, false, onFirstByte);
  if (exceeded) throw responseTooLargeError(cap);
  return body;
}

/**
 * A3: reads at most `maxBytes` of a response body and returns the prefix. Used for
 * upstream error bodies, where only the leading characters are ever surfaced.
 */
export async function readTruncatedText(response: Response, maxBytes: number): Promise<string> {
  // Error-body diagnostics need the leading bytes even when a broken upstream declares a
  // huge Content-Length; stream just the prefix and cancel at the cap.
  const { body } = await readBodyBytes(response, maxBytes, true);
  return body.toString('utf8');
}

/**
 * Reads a JSON body, optionally bounded by `maxBytes` (A4). A zero/absent cap keeps
 * the historical unlimited `response.text()` behaviour; a non-zero cap aborts the read
 * as soon as the upstream exceeds it, so a hostile `/models` catalog cannot exhaust
 * memory before the caller ever sees it.
 */
export async function readJsonBody(response: Response, maxBytes = 0): Promise<unknown> {
  const cap = normaliseCap(maxBytes);
  const text = cap === 0 ? await response.text() : (await readCappedBody(response, cap)).toString('utf8');
  // `Response.text()` strips a leading UTF-8 BOM; the buffered path must too, or the
  // JSON parse fails on a provider that prefixes one.
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (clean.trim().length === 0) return null;
  try {
    return JSON.parse(clean);
  } catch {
    return clean;
  }
}

function responseTooLargeError(maxBytes: number): ApiError {
  return new ApiError('api_error', `Upstream response exceeds the ${maxBytes}-byte limit.`, {
    status: 502,
    code: 'upstream_response_too_large',
  });
}
