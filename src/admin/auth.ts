/**
 * Dashboard authentication: public login/logout/session endpoints, the session
 * guard used by every other `/admin/api/*` route and the brute-force limiter.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import { verifyDashboardPasswordAsync } from '../core/seed.js';
import {
  ADMIN_ROUTE_LIMITS,
  ADMIN_VERSION,
  HttpError,
  asString,
  assertPasswordLength,
  audit,
  clientIp,
  jsonBody,
  userAgent,
} from './util.js';
import { clearSessionCookie, createSession, resolveSession, setSessionCookie } from './session.js';

const LOGIN_WINDOW_MS = 5 * 60 * 1000;
export const LOGIN_MAX_ATTEMPTS = 10;
/**
 * FEAT-08/AD-21: process-wide failure cap. It stays well above the per-IP cap so a
 * distributed bot cannot lock the operator out; 50 used to be reachable by a single
 * attacker and turned the guard into a denial of service against the dashboard.
 */
export const LOGIN_GLOBAL_MAX_ATTEMPTS = 500;

/** Methods whose execution must be same-origin when a dashboard session is present. */
const MUTATING_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

interface AttemptRecord {
  count: number;
  firstAt: number;
}

const attempts = new Map<string, AttemptRecord>();
let globalAttempts: AttemptRecord = { count: 0, firstAt: 0 };
/** Attempts whose scrypt verification is still running; counted by the limiter but not
 * recorded as failures until the promise settles. */
const inFlightByIp = new Map<string, number>();
let inFlightGlobal = 0;

const PUBLIC_ADMIN_ROUTES = new Set([
  'POST /admin/api/login',
  'POST /admin/api/logout',
  'GET /admin/api/session',
]);

/** Test/ops helper: forget every recorded failed login. */
export function resetLoginAttempts(): void {
  attempts.clear();
  globalAttempts = { count: 0, firstAt: 0 };
  inFlightByIp.clear();
  inFlightGlobal = 0;
}

/**
 * A4: `last_seen_at` is observability, not correctness, and the dashboard polls the
 * admin API every few seconds — writing on every request turned each poll into a
 * SQLite writer that competes with gateway log inserts. One write per window and
 * session is enough to keep the "last seen" column meaningful.
 */
export const SESSION_TOUCH_INTERVAL_MS = 30_000;
const sessionTouchTimes = new Map<string, number>();

export function touchSessionThrottled(ctx: AppContext, sessionId: string): void {
  const now = Date.now();
  const previous = sessionTouchTimes.get(sessionId);
  if (previous !== undefined && now - previous < SESSION_TOUCH_INTERVAL_MS) return;
  // A14: record the throttle only after a successful write. Recording it first meant a
  // throwing write (SQLITE_BUSY during a long import) suppressed the next 30 s of
  // touches, and because the guard does not catch, it also turned a successful
  // authentication into a 500. `last_seen_at` is observability, so a failure is logged
  // and the request continues.
  try {
    ctx.repo.touchSession(sessionId);
  } catch (error) {
    ctx.logger?.warn?.({ err: error, sessionId }, 'failed to refresh the session last_seen_at');
    return;
  }
  // Bound the map: sessions churn, and a stale entry only costs one extra write.
  if (sessionTouchTimes.size > 512) {
    for (const [id, at] of sessionTouchTimes) {
      if (now - at >= SESSION_TOUCH_INTERVAL_MS) sessionTouchTimes.delete(id);
    }
  }
  sessionTouchTimes.set(sessionId, now);
}

/** Test helper: forget the throttle so a fresh scenario writes immediately. */
export function resetSessionTouchThrottle(): void {
  sessionTouchTimes.clear();
}

function normalizeAdminPath(url: string): string {
  const withoutQuery = url.split('?')[0] ?? url;
  const withoutHash = withoutQuery.split('#')[0] ?? withoutQuery;
  if (withoutHash.length > 1 && withoutHash.endsWith('/')) return withoutHash.replace(/\/+$/, '');
  return withoutHash;
}

function isPublicAdminRoute(method: string, url: string): boolean {
  return PUBLIC_ADMIN_ROUTES.has(`${method.toUpperCase()} ${normalizeAdminPath(url)}`);
}

export interface RateLimitHit {
  retryAfterMs: number;
  /** Which bucket tripped: the caller's IP or the process-wide failure cap. */
  scope: 'ip' | 'global';
}

function windowHit(record: AttemptRecord | undefined, now: number, max: number): number | null {
  if (!record || record.count < max) return null;
  const elapsed = now - record.firstAt;
  if (elapsed > LOGIN_WINDOW_MS) return null;
  return LOGIN_WINDOW_MS - elapsed;
}

