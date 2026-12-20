import type { FastifyRequest } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SESSION_TOUCH_INTERVAL_MS,
  resetSessionTouchThrottle,
  touchSessionThrottled,
} from '../../src/admin/auth.js';
import {
  SESSION_COOKIE,
  buildSessionCookie,
  isSecureRequest,
  parseSessionCookie,
  resolveSession,
  sessionCookieOptions,
  signSession,
  trustProxyEnabled,
} from '../../src/admin/session.js';
import type { AppContext } from '../../src/core/context.js';
import type { SessionRow } from '../../src/types.js';
import { testConfig } from '../helpers.js';

const SECRET = 'unit-test-secret';

function row(id: string, expiresAt = Date.now() + 60_000): SessionRow {
  const now = Date.now();
  return { id, createdAt: now, expiresAt, lastSeenAt: now, clientIp: null, userAgent: null };
}

function contextWith(session: SessionRow | null): { ctx: AppContext; deleted: string[] } {
  const deleted: string[] = [];
  const ctx = {
    config: testConfig('/tmp/okr-session-test'),
    db: { secret: SECRET },
    repo: {
      getSession: (id: string) => (session && session.id === id ? session : null),
      deleteSession: (id: string) => {
        deleted.push(id);
      },
    },
  } as unknown as AppContext;
  return { ctx, deleted };
}

function requestWith(cookie?: string): FastifyRequest {
  return { cookies: cookie === undefined ? {} : { [SESSION_COOKIE]: cookie } } as unknown as FastifyRequest;
}

describe('session cookie format', () => {
  it('round-trips sid, expiry and signature', () => {
    const expiresAt = Date.now() + 60_000;
    const cookie = buildSessionCookie(SECRET, 'sid-1', expiresAt);
    const parsed = parseSessionCookie(cookie);
    expect(parsed).toEqual({ sid: 'sid-1', expiresAt, signature: signSession(SECRET, 'sid-1', expiresAt) });
    expect(cookie.split('.')).toHaveLength(3);
  });

  it('rejects malformed cookie values', () => {
    expect(parseSessionCookie(undefined)).toBeNull();
    expect(parseSessionCookie(null)).toBeNull();
    expect(parseSessionCookie('')).toBeNull();
    expect(parseSessionCookie('sid-only')).toBeNull();
    expect(parseSessionCookie('sid.1.2.3')).toBeNull();
    expect(parseSessionCookie('sid.not-a-number.sig')).toBeNull();
    expect(parseSessionCookie('.123.sig')).toBeNull();
    expect(parseSessionCookie('sid.123.')).toBeNull();
  });

  it('changes the signature when the payload is tampered with', () => {
    const expiresAt = Date.now() + 60_000;
    const original = signSession(SECRET, 'sid-1', expiresAt);
    expect(signSession(SECRET, 'sid-1', expiresAt + 1)).not.toBe(original);
    expect(signSession(SECRET, 'sid-2', expiresAt)).not.toBe(original);
    expect(signSession('other-secret', 'sid-1', expiresAt)).not.toBe(original);
  });
});

describe('resolveSession', () => {
  it('accepts a valid signature + live row', () => {
    const session = row('sid-1');
    const { ctx } = contextWith(session);
    const cookie = buildSessionCookie(SECRET, session.id, session.expiresAt);
    const resolved = resolveSession(ctx, requestWith(cookie));
    expect(resolved?.session.id).toBe('sid-1');
    expect(resolved?.payload.sid).toBe('sid-1');
  });

  it('rejects a tampered signature', () => {
    const session = row('sid-1');
    const { ctx } = contextWith(session);
    const payload = parseSessionCookie(buildSessionCookie(SECRET, session.id, session.expiresAt))!;
    const tampered = `${payload.sid}.${payload.expiresAt}.${'0'.repeat(payload.signature.length)}`;
    expect(resolveSession(ctx, requestWith(tampered))).toBeNull();
  });

  it('rejects an already-expired cookie without touching the DB', () => {
    const session = row('sid-1', Date.now() - 1);
    const { ctx, deleted } = contextWith(session);
    const cookie = buildSessionCookie(SECRET, session.id, session.expiresAt);
    expect(resolveSession(ctx, requestWith(cookie))).toBeNull();
    expect(deleted).toEqual([]);
  });

  it('rejects unknown sessions and drops DB-expired rows', () => {
    const unknown = contextWith(null);
    const cookie = buildSessionCookie(SECRET, 'missing', Date.now() + 60_000);
    expect(resolveSession(unknown.ctx, requestWith(cookie))).toBeNull();

    const expired = row('sid-2', Date.now() - 1);
    const { ctx, deleted } = contextWith(expired);
    // The cookie itself is still "live"; the DB row is what has expired.
    const liveCookie = buildSessionCookie(SECRET, 'sid-2', Date.now() + 60_000);
    expect(resolveSession(ctx, requestWith(liveCookie))).toBeNull();
    expect(deleted).toEqual(['sid-2']);
  });

  it('rejects a request with no cookie at all', () => {
    const { ctx } = contextWith(row('sid-1'));
    expect(resolveSession(ctx, requestWith())).toBeNull();
  });
});

