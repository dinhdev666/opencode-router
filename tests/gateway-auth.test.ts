import { describe, expect, it } from 'vitest';
import { extractApiKey } from '../src/gateway/auth.js';
import { forwardHeaders } from '../src/gateway/forward-headers.js';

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