/** Per-IP guard first (dashboards), then the FEAT-08 global cap (distributed bots). */
export function checkLoginRateLimit(ip: string): RateLimitHit | null {
  const now = Date.now();
  const record = attempts.get(ip);
  if (record && now - record.firstAt > LOGIN_WINDOW_MS) {
    attempts.delete(ip);
  } else {
    const pending = inFlightByIp.get(ip) ?? 0;
    const effective = record
      ? { count: record.count + pending, firstAt: record.firstAt }
      : pending > 0
        ? { count: pending, firstAt: now }
        : undefined;
    const retryAfterMs = windowHit(effective, now, LOGIN_MAX_ATTEMPTS);
    if (retryAfterMs !== null) return { retryAfterMs, scope: 'ip' };
  }
  const globalRecord =
    globalAttempts.count > 0 || inFlightGlobal > 0
      ? {
          count: globalAttempts.count + inFlightGlobal,
          firstAt: globalAttempts.count > 0 ? globalAttempts.firstAt : now,
        }
      : undefined;
  const globalRetry = windowHit(globalRecord, now, LOGIN_GLOBAL_MAX_ATTEMPTS);
  if (globalRetry !== null) return { retryAfterMs: globalRetry, scope: 'global' };
  return null;
}

/**
 * Atomically checks both limits and reserves one in-flight slot before the caller
 * awaits scrypt. Without this reservation a burst reads the same stale failure count.
 */
export function reserveLoginAttempt(ip: string): RateLimitHit | null {
  pruneAttempts();
  const limited = checkLoginRateLimit(ip);
  if (limited) return limited;
  inFlightByIp.set(ip, (inFlightByIp.get(ip) ?? 0) + 1);
  inFlightGlobal += 1;
  return null;
}

/** Releases a reservation; failed verifications are then recorded as normal failures. */
export function finishLoginAttempt(ip: string, failed: boolean): void {
  const pending = inFlightByIp.get(ip) ?? 0;
  if (pending <= 1) inFlightByIp.delete(ip);
  else inFlightByIp.set(ip, pending - 1);
  inFlightGlobal = Math.max(0, inFlightGlobal - 1);
  if (failed) recordLoginFailure(ip);
}

export function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const record = attempts.get(ip);
  if (!record || now - record.firstAt > LOGIN_WINDOW_MS) {
    attempts.set(ip, { count: 1, firstAt: now });
  } else {
    record.count += 1;
  }
  if (now - globalAttempts.firstAt > LOGIN_WINDOW_MS) {
    globalAttempts = { count: 1, firstAt: now };
  } else {
    globalAttempts.count += 1;
  }
}

function pruneAttempts(): void {
  const now = Date.now();
  for (const [ip, record] of attempts) {
    if (now - record.firstAt > LOGIN_WINDOW_MS) attempts.delete(ip);
  }
  if (globalAttempts.count > 0 && now - globalAttempts.firstAt > LOGIN_WINDOW_MS) {
    globalAttempts = { count: 0, firstAt: 0 };
  }
}

/**
 * AD-21: CSRF defence in depth on top of `SameSite=Lax`. A mutation is rejected when
 * the browser says it is cross-site or when the `Origin` host differs from the host
 * the request was addressed to (an explicitly configured `PUBLIC_URL` wins, because
 * a TLS-terminating proxy may rewrite `Host`).
 *
 * A missing `Origin` (curl, the e2e suite, same-origin `fetch` without the header) is
 * allowed; this guard is a veto, never an authentication bypass.
 */
function isCrossSiteRequest(ctx: AppContext, request: FastifyRequest): boolean {
  const fetchSite = request.headers['sec-fetch-site'];
  const site = Array.isArray(fetchSite) ? fetchSite[0] : fetchSite;
  if (typeof site === 'string' && site.trim().toLowerCase() === 'cross-site') return true;

  const originHeader = request.headers.origin;
  const originValue = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (typeof originValue !== 'string' || originValue.length === 0) return false;

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originValue);
  } catch {
    // `Origin: null` (sandboxed frame, data: URL) and junk have no usable host.
    return true;
  }
  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') return true;
  return parsedOrigin.origin.toLowerCase() !== expectedOrigin(ctx, request);
}

function expectedOrigin(ctx: AppContext, request: FastifyRequest): string {
  const publicUrl = ctx.config.publicUrl;
  if (publicUrl) {
    try {
      const origin = new URL(publicUrl).origin.toLowerCase();
      if (origin !== 'null') return origin;
    } catch {
      /* fall back to the Host header */
    }
  }
  const hostHeader = request.headers.host;
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  if (typeof host !== 'string' || host.length === 0) return '';
  return `${request.protocol}://${host.toLowerCase()}`;
}

