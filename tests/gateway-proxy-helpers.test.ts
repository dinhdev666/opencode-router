import { describe, expect, it } from 'vitest';
import { retryAfterMs, rewriteSseFrame, stripTopLevelXOpencode, stripXOpencode } from '../src/gateway/proxy.js';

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