describe('isSecureRequest (AD-09) and trustProxy', () => {
  function request(protocol: string, headers: Record<string, string> = {}): FastifyRequest {
    return { protocol, headers } as unknown as FastifyRequest;
  }

  function ctxWith(patch: { trustProxy?: boolean | string | string[]; publicUrl?: string | null }): AppContext {
    return { config: { ...testConfig('/tmp/okr-session-secure'), ...patch } } as unknown as AppContext;
  }

  it('trusts the socket protocol unconditionally', () => {
    expect(isSecureRequest(request('https'))).toBe(true);
    expect(isSecureRequest(request('http'))).toBe(false);
  });

  it('ignores x-forwarded-proto unless TRUST_PROXY is enabled', () => {
    const untrusted = ctxWith({ trustProxy: false });
    expect(isSecureRequest(request('http', { 'x-forwarded-proto': 'https' }), untrusted)).toBe(false);
    expect(isSecureRequest(request('http', { 'x-forwarded-proto': 'https' }))).toBe(false);

    // Fastify resolves request.protocol through the configured trustProxy list; this
    // helper must not independently trust a raw header when a trust list is configured.
    const trustedList = ctxWith({ trustProxy: ['10.0.0.1'] });
    expect(isSecureRequest(request('http', { 'x-forwarded-proto': 'https' }), trustedList)).toBe(false);
    expect(isSecureRequest(request('https'), trustedList)).toBe(true);
  });

  it('honours an https PUBLIC_URL as a TLS-terminating deployment', () => {
    expect(isSecureRequest(request('http'), ctxWith({ publicUrl: 'https://router.example.com' }))).toBe(true);
    expect(isSecureRequest(request('http'), ctxWith({ publicUrl: 'http://router.example.com' }))).toBe(false);
  });

  it('treats only a configured trustProxy value as enabled', () => {
    expect(trustProxyEnabled(undefined)).toBe(false);
    expect(trustProxyEnabled(ctxWith({ trustProxy: false }))).toBe(false);
    expect(trustProxyEnabled(ctxWith({ trustProxy: true }))).toBe(true);
    expect(trustProxyEnabled(ctxWith({ trustProxy: '1' }))).toBe(true);
    expect(trustProxyEnabled(ctxWith({ trustProxy: '' }))).toBe(false);
    expect(trustProxyEnabled(ctxWith({ trustProxy: [] }))).toBe(false);
    expect(trustProxyEnabled(ctxWith({ trustProxy: ['10.0.0.1'] }))).toBe(true);
  });

  it('sets the Secure cookie attribute from the same check', () => {
    const trusted = ctxWith({ trustProxy: true });
    expect(sessionCookieOptions(trusted, request('https')).secure).toBe(true);
    const untrusted = ctxWith({ trustProxy: false });
    expect(sessionCookieOptions(untrusted, request('http', { 'x-forwarded-proto': 'https' })).secure).toBe(false);
    expect(sessionCookieOptions(untrusted, request('https')).secure).toBe(true);
  });
});

describe('session touch throttle (A4)', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetSessionTouchThrottle();
  });

  it('writes last_seen_at at most once per SESSION_TOUCH_INTERVAL_MS and advances after the window', () => {
    vi.useFakeTimers();
    resetSessionTouchThrottle();
    const touched: string[] = [];
    const ctx = {
      repo: {
        touchSession: (id: string) => {
          touched.push(id);
        },
      },
    } as unknown as AppContext;

    touchSessionThrottled(ctx, 'sid-1');
    // A second authenticated request inside the window must not write the DB.
    touchSessionThrottled(ctx, 'sid-1');
    expect(touched).toEqual(['sid-1']);

    // Just before the window closes the throttle still holds.
    vi.advanceTimersByTime(SESSION_TOUCH_INTERVAL_MS - 1);
    touchSessionThrottled(ctx, 'sid-1');
    expect(touched).toHaveLength(1);

    // Past the window the next request advances `last_seen_at` again.
    vi.advanceTimersByTime(1);
    touchSessionThrottled(ctx, 'sid-1');
    expect(touched).toEqual(['sid-1', 'sid-1']);

    // The throttle is per session, not global.
    touchSessionThrottled(ctx, 'sid-2');
    expect(touched).toEqual(['sid-1', 'sid-1', 'sid-2']);
  });
});