/** `onRequest` hook: rejects unauthenticated requests with `401 unauthorized`. */
export function createAuthGuard(ctx: AppContext) {
  return async function authGuard(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    if (request.method === 'OPTIONS' || isPublicAdminRoute(request.method, request.url)) {
      request.adminSession = null;
      return;
    }
    const resolved = resolveSession(ctx, request);
    if (!resolved) {
      request.adminSession = null;
      await reply.status(401).send({ error: { message: 'Authentication required', code: 'unauthorized' } });
      return;
    }
    request.adminSession = resolved.session;
    // Only session-authenticated mutations are gated: the public login/logout/session
    // routes returned above, so a legitimate cross-site login page keeps working.
    if (MUTATING_METHODS.has(request.method) && isCrossSiteRequest(ctx, request)) {
      audit(ctx, 'auth.csrf.rejected', null, `${request.method} ${normalizeAdminPath(request.url)}`, request);
      await reply.status(403).send({
        error: { message: 'Cross-site request rejected', code: 'cross_site_request' },
      });
      return;
    }
    touchSessionThrottled(ctx, resolved.session.id);
  };
}

export function registerAuthRoutes(scope: FastifyInstance, ctx: AppContext): void {
  scope.post('/login', ADMIN_ROUTE_LIMITS.credentials, async (request, reply) => {
    const ip = clientIp(request) ?? 'unknown';
    pruneAttempts();
    const limited = checkLoginRateLimit(ip);
    if (limited) {
      const seconds = Math.max(1, Math.ceil(limited.retryAfterMs / 1000));
      // FEAT-08: standard `Retry-After` plus the same value in the JSON envelope, so
      // both HTTP clients and the dashboard can back off correctly.
      reply.header('retry-after', String(seconds));
      await reply.status(429).send({
        error: {
          message: `Too many failed login attempts. Try again in ${seconds}s.`,
          code: 'too_many_attempts',
          retryAfter: seconds,
        },
      });
      return;
    }

    const body = jsonBody(request);
    const password = asString(body.password);
    if (!password) throw new HttpError(400, 'invalid_request', 'password is required');
    assertPasswordLength(password, 'password');

    const reservation = reserveLoginAttempt(ip);
    if (reservation) {
      const seconds = Math.max(1, Math.ceil(reservation.retryAfterMs / 1000));
      reply.header('retry-after', String(seconds));
      await reply.status(429).send({
        error: {
          message: `Too many failed login attempts. Try again in ${seconds}s.`,
          code: 'too_many_attempts',
          retryAfter: seconds,
        },
      });
      return;
    }
    let verified = false;
    try {
      verified = await verifyDashboardPasswordAsync(ctx, password);
    } catch (error) {
      finishLoginAttempt(ip, false);
      throw error;
    }
    if (!verified) {
      finishLoginAttempt(ip, true);
      audit(ctx, 'auth.login.failed', ip, `userAgent=${userAgent(request) ?? '-'}`, request);
      throw new HttpError(401, 'invalid_password', 'Invalid password');
    }
    finishLoginAttempt(ip, false);
    attempts.delete(ip);
    const session = createSession(ctx, request);
    setSessionCookie(ctx, request, reply, session.id, session.expiresAt);
    // A3: this route is public, so `request.adminSession` is null; pass the actor
    // explicitly or the audit row cannot be tied to the session it just created.
    audit(ctx, 'auth.login', session.id, null, request, `session:${session.id}`);
    return { ok: true, expiresAt: session.expiresAt, sessionId: session.id };
  });

  // B-11: logout is public and needs no body at all; a tiny route limit keeps an
  // unauthenticated caller from making Fastify buffer up to the global media limit.
  scope.post('/logout', ADMIN_ROUTE_LIMITS.logout, async (request, reply) => {
    const resolved = resolveSession(ctx, request);
    if (resolved) {
      ctx.repo.deleteSession(resolved.session.id);
      // B-11: the public route has no `adminSession`, so pass the revoked session id
      // explicitly (`session:<id>`) instead of falling back to the generic dashboard actor.
      audit(ctx, 'auth.logout', resolved.session.id, null, request, `session:${resolved.session.id}`);
    }
    clearSessionCookie(ctx, request, reply);
    return { ok: true };
  });

  // Never returns 401: the dashboard uses this to decide between /login and /dashboard.
  scope.get('/session', async (request) => {
    const resolved = resolveSession(ctx, request);
    const base = {
      version: ADMIN_VERSION,
      uptimeMs: Date.now() - ctx.startedAt,
      startedAt: ctx.startedAt,
    };
    if (!resolved) return { authenticated: false, ...base };
    touchSessionThrottled(ctx, resolved.session.id);
    return {
      authenticated: true,
      expiresAt: resolved.session.expiresAt,
      sessionId: resolved.session.id,
      ...base,
    };
  });
}
