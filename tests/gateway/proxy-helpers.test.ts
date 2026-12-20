import { describe, expect, it } from 'vitest';
import {
  MAX_RETRY_AFTER_MS,
  MAX_UPSTREAM_RESPONSE_BYTES,
  bodyReadFailureStatus,
  forwardedResponseHeaders,
  parseRetryAfter,
  parseUpstreamResponseMaxBytes,
  preBodyWriteFailureStatus,
  retryAfterSeconds,
  sanitizeHeaderValue,
  smallestCooldownUntil,
} from '../../src/gateway/proxy.js';
import {
  nextBoundary,
  rewriteSseFrame,
  stripTopLevelXOpencode,
  stripXOpencode,
} from '../../src/gateway/payload-rewrite.js';
import { provider } from '../helpers.js';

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

/**
 * `retryAfterMs` was a thin production wrapper around `parseRetryAfter` with no caller, so
 * it was removed (O03). The cases below still exercise the same decoding through the real
 * helper it delegated to.
 */
const retryAfterMs = (value: string | null, now = Date.now()): number | null => {
  const parsed = parseRetryAfter(value, now);
  return parsed === null ? null : parsed.ms;
};

describe('retryAfterMs (via parseRetryAfter)', () => {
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

  it('A-01: clamps numeric and HTTP-date values above the one-hour cap', () => {
    expect(MAX_RETRY_AFTER_MS).toBe(3_600_000);
    expect(retryAfterMs('31536000')).toBe(MAX_RETRY_AFTER_MS);
    expect(retryAfterMs('9'.repeat(400))).toBe(MAX_RETRY_AFTER_MS);
    const now = 1_700_000_000_000;
    const farFuture = new Date(now + 10 * 365 * 24 * 3600 * 1000).toUTCString();
    expect(retryAfterMs(farFuture, now)).toBe(MAX_RETRY_AFTER_MS);
    // Exactly at the cap is not clamped; below it is untouched.
    expect(retryAfterMs('3600')).toBe(3_600_000);
    expect(retryAfterMs('3599')).toBe(3_599_000);
  });

  it('A-01: reports whether the parsed value was capped', () => {
    expect(parseRetryAfter('31536000')).toMatchObject({ ms: MAX_RETRY_AFTER_MS, capped: true });
    expect(parseRetryAfter('2')).toMatchObject({ ms: 2_000, capped: false });
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe('A-06 upstream_response_max_bytes parsing', () => {
  it('A-06: accepts 0 and the 1 KiB..1 GiB range, ignoring everything else', () => {
    expect(parseUpstreamResponseMaxBytes(null)).toBe(0);
    expect(parseUpstreamResponseMaxBytes(undefined)).toBe(0);
    expect(parseUpstreamResponseMaxBytes('0')).toBe(0);
    expect(parseUpstreamResponseMaxBytes('1024')).toBe(1_024);
    expect(parseUpstreamResponseMaxBytes(String(MAX_UPSTREAM_RESPONSE_BYTES))).toBe(MAX_UPSTREAM_RESPONSE_BYTES);
    expect(parseUpstreamResponseMaxBytes('1023')).toBe(0);
    expect(parseUpstreamResponseMaxBytes(String(MAX_UPSTREAM_RESPONSE_BYTES + 1))).toBe(0);
    expect(parseUpstreamResponseMaxBytes('abc')).toBe(0);
    expect(parseUpstreamResponseMaxBytes('-5')).toBe(0);
  });
});

describe('A-07 SSE frame boundaries', () => {
  it('A-07: recognises every supported terminator shape', () => {
    const terminators: Array<[string, number]> = [
      ['\n\n', 2],
      ['\r\n\r\n', 4],
      ['\r\n\n', 3],
      ['\n\r\n', 3],
      ['\r\r', 2],
    ];
    for (const [terminator, length] of terminators) {
      const buffer = Buffer.from(`data: {"a":1}${terminator}rest`);
      const boundary = nextBoundary(buffer);
      expect(boundary, JSON.stringify(terminator)).not.toBeNull();
      expect(boundary!.length).toBe(length);
      expect(buffer.subarray(boundary!.index, boundary!.index + length).toString('utf8')).toBe(terminator);
    }
    expect(nextBoundary(Buffer.from('data: {"a":1}'))).toBeNull();
  });

  it('A-07: strips x_opencode from a frame with two data lines and rewrites one canonical line', () => {
    const frame = 'data: {"id":"x",\ndata: "x_opencode":{"session_id":"s"}}';
    const out = rewriteSseFrame(frame);
    expect(out).not.toBe(frame);
    expect(out).not.toContain('x_opencode');
    expect(out.split('\n')).toHaveLength(1);
    expect(JSON.parse(out.slice(5).trim())).toEqual({ id: 'x' });
  });

  it('A-07: leaves a frame without x_opencode byte-identical', () => {
    const frame = 'event: message\ndata: {"id":"x","choices":[{"delta":"日本語"}]}';
    expect(rewriteSseFrame(frame)).toBe(frame);
    expect(rewriteSseFrame('data: {"x_opencode"')).toBe('data: {"x_opencode"');
  });

  it('G2: strips x_opencode from a bare-CR multi-line frame', () => {
    // `nextBoundary` accepts `\r\r` as a frame terminator, so a provider that uses
    // bare CR line endings reaches `rewriteSseFrame` as a CR-separated multi-line
    // frame. Detection must split on CR too, or the payload never parses and the
    // provider-internal `x_opencode` key is forwarded to the client verbatim.
    const frame = 'data: {"id":"x",\rdata: "x_opencode":{"session_id":"s"}}';
    const out = rewriteSseFrame(frame);
    expect(out).not.toBe(frame);
    expect(out).not.toContain('x_opencode');
    expect(out.split('\n')).toHaveLength(1);
    expect(JSON.parse(out.slice(5).trim())).toEqual({ id: 'x' });
  });

  it('G2: leaves a bare-CR frame without x_opencode untouched byte-for-byte', () => {
    const frame = 'event: message\rdata: {"id":"x","choices":[{"delta":"日本語"}]}';
    expect(rewriteSseFrame(frame)).toBe(frame);
    // A CR-only frame that merely mentions the key but is not JSON stays intact too.
    const broken = 'data: {"x_opencode"\rdata: rest}';
    expect(rewriteSseFrame(broken)).toBe(broken);
  });

  it('B-09: recognises a BOM-prefixed data line and preserves the BOM when rewriting', () => {
    const frame = '\uFEFFdata: {"id":"x","x_opencode":{"session_id":"s"}}';
    const out = rewriteSseFrame(frame);
    expect(out.startsWith('\uFEFF')).toBe(true);
    expect(out).not.toContain('x_opencode');
    expect(JSON.parse(out.slice(6).trim())).toEqual({ id: 'x' });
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

describe('preBodyWriteFailureStatus (G17)', () => {
  it('G17: maps a pre-body write failure on a 2xx upstream to 502', () => {
    expect(preBodyWriteFailureStatus(200)).toBe(502);
    expect(preBodyWriteFailureStatus(204)).toBe(502);
    expect(preBodyWriteFailureStatus(301)).toBe(502);
  });

  it('G17: keeps an upstream status that is already an error', () => {
    expect(preBodyWriteFailureStatus(400)).toBe(400);
    expect(preBodyWriteFailureStatus(503)).toBe(503);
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
