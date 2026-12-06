import { describe, expect, it } from 'vitest';
import {
  bodyReadFailureStatus,
  forwardedResponseHeaders,
  retryAfterMs,
  retryAfterSeconds,
  rewriteSseFrame,
  sanitizeHeaderValue,
  smallestCooldownUntil,
  stripTopLevelXOpencode,
  stripXOpencode,
} from '../src/gateway/proxy.js';
import { provider } from './helpers.js';

describe('stripXOpencode', () => {
  it('removes a top-level x_opencode key into a new object', () => {
    const input = { id: 'x', x_opencode: { session_id: 's' }, choices: [] };
    const out = stripXOpencode(input) as Record<string, unknown>;
    expect('x_opencode' in out).toBe(false);
    expect(out.id).toBe('x');
    expect(out.choices).toEqual([]);
    expect(out).not.toBe(input);
    expect(input.x_opencode).toEqual({ session_id: 's' });
  });

  it('removes x_opencode nested in the response/message wrappers', () => {
    const input = {
      response: { id: 'r', x_opencode: { a: 1 } },
      message: { id: 'm', x_opencode: 1 },
    };
    const out = stripXOpencode(input) as Record<string, Record<string, unknown>>;
    expect('x_opencode' in out.response!).toBe(false);
    expect('x_opencode' in out.message!).toBe(false);
    expect(out.response!.id).toBe('r');
  });

  it('returns the same reference when there is nothing to strip', () => {
    const object = { id: 'x' };
    expect(stripXOpencode(object)).toBe(object);
    const array = [1, 2];
    expect(stripXOpencode(array)).toBe(array);
    expect(stripXOpencode(null)).toBeNull();
    expect(stripXOpencode('x_opencode')).toBe('x_opencode');
    expect(stripXOpencode(7)).toBe(7);
  });
});

describe('stripTopLevelXOpencode', () => {
  it('returns the identical Buffer when nothing needs stripping', () => {
    const buffer = Buffer.from('{"id":"x","choices":[]}');
    expect(stripTopLevelXOpencode(buffer)).toBe(buffer);
  });

  it('strips x_opencode from a JSON buffer', () => {
    const buffer = Buffer.from(JSON.stringify({ id: 'x', x_opencode: { session_id: 's' } }));
    const out = stripTopLevelXOpencode(buffer);
    expect(out).not.toBe(buffer);
    expect(JSON.parse(out.toString('utf8'))).toEqual({ id: 'x' });
  });

  it('keeps non-JSON bytes that merely mention x_opencode', () => {
    const buffer = Buffer.from('data: x_opencode but not json');
    expect(stripTopLevelXOpencode(buffer)).toBe(buffer);
  });
});

describe('rewriteSseFrame', () => {
  it('returns the frame unchanged when it has no x_opencode', () => {
    const frame = 'data: {"id":"x","choices":[]}';
    expect(rewriteSseFrame(frame)).toBe(frame);
  });

  it('rewrites the data line only', () => {
    const frame = 'event: message\ndata: {"id":"x","x_opencode":{"session_id":"s"}}';
    const out = rewriteSseFrame(frame);
    expect(out).not.toBe(frame);
    expect(out.split('\n')[0]).toBe('event: message');
    expect(out).not.toContain('x_opencode');
    const data = out.split('\n').find((line) => line.startsWith('data:'))!;
    expect(JSON.parse(data.slice(5).trim())).toEqual({ id: 'x' });
  });

  it('leaves frames without a JSON data line alone', () => {
    const comment = ': x_opencode comment\n\n';
    expect(rewriteSseFrame(comment)).toBe(comment);
    const broken = 'data: {"x_opencode":';
    expect(rewriteSseFrame(broken)).toBe(broken);
  });
});

describe('retryAfterMs', () => {
  it('parses delta seconds', () => {
    expect(retryAfterMs('2')).toBe(2000);
    expect(retryAfterMs(' 30 ')).toBe(30_000);
    expect(retryAfterMs('0')).toBe(0);
  });

  it('parses an HTTP date relative to now', () => {
    const now = 1_700_000_000_000;
    const at = new Date(now + 5000).toUTCString();
    expect(retryAfterMs(at, now)).toBe(5000);
    expect(retryAfterMs(new Date(now - 5000).toUTCString(), now)).toBe(0);
  });

  it('returns null for missing or junk values', () => {
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs('')).toBeNull();
    expect(retryAfterMs('soon')).toBeNull();
  });
});

