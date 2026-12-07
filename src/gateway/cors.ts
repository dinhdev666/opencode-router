import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';
import type { AppContext } from '../core/context.js';

/**
 * C1: optional, exact-origin CORS for the gateway API.
 *
 * `GATEWAY_CORS_ORIGINS` names the only browser origins allowed to call `/v1/*`. The
 * allowlist is exact-match and can never be `*` (the config parser rejects it), and the
 * dashboard's session/CSRF rules are untouched because only the gateway scope is wrapped:
 * `/admin/api/*` and the dashboard shell never emit a CORS header.
 *
 * A preflight is answered **before** authentication, the active-request counter and the
 * request log: browsers do not attach the API key (or cookies) to a preflight, so
 * requiring a credential there would make the feature unusable, and counting it would
 * inflate `activeRequests`/`request_logs` with requests no client actually made. The
 * preflight is therefore the second documented exception to the one-row/one-event-pair
 * rule, next to the auth-failure throttle (see `docs/SPEC.md` § Auth).
 */

/** `access-control-max-age`: how long a browser may cache the preflight answer. */
export const CORS_PREFLIGHT_MAX_AGE_SECONDS = 600;

/** Methods the gateway actually serves; the browser enforces the intersection. */
export const CORS_ALLOWED_METHODS = 'GET, HEAD, POST, OPTIONS';

/** Fallback allow-headers when a preflight does not name any (non-SDK tooling). */
export const CORS_DEFAULT_ALLOWED_HEADERS = 'authorization, content-type, x-api-key';

/**
 * Headers a browser script may read on an actual response. Everything else the router
 * emits (`x-opencode-router-*`, `retry-after`) is invisible to `fetch()` without this
 * list, so an SDK-driven dashboard could not read the attribution/backoff headers.
 */
export const CORS_EXPOSED_HEADERS = [
  'x-opencode-router-request-id',
  'x-opencode-router-provider',
  'x-opencode-router-name',
  'x-opencode-router-attempts',
  'x-opencode-router-cooldown-until',
  'retry-after',
].join(', ');

/** Upper bound on reflected `access-control-request-headers` entries/tokens. */
const MAX_REQUESTED_HEADERS = 32;
/** A header name token (RFC 9110 `token`); anything else is dropped, never echoed. */
const HEADER_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** True when CORS is configured at all. */
export function corsEnabled(origins: readonly string[]): boolean {
  return origins.length > 0;
}

/** Exact-match membership test; `undefined`/`null`/`*`/`null` origin never match. */
export function isAllowedOrigin(origins: readonly string[], origin: string | undefined | null): boolean {
  if (origins.length === 0) return false;
  if (typeof origin !== 'string' || origin.length === 0) return false;
  return origins.includes(origin);
}

/** The allowlisted origin itself, or `null` when CORS is off or the origin is not allowed. */
function allowedOrigin(origins: readonly string[], origin: string | undefined): string | null {
  if (typeof origin !== 'string' || !isAllowedOrigin(origins, origin)) return null;
  return origin;
}

/** The request's `Origin` header as a single string (`undefined` when absent). */
function requestOrigin(headers: IncomingHttpHeaders): string | undefined {
  const origin = headers.origin;
  if (typeof origin === 'string' && origin.length > 0) return origin;
  if (Array.isArray(origin) && typeof origin[0] === 'string' && origin[0].length > 0) return origin[0];
  return undefined;
}

/**
 * Appends `value` to an existing `Vary` header unless it is already listed, so a
 * response that varies on something else keeps that fact (a repeated `Vary` header would
 * be legal but harder to reason about than one merged list).
 */
export function mergeVary(existing: string | number | string[] | undefined, value: string): string {
  const current = Array.isArray(existing) ? existing.join(', ') : existing === undefined ? '' : String(existing);
  if (current.trim().length === 0) return value;
  const listed = current
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0);
  return listed.includes(value.toLowerCase()) ? current : `${current}, ${value}`;
}

/**
 * CORS headers for a response the router writes itself (`reply.header`) — every
 * non-hijacked `/v1/*` answer. Returns nothing when CORS is off or the origin is not
 * allowlisted, so a disallowed/absent origin behaves exactly as before this feature.
 */
