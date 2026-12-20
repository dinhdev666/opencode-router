/**
 * B-11 (tiny public logout body limit + revoked-session audit attribution) and
 * B-12 (bounded User-Agent and audit target/detail at every admin choke point).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetLoginAttempts } from '../../src/admin/auth.js';
import { SESSION_COOKIE } from '../../src/admin/session.js';
import {
  ADMIN_LOGOUT_BODY_LIMIT,
  MAX_ADMIN_USER_AGENT_CHARS,
  MAX_AUDIT_DETAIL_CHARS,
  MAX_AUDIT_TARGET_CHARS,
  audit,
  boundUserAgent,
} from '../../src/admin/util.js';
import type { AppContext } from '../../src/core/context.js';
import { createAdminApp, type AdminTestApp } from '../support/admin-app.js';

let app: AdminTestApp;

beforeEach(async () => {
  resetLoginAttempts();
  app = await createAdminApp({ prefix: 'okr-b11-b12-', bodyLimit: 4 * 1024 * 1024 });
});

afterEach(async () => {
  await app.close();
});

describe('B-11 logout route', () => {
  it('rejects an oversized anonymous logout with 413 before parsing the body', async () => {
    const response = await app.request(
      'POST',
      '/admin/api/logout',
      JSON.stringify({ pad: 'x'.repeat(ADMIN_LOGOUT_BODY_LIMIT + 512) }),
      undefined,
      { 'content-type': 'application/json' },
    );
    expect(response.statusCode).toBe(413);
    expect(app.repo.listAudit(10).some((row) => row.action === 'auth.logout')).toBe(false);

    const small = await app.request('POST', '/admin/api/logout');
    expect(small.statusCode).toBe(200);
    expect(JSON.parse(small.body)).toEqual({ ok: true });
  });

  it('attributes the logout audit to the revoked session, deletes it and clears the cookie', async () => {
    const cookie = await app.login();
    const session = app.repo.listSessions()[0]!;
    const response = await app.request('POST', '/admin/api/logout', undefined, cookie);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true });

    expect(app.repo.getSession(session.id)).toBeNull();
    const cleared = response.cookies.find((entry) => entry.name === SESSION_COOKIE);
    expect(cleared).toBeDefined();
    expect(cleared?.value ?? '').toBe('');

    const logout = app.repo.listAudit(20).find((row) => row.action === 'auth.logout');
    expect(logout).toBeDefined();
    expect(logout?.actor).toBe(`session:${session.id}`);
    expect(logout?.target).toBe(session.id);
    expect(logout?.detail).toContain('ip=');
    expect(logout?.actor).not.toBe('dashboard');
  });
});

describe('B-12 bounded User-Agent and audit fields', () => {
  it('bounds the failed-login audit detail built from a 12k User-Agent', async () => {
    const huge = 'A'.repeat(12_000);
    const response = await app.request(
      'POST',
      '/admin/api/login',
      { password: 'wrong' },
      undefined,
      { 'user-agent': huge },
    );
    expect(response.statusCode).toBe(401);

    const failed = app.repo.listAudit(20).find((row) => row.action === 'auth.login.failed');
    expect(failed).toBeDefined();
    expect(failed!.detail).toContain(`userAgent=${'A'.repeat(MAX_ADMIN_USER_AGENT_CHARS)}`);
    expect(failed!.detail!.length).toBeLessThanOrEqual(MAX_AUDIT_DETAIL_CHARS);
    expect(failed!.detail).not.toContain('A'.repeat(MAX_ADMIN_USER_AGENT_CHARS + 1));
    expect(failed!.target!.length).toBeLessThanOrEqual(MAX_AUDIT_TARGET_CHARS);
  });

  it('stores only the bounded User-Agent on a new session', async () => {
    const huge = `Agent/1 ${'u'.repeat(12_000)}`;
    const response = await app.request(
      'POST',
      '/admin/api/login',
      { password: '123456' },
      undefined,
      { 'user-agent': huge },
    );
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as { sessionId: string };
    const stored = app.repo.getSession(body.sessionId);
    expect(stored?.userAgent).toBe(huge.slice(0, MAX_ADMIN_USER_AGENT_CHARS));
    expect(stored?.userAgent).toHaveLength(MAX_ADMIN_USER_AGENT_CHARS);
  });

  it('central audit() truncates and control-strips target/detail for every caller', () => {
    const calls: Array<[string, string, string | null, string | null]> = [];
    const ctx = {
      repo: {
        audit: (actor: string, action: string, target: string | null, detail: string | null) => {
          calls.push([actor, action, target, detail]);
        },
      },
    } as unknown as AppContext;

    audit(ctx, 'test.bounds', 'T'.repeat(5_000) + '\nforged', 'D'.repeat(5_000) + '\u0000\u001b');
    expect(calls).toHaveLength(1);
    const [actor, action, target, detail] = calls[0]!;
    expect(actor).toBe('dashboard');
    expect(action).toBe('test.bounds');
    expect(target).toHaveLength(MAX_AUDIT_TARGET_CHARS);
    expect(detail).toHaveLength(MAX_AUDIT_DETAIL_CHARS);
    expect(target).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(detail).not.toMatch(/[\u0000-\u001f\u007f]/);

    expect(boundUserAgent('x'.repeat(12_000))).toHaveLength(MAX_ADMIN_USER_AGENT_CHARS);
    expect(boundUserAgent('tab\there')).toBe('tab here');
    expect(boundUserAgent(42)).toBeNull();
  });
});