describe('bodyReadFailureStatus (GW-03)', () => {
  it('maps a failed body read on a 2xx upstream answer to 502', () => {
    expect(bodyReadFailureStatus(200, false)).toBe(502);
    expect(bodyReadFailureStatus(204, false)).toBe(502);
    expect(bodyReadFailureStatus(301, false)).toBe(502);
  });

  it('keeps an upstream error status', () => {
    expect(bodyReadFailureStatus(400, false)).toBe(400);
    expect(bodyReadFailureStatus(502, false)).toBe(502);
  });

  it('keeps 504 for a timeout', () => {
    expect(bodyReadFailureStatus(200, true)).toBe(504);
    expect(bodyReadFailureStatus(500, true)).toBe(504);
  });
});

describe('sanitizeHeaderValue (GW-10)', () => {
  it('strips control characters and CRLF injection', () => {
    expect(sanitizeHeaderValue('provider\r\nx-injected: 1')).toBe('providerx-injected: 1');
    expect(sanitizeHeaderValue('a\u0000b\u0007c')).toBe('abc');
    expect(sanitizeHeaderValue('plain name-1')).toBe('plain name-1');
  });

  it('drops characters Node rejects outside Latin-1', () => {
    expect(sanitizeHeaderValue('日本語 provider')).toBe(' provider');
  });
});

describe('forwardedResponseHeaders (GW-09)', () => {
  it('forwards backoff / rate-limit / request-id headers', () => {
    const upstream = new Headers({
      'retry-after': '2',
      'x-ratelimit-remaining': '0',
      'anthropic-ratelimit-tokens-remaining': '7',
      'x-request-id': 'req_1',
      'openai-processing-ms': '12',
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'set-cookie': 'a=b',
    });
    const out = forwardedResponseHeaders(upstream, { 'content-type': 'application/json' });
    expect(out['retry-after']).toBe('2');
    expect(out['x-ratelimit-remaining']).toBe('0');
    expect(out['anthropic-ratelimit-tokens-remaining']).toBe('7');
    expect(out['x-request-id']).toBe('req_1');
    expect(out['openai-processing-ms']).toBe('12');
    expect(out['content-encoding']).toBeUndefined();
    expect(out['set-cookie']).toBeUndefined();
  });

  it('lets router overrides win', () => {
    const upstream = new Headers({ 'x-request-id': 'upstream', 'content-type': 'text/plain' });
    const out = forwardedResponseHeaders(upstream, {
      'x-request-id': 'router',
      'content-type': 'application/json',
      'content-length': '5',
    });
    expect(out['x-request-id']).toBe('router');
    expect(out['content-type']).toBe('application/json');
    expect(out['content-length']).toBe('5');
  });
});

describe('FEAT-06 cooldown helpers', () => {
  it('finds the smallest active cooldown among enabled providers', () => {
    const now = 1_000_000;
    const providers = [
      provider('a', { cooldownUntil: now + 5_000 }),
      provider('b', { cooldownUntil: now + 2_000 }),
      provider('c', { cooldownUntil: now - 1_000 }),
      provider('d', { cooldownUntil: null }),
      provider('e', { cooldownUntil: now + 1_000, enabled: false }),
    ];
    expect(smallestCooldownUntil(providers, now)).toBe(now + 2_000);
    expect(smallestCooldownUntil(providers.slice(2), now)).toBeNull();
    expect(smallestCooldownUntil([], now)).toBeNull();
  });

  it('converts a cooldown deadline to whole Retry-After seconds', () => {
    const now = 1_000_000;
    expect(retryAfterSeconds(now + 2_400, now)).toBe(3);
    expect(retryAfterSeconds(now + 1, now)).toBe(1);
    expect(retryAfterSeconds(now - 500, now)).toBe(1);
    expect(retryAfterSeconds(null, now)).toBe(1);
  });
});
