import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../../src/core/context.js';
import { EventBus } from '../../src/core/events.js';
import { authenticate, extractApiKey, resetApiKeyTouchThrottle } from '../../src/gateway/auth.js';
import { forwardHeaders } from '../../src/gateway/forward-headers.js';
import { createTestDb, type TestDb } from '../helpers.js';
import { buildGatewayApp } from '../support/gateway-app.js';

describe('extractApiKey (GW-13)', () => {
  it('accepts Bearer tokens', () => {
    expect(extractApiKey({ authorization: 'Bearer okr-abc' })).toBe('okr-abc');
    expect(extractApiKey({ authorization: 'bearer   okr-abc  ' })).toBe('okr-abc');
    expect(extractApiKey({ authorization: 'BEARER okr-abc' })).toBe('okr-abc');
  });

  it('rejects every non-Bearer Authorization scheme', () => {
    expect(extractApiKey({ authorization: 'Basic b2tyLWF respons' })).toBeNull();
    expect(extractApiKey({ authorization: 'Digest username="x"' })).toBeNull();
    expect(extractApiKey({ authorization: 'okr-abc' })).toBeNull();
    expect(extractApiKey({ authorization: 'Bearer' })).toBeNull();
    expect(extractApiKey({ authorization: 'Bearer ' })).toBeNull();
  });

  it('still falls back to x-api-key', () => {
    expect(extractApiKey({ 'x-api-key': ' okr-xyz ' })).toBe('okr-xyz');
    expect(extractApiKey({ 'x-api-key': ['okr-first', 'okr-second'] })).toBe('okr-first');
    // A non-Bearer Authorization must not hide a valid x-api-key.
    expect(extractApiKey({ authorization: 'Basic b2ty', 'x-api-key': 'okr-xyz' })).toBe('okr-xyz');
  });

  it('returns null when nothing is present', () => {
    expect(extractApiKey({})).toBeNull();
    expect(extractApiKey({ authorization: '   ', 'x-api-key': '' })).toBeNull();
  });
});

describe('api key touch throttle (G19)', () => {
  let db: TestDb | null = null;

  afterEach(() => {
    resetApiKeyTouchThrottle();
    db?.cleanup();
    db = null;
  });

  it('G19: touches last_used_at/request_count at most once per 30 s per key', () => {
    db = createTestDb('okr-g19-');
    const created = db.repo.createApiKey('throttled');
    const ctx = { repo: db.repo, logger: console } as unknown as AppContext;
    // The throttle is process-wide, so start from a clean map even after earlier files.
    resetApiKeyTouchThrottle();

    authenticate(ctx, { authorization: `Bearer ${created.plaintext}` });
    authenticate(ctx, { authorization: `Bearer ${created.plaintext}` });
    expect(db.repo.getApiKey(created.row.id)?.requestCount).toBe(1);

    // After the window elapses (simulated by resetting the throttle) the next request
    // writes again.
    resetApiKeyTouchThrottle();
    authenticate(ctx, { authorization: `Bearer ${created.plaintext}` });
    expect(db.repo.getApiKey(created.row.id)?.requestCount).toBe(2);
  });
});

describe('forwardHeaders (GW-07)', () => {
  it('forwards the Anthropic version and browser-access opt-in', () => {
    const out = forwardHeaders({
      'anthropic-version': '2025-01-01',
      'anthropic-dangerous-direct-browser-access': 'true',
      'anthropic-beta': 'prompt-caching-2024-07-31',
    });
    expect(out['anthropic-version']).toBe('2025-01-01');
    expect(out['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(out['anthropic-beta']).toBe('prompt-caching-2024-07-31');
  });

  it('never forwards credentials or hop-by-hop headers', () => {
    const out = forwardHeaders({
      authorization: 'Bearer okr-secret',
      'x-api-key': 'okr-secret',
      cookie: 'session=abc',
      host: 'router.example',
      'content-length': '12',
      connection: 'keep-alive',
      accept: 'text/event-stream',
      'x-stainless-lang': 'js',
    });
    expect(out.authorization).toBeUndefined();
    expect(out['x-api-key']).toBeUndefined();
    expect(out.cookie).toBeUndefined();
    expect(out.host).toBeUndefined();
    expect(out['content-length']).toBeUndefined();
    expect(out.connection).toBeUndefined();
    expect(out.accept).toBe('text/event-stream');
    expect(out['x-stainless-lang']).toBe('js');
  });

  it('only defaults accept for non-streaming calls', () => {
    expect(forwardHeaders({}, { acceptJson: true }).accept).toBe('application/json');
    // Streaming leaves `accept` to `upstreamFetch` (GW-06) so the SSE default applies.
    expect(forwardHeaders({}, { acceptJson: false }).accept).toBeUndefined();
    expect(forwardHeaders({ accept: 'application/x-custom' }, { acceptJson: true }).accept).toBe(
      'application/x-custom',
    );
  });

  it('does not let a bare wildcard accept shadow the surface default (GW-06)', () => {
    expect(forwardHeaders({ accept: '*/*' }, { acceptJson: false }).accept).toBeUndefined();
    expect(forwardHeaders({ accept: '*/*' }, { acceptJson: true }).accept).toBe('application/json');
    expect(forwardHeaders({ accept: 'text/event-stream' }, { acceptJson: true }).accept).toBe(
      'text/event-stream',
    );
  });
});

describe('B-16 gateway pre-auth internal errors', () => {
  it('masks a throwing repository as a 500 api_error, not a 401 with the raw runtime message', async () => {
    const db = createTestDb('okr-preauth-b16-');
    const events = new EventBus();
    let starts = 0;
    let ends = 0;
    events.onRequestStart(() => {
      starts += 1;
    });
    events.onRequestEnd(() => {
      ends += 1;
    });
    const { app, origin } = await buildGatewayApp({ db, events });
    try {
      db.repo.hasActiveApiKey = () => {
        throw new Error('SQLITE_BUSY: database is locked at /data/secret.db');
      };
      const response = await fetch(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer okr-whatever' },
        body: JSON.stringify({ model: 'test/model', messages: [{ role: 'user', content: 'ping' }] }),
      });
      expect(response.status).toBe(500);
      const body = (await response.json()) as {
        error: { message: string; type: string; code: string };
      };
      expect(body.error.message).toBe('Internal server error.');
      expect(body.error.type).toBe('api_error');
      expect(body.error.code).toBe('internal_error');
      expect(JSON.stringify(body)).not.toContain('SQLITE');
      expect(JSON.stringify(body)).not.toContain('secret.db');

      // Exactly one request_logs row and one start/end event pair, both masked.
      const { rows, total } = db.repo.listLogs({ limit: 10 });
      expect(total).toBe(1);
      expect(rows[0]).toMatchObject({
        status: 500,
        ok: false,
        errorCode: 'internal_error',
        errorMessage: 'Internal server error.',
      });
      expect(JSON.stringify(rows[0])).not.toContain('SQLITE');
      expect(starts).toBe(1);
      expect(ends).toBe(1);
    } finally {
      await app.close();
      db.cleanup();
    }
  });
});
