/**
 * Dashboard session cookies.
 *
 * Cookie value: `<sid>.<expiresAt>.<sig>` where
 * `sig = hmacSign(ctx.db.secret, "<sid>.<expiresAt>")`.
 * A cookie is only accepted when the signature matches AND the `sessions` row
 * still exists and has not expired.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import type { SessionRow } from '../types.js';
import { hmacSign, safeEqual, uuid } from '../util/crypto.js';

export const SESSION_COOKIE = 'okr_session';

declare module 'fastify' {
  interface FastifyRequest {
    /** Populated by the admin auth guard for authenticated requests. */
    adminSession?: SessionRow | null;
  }
}

export interface SessionCookiePayload {
  sid: string;
  expiresAt: number;
  signature: string;
}

export interface ResolvedSession {
  session: SessionRow;
  payload: SessionCookiePayload;
}

export interface AdminCookieOptions {
  httpOnly: boolean;
  sameSite: 'lax';
  path: string;
  maxAge: number;
  secure: boolean;
}

export function signSession(secret: string, sid: string, expiresAt: number): string {
  return hmacSign(secret, `${sid}.${expiresAt}`);
}

export function buildSessionCookie(secret: string, sid: string, expiresAt: number): string {
  return `${sid}.${expiresAt}.${signSession(secret, sid, expiresAt)}`;
}

export function parseSessionCookie(value: string | undefined | null): SessionCookiePayload | null {
  if (!value) return null;
  const parts = value.split('.');
  if (parts.length !== 3) return null;
  const [sid, expiresRaw, signature] = parts as [string, string, string];
  if (!sid || !signature) return null;
  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt)) return null;
  return { sid, expiresAt, signature };
}

/**
 * AD-09: `x-forwarded-proto` is attacker controlled unless `TRUST_PROXY` says a
 * proxy sits in front (and strips/sets it). Without that opt-in the header must
 * not influence the `Secure` cookie attribute.
 */
export function trustProxyEnabled(ctx?: AppContext): boolean {
  const trust = ctx?.config.trustProxy;
  if (trust === true) return true;
  if (typeof trust === 'string') return trust.trim().length > 0;
  if (Array.isArray(trust)) return trust.length > 0;
  return false;
}

export function isSecureRequest(request: FastifyRequest, ctx?: AppContext): boolean {
  if (request.protocol === 'https') return true;
  if (trustProxyEnabled(ctx)) {
    const forwarded = request.headers['x-forwarded-proto'];
    const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
    if (typeof value === 'string' && value.split(',')[0]?.trim().toLowerCase() === 'https') return true;
  }
  // A deployment that advertises an https PUBLIC_URL is served over TLS even when
  // the socket is plain http (TLS terminated in front), so never drop `Secure`.
  return ctx?.config.publicUrl?.startsWith('https://') ?? false;
}

export function sessionCookieOptions(ctx: AppContext, request: FastifyRequest, maxAgeSeconds?: number): AdminCookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeSeconds ?? Math.floor(ctx.config.sessionTtlMs / 1000),
    secure: isSecureRequest(request, ctx),
  };
}

export function setSessionCookie(
  ctx: AppContext,
  request: FastifyRequest,
  reply: FastifyReply,
  sid: string,
  expiresAt: number,
): void {
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  reply.setCookie(SESSION_COOKIE, buildSessionCookie(ctx.db.secret, sid, expiresAt), sessionCookieOptions(ctx, request, maxAge));
}

export function clearSessionCookie(ctx: AppContext, request: FastifyRequest, reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    secure: isSecureRequest(request, ctx),
  });
}

export function createSession(ctx: AppContext, request: FastifyRequest): SessionRow {
  return ctx.repo.createSession({
    id: uuid(),
    ttlMs: ctx.config.sessionTtlMs,
    clientIp: request.ip ?? null,
    userAgent: typeof request.headers['user-agent'] === 'string' ? request.headers['user-agent'] : null,
  });
}

/** Verifies signature + expiry + DB row. Returns null for anything invalid. */
export function resolveSession(ctx: AppContext, request: FastifyRequest): ResolvedSession | null {
  const raw = request.cookies?.[SESSION_COOKIE];
  const payload = parseSessionCookie(raw);
  if (!payload) return null;
  if (payload.expiresAt <= Date.now()) return null;
  const expected = signSession(ctx.db.secret, payload.sid, payload.expiresAt);
  if (!safeEqual(expected, payload.signature)) return null;
  const session = ctx.repo.getSession(payload.sid);
  if (!session) return null;
  if (session.expiresAt <= Date.now()) {
    ctx.repo.deleteSession(session.id);
    return null;
  }
  return { session, payload };
}