export function applyCorsResponseHeaders(
  reply: FastifyReply,
  origins: readonly string[],
  request: FastifyRequest,
): void {
  const origin = allowedOrigin(origins, requestOrigin(request.headers));
  if (origin === null) return;
  reply.header('access-control-allow-origin', origin);
  reply.header('vary', mergeVary(reply.getHeader('vary'), 'Origin'));
  reply.header('access-control-expose-headers', CORS_EXPOSED_HEADERS);
}

/**
 * The same headers as a plain object, for the hijacked buffered/streamed proxied replies
 * (`reply.raw.writeHead` bypasses the `onSend` hook, so they cannot use `reply.header`).
 * A hijacked head has no prior `Vary` of its own: the forwarded upstream allowlist never
 * includes one.
 */
export function corsResponseHeaders(
  origins: readonly string[],
  headers: IncomingHttpHeaders,
): Record<string, string> {
  const origin = allowedOrigin(origins, requestOrigin(headers));
  if (origin === null) return {};
  return {
    'access-control-allow-origin': origin,
    vary: 'Origin',
    'access-control-expose-headers': CORS_EXPOSED_HEADERS,
  };
}

/**
 * Sanitized reflection of `access-control-request-headers`.
 *
 * The browser SDKs ask for headers the router cannot enumerate ahead of time
 * (`x-stainless-*` is per-package), and `access-control-allow-headers` supports no
 * wildcard except the literal `*` (which this feature refuses). Reflecting the requested
 * names is therefore the only workable answer — and it grants nothing by itself: the
 * proxy still drops every header outside its own forwarding allowlist, and only an
 * allowlisted origin ever sees this response. Names are validated as header tokens,
 * lowercased, deduped and capped, so the value can never inject a header or grow
 * without bound.
 */
export function allowedRequestHeaders(value: string | string[] | undefined): string {
  const raw = Array.isArray(value) ? value.join(',') : (value ?? '');
  const names: string[] = [];
  for (const part of raw.split(',')) {
    const name = part.trim().toLowerCase();
    if (name.length === 0 || name.length > 64 || !HEADER_TOKEN.test(name)) continue;
    if (!names.includes(name)) names.push(name);
    if (names.length >= MAX_REQUESTED_HEADERS) break;
  }
  return names.length > 0 ? names.join(', ') : CORS_DEFAULT_ALLOWED_HEADERS;
}

/**
 * Answers an allowlisted-origin `OPTIONS` on any `/v1/*` path with `204` plus the
 * preflight headers, before every other gateway hook. Registered first so the reply is
 * already `sent` when the counter/auth hooks would run: no counter increment, no API-key
 * check, no `request_logs` row and no request events (see the module comment).
 */
export function createCorsPreflightHook(ctx: AppContext) {
  return async function corsPreflight(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const origins = ctx.config.gatewayCorsOrigins;
    if (!corsEnabled(origins) || request.method !== 'OPTIONS') return;
    const origin = allowedOrigin(origins, requestOrigin(request.headers));
    if (origin === null) return;
    reply
      .header('access-control-allow-origin', origin)
      .header('vary', mergeVary(reply.getHeader('vary'), 'Origin'))
      .header('access-control-allow-methods', CORS_ALLOWED_METHODS)
      .header('access-control-allow-headers', allowedRequestHeaders(request.headers['access-control-request-headers']))
      .header('access-control-max-age', String(CORS_PREFLIGHT_MAX_AGE_SECONDS));
    await reply.status(204).send();
  };
}

/**
 * Adds the CORS response headers to every non-hijacked gateway reply.
 *
 * Deliberately callback-style, **not** `async`: an async `onSend` hook defers the actual
 * socket write by another microtask, and the gateway answers some rejections directly from
 * an `onRequest` hook (`reply.sent` only becomes true once `raw.writableEnded` is set).
 * With two deferred `onSend` hooks the deferred write lost the race against
 * `runPreParsing`, so a bodyless method (`GET`/`HEAD`/`OPTIONS`) rejected for a missing API
 * key could be re-handled by its route handler (wrong `200`/`405` plus a double send). A
 * synchronous hook adds no microtask hop, which keeps the pre-existing timing intact.
 */
export function installCorsResponseHook(scope: FastifyInstance, ctx: AppContext): void {
  scope.addHook('onSend', (request, reply, payload, done) => {
    applyCorsResponseHeaders(reply, ctx.config.gatewayCorsOrigins, request);
    done(null, payload);
  });
}
