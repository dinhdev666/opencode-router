import { describe, expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import {
  HttpError,
  asTimestamp,
  assertNoControlChars,
  assertPublicProviderUrl,
  csvEscape,
  effectiveProviderStatus,
  httpBaseUrl,
  keyAllowedModelsCreateFrom,
  keyAllowedModelsFrom,
  keyAllowedModelsImportFrom,
  keyRateLimitCreateFrom,
  keyRateLimitFrom,
  keyRateLimitImportFrom,
  maskApiKey,
  parseLogQuery,
  queryInt,
  queryTimestamp,
  rejectRepeatedQuery,
} from '../../src/admin/util.js';

describe('csvEscape', () => {
  it('prefixes formula triggers with a single quote', () => {
    expect(csvEscape('=1+1')).toBe("'=1+1");
    expect(csvEscape('+SUM(A1)')).toBe("'+SUM(A1)");
    expect(csvEscape('-2')).toBe("'-2");
    expect(csvEscape('@x')).toBe("'@x");
    expect(csvEscape('\tcmd')).toBe("'\tcmd");
    expect(csvEscape('\rcmd')).toBe(`"'\rcmd"`);
  });

  it('quotes and doubles RFC 4180 specials', () => {
    expect(csvEscape('a,b')).toBe('"a,b"');
    expect(csvEscape('say "hi"')).toBe('"say ""hi"""');
    expect(csvEscape('line1\nline2')).toBe('"line1\nline2"');
    expect(csvEscape('plain text')).toBe('plain text');
  });

  it('neutralises injection before quoting', () => {
    expect(csvEscape('=HYPERLINK("http://evil","x")')).toBe(`"'=HYPERLINK(""http://evil"",""x"")"`);
  });

  it('renders null/undefined as empty and scalars as text', () => {
    expect(csvEscape(null)).toBe('');
    expect(csvEscape(undefined)).toBe('');
    expect(csvEscape(0)).toBe('0');
    expect(csvEscape(12)).toBe('12');
    expect(csvEscape(true)).toBe('true');
  });
});

describe('queryTimestamp', () => {
  it('passes through absent values', () => {
    expect(queryTimestamp(null, 'since')).toBeNull();
    expect(queryTimestamp(undefined, 'since')).toBeNull();
    expect(queryTimestamp('', 'since')).toBeNull();
  });

  it('parses unix timestamps, numeric strings and ISO dates', () => {
    expect(queryTimestamp(1_700_000_000_000, 'since')).toBe(1_700_000_000_000);
    expect(queryTimestamp('1700000000', 'since')).toBe(1_700_000_000);
    expect(queryTimestamp('2026-01-02T03:04:05Z', 'since')).toBe(Date.parse('2026-01-02T03:04:05Z'));
  });

  it('throws a 400 HttpError for junk instead of silently dropping the filter', () => {
    expect(() => queryTimestamp('not-a-date', 'since')).toThrow(HttpError);
    try {
      queryTimestamp('not-a-date', 'since');
    } catch (error) {
      const httpError = error as HttpError;
      expect(httpError.statusCode).toBe(400);
      expect(httpError.code).toBe('invalid_request');
      expect(httpError.message).toContain('since');
    }
  });
});

describe('queryInt', () => {
  it('accepts integers inside the range', () => {
    expect(queryInt(5, 'limit', 1, 500)).toBe(5);
    expect(queryInt('5', 'limit', 1, 500)).toBe(5);
  });

  it('rejects fractional and out-of-range values', () => {
    expect(() => queryInt('2.9', 'limit', 1, 500)).toThrow(HttpError);
    expect(() => queryInt(0, 'limit', 1, 500)).toThrow(HttpError);
    expect(() => queryInt(501, 'limit', 1, 500)).toThrow(HttpError);
    expect(() => queryInt(undefined, 'limit', 1, 500)).toThrow(HttpError);
    expect(() => queryInt('abc', 'limit', 1, 500)).toThrow(HttpError);
    expect(() => queryInt('', 'limit', 1, 500)).toThrow(HttpError);
  });
});

describe('asTimestamp', () => {
  it('parses the accepted shapes and returns null for junk', () => {
    expect(asTimestamp(null)).toBeNull();
    expect(asTimestamp('')).toBeNull();
    expect(asTimestamp('   ')).toBeNull();
    expect(asTimestamp('1700000000')).toBe(1_700_000_000);
    expect(asTimestamp(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(asTimestamp(1_700_000_000.9)).toBe(1_700_000_000);
    expect(asTimestamp('2026-01-02T03:04:05Z')).toBe(Date.parse('2026-01-02T03:04:05Z'));
    expect(asTimestamp('not-a-date')).toBeNull();
    expect(asTimestamp([1])).toBeNull();
  });
});

describe('assertPublicProviderUrl', () => {
  const blocked = [
    'http://127.0.0.1:20125/v1',
    'http://127.1.2.3/v1',
    'http://0.0.0.0:20125/v1',
    'http://[::1]:20125/v1',
    'http://10.0.0.5/v1',
    'http://172.16.5.4/v1',
    'http://172.31.255.1/v1',
    'http://192.168.1.1/v1',
    'http://169.254.169.254/latest/meta-data',
    'http://localhost:20125/v1',
    'http://api.localhost/v1',
    // AD-01: a trailing dot used to defeat every literal check.
    'http://localhost./v1',
    'http://api.localhost./v1',
    'http://127.0.0.1./v1',
    'http://10.0.0.5./v1',
    'http://192.168.1.1./v1',
    'http://169.254.169.254./latest/meta-data',
    'http://[::ffff:127.0.0.1]/v1',
    'http://[::ffff:7f00:1]/v1',
    'http://[fc00::1]/v1',
    'http://[fe80::1]/v1',
  ];

  it('rejects loopback, link-local and private hosts by default', () => {
    for (const url of blocked) {
      expect(() => assertPublicProviderUrl(url, false), url).toThrow(HttpError);
    }
  });

  it('allows public hosts', () => {
    expect(() => assertPublicProviderUrl('https://api.openai.com/v1', false)).not.toThrow();
    expect(() => assertPublicProviderUrl('https://openrouter.ai/api/v1', false)).not.toThrow();
    expect(() => assertPublicProviderUrl('http://8.8.8.8/v1', false)).not.toThrow();
  });

  it('permits private hosts when allowPrivate=true', () => {
    expect(() => assertPublicProviderUrl('http://127.0.0.1:9/v1', true)).not.toThrow();
    expect(() => assertPublicProviderUrl('http://localhost/v1', true)).not.toThrow();
  });

  it('rejects malformed URLs with a 400', () => {
    expect(() => assertPublicProviderUrl('not a url', false)).toThrow(HttpError);
    try {
      assertPublicProviderUrl('not a url', false);
    } catch (error) {
      expect((error as HttpError).statusCode).toBe(400);
    }
  });
});

describe('maskApiKey', () => {
  it('never exposes the full key', () => {
    expect(maskApiKey(null)).toBe('');
    expect(maskApiKey(undefined)).toBe('');
    expect(maskApiKey('')).toBe('');
    expect(maskApiKey('short')).toBe('****');
    expect(maskApiKey('12345678')).toBe('****');
    expect(maskApiKey('sk-abcdefghijkl')).toBe('sk...kl');
    expect(maskApiKey('sk-abcdefghijkl')).not.toContain('bcdefgh');
  });

  // AD-08: `sk-123456` (9 chars) used to reveal 8 of its 9 characters.
  it('reveals at most 4 characters and fully masks anything below 12', () => {
    expect(maskApiKey('sk-123456')).toBe('****');
    expect(maskApiKey('a'.repeat(11))).toBe('****');
    expect(maskApiKey('a'.repeat(12))).toBe('aa...aa');
    const masked = maskApiKey('sk-abcdefghijkl');
    expect(masked.replace(/[^a-z0-9]/gi, '')).toHaveLength(4);
    expect(masked).toBe('sk...kl');
  });
});

describe('httpBaseUrl', () => {
  it('accepts http(s) URLs without credentials and strips trailing slashes', () => {
    expect(httpBaseUrl('https://api.openai.com/v1/')).toBe('https://api.openai.com/v1');
    expect(httpBaseUrl('http://8.8.8.8:8080/v1')).toBe('http://8.8.8.8:8080/v1');
  });

  it('rejects non-http schemes, junk and control characters', () => {
    expect(() => httpBaseUrl('ftp://api.openai.com/v1')).toThrow(HttpError);
    expect(() => httpBaseUrl('not a url')).toThrow(HttpError);
    expect(() => httpBaseUrl('https://api.openai.com/v1\r\nX-Evil: 1')).toThrow(HttpError);
    expect(() => httpBaseUrl(123)).toThrow(HttpError);
  });

  // GW-12: credentials in the URL would be echoed back in upstream error messages.
  it('rejects userinfo in the URL', () => {
    expect(() => httpBaseUrl('https://user:pass@api.openai.com/v1')).toThrow(HttpError);
    expect(() => httpBaseUrl('https://user@api.openai.com/v1')).toThrow(HttpError);
  });
});

describe('assertNoControlChars', () => {
  it('accepts printable values and rejects CR/LF and NUL', () => {
    expect(() => assertNoControlChars('openrouter/1.0 (linux)', 'upstream_user_agent')).not.toThrow();
    for (const value of ['a\r', 'a\n', 'a\r\nb', 'a\u0000b', 'a\u007fb']) {
      expect(() => assertNoControlChars(value, 'name'), JSON.stringify(value)).toThrow(HttpError);
    }
  });
});
describe('C3: per-key rate limit validator', () => {
  it('accepts the documented 0..100000 range and canonicalizes numeric strings', () => {
    expect(keyRateLimitCreateFrom(undefined)).toBe(0);
    for (const value of [0, 1, 100_000, '60']) {
      expect(keyRateLimitCreateFrom(value), String(value)).toBe(Number(value));
    }
    expect(keyRateLimitFrom(42)).toBe(42);
    expect(keyRateLimitFrom(undefined)).toBeUndefined();
    // The import path treats an absent/null field as "not in this snapshot".
    expect(keyRateLimitImportFrom(undefined)).toBe(0);
    expect(keyRateLimitImportFrom(null)).toBe(0);
    expect(keyRateLimitImportFrom(null, 'rateLimitRpm', 7)).toBe(7);
  });

  it('rejects out-of-range, fractional and non-numeric values without echoing them', () => {
    for (const value of [100_001, -1, 1.5, 'lots', true, {}, Number.POSITIVE_INFINITY]) {
      for (const parse of [keyRateLimitCreateFrom, keyRateLimitFrom]) {
        expect(() => parse(value), String(value)).toThrow(HttpError);
      }
    }
    // Routes do not accept an explicit null: it is not an integer.
    expect(() => keyRateLimitFrom(null)).toThrow(HttpError);
    expect(() => keyRateLimitCreateFrom(null)).toThrow(HttpError);
    try {
      keyRateLimitFrom(100_001);
    } catch (error) {
      expect((error as HttpError).code).toBe('invalid_request');
      expect((error as HttpError).message).not.toContain('100001');
    }
  });
});

describe('B01: effective provider status', () => {
  it('reports cooldown whenever a live deadline exists, whatever the stored label', () => {
    const now = 1_700_000_000_000;
    // `recordProviderFailure` stores `error` for network/timeout/408/409/425/3xx failures
    // even though it also writes a cooldown; every reader must fold the two the same way.
    expect(effectiveProviderStatus({ status: 'error', cooldownUntil: now + 60_000 }, now)).toBe('cooldown');
    expect(effectiveProviderStatus({ status: 'error', cooldownUntil: now - 1 }, now)).toBe('error');
    expect(effectiveProviderStatus({ status: 'error', cooldownUntil: null }, now)).toBe('error');
    expect(effectiveProviderStatus({ status: 'ok', cooldownUntil: null }, now)).toBe('ok');
    expect(effectiveProviderStatus({ status: 'unknown', cooldownUntil: null }, now)).toBe('unknown');
    // Exactly at the deadline the cooldown has lapsed.
    expect(effectiveProviderStatus({ status: 'error', cooldownUntil: now }, now)).toBe('error');
  });
});

describe('O04: repeated query parameters', () => {
  const request = (query: Record<string, unknown>): FastifyRequest =>
    ({ query }) as unknown as FastifyRequest;

  it('rejects an array-valued parameter instead of silently ignoring the filter', () => {
    expect(() => rejectRepeatedQuery(request({ model: 'a' }), ['model'])).not.toThrow();
    expect(() => rejectRepeatedQuery(request({ model: ['a', 'b'] }), ['model'])).toThrow(HttpError);
    try {
      rejectRepeatedQuery(request({ model: ['a', 'b'] }), ['model']);
    } catch (error) {
      expect((error as HttpError).statusCode).toBe(400);
      expect((error as HttpError).code).toBe('invalid_request');
      expect((error as HttpError).message).toContain('model');
    }
  });

  it('parseLogQuery rejects a repeated filter, limit or timestamp', () => {
    expect(parseLogQuery(request({ model: 'a/model' })).model).toBe('a/model');
    for (const query of [
      { model: ['a', 'b'] },
      { providerId: ['p1', 'p2'] },
      { keyId: ['k1', 'k2'] },
      { search: ['x', 'y'] },
      { surface: ['chat', 'messages'] },
      { limit: ['10', '20'] },
      { offset: ['0', '10'] },
      { ok: ['true', 'false'] },
      { stream: ['true'] },
      { since: ['1', '2'] },
      { until: ['1', '2'] },
    ]) {
      expect(() => parseLogQuery(request(query)), JSON.stringify(query)).toThrow(HttpError);
    }
  });
});

describe('C3: per-key allowlist validator', () => {
  it('collapses duplicates, keeps order and treats omitted as the default', () => {
    expect(keyAllowedModelsCreateFrom(undefined)).toEqual([]);
    expect(keyAllowedModelsFrom(undefined)).toBeUndefined();
    expect(keyAllowedModelsImportFrom(undefined)).toEqual([]);
    expect(keyAllowedModelsImportFrom(null, 'allowedModels', ['kept/model'])).toEqual(['kept/model']);
    expect(keyAllowedModelsFrom(['a/model', 'b/model', 'a/model'])).toEqual(['a/model', 'b/model']);
    expect(keyAllowedModelsFrom([])).toEqual([]);
    expect(keyAllowedModelsFrom(['m'.repeat(200)])).toEqual(['m'.repeat(200)]);
  });

  it('accepts exactly 200 entries and rejects 201', () => {
    const many = Array.from({ length: 200 }, (_, index) => `model/${index}`);
    expect(keyAllowedModelsFrom(many)).toHaveLength(200);
    expect(() => keyAllowedModelsFrom([...many, 'model/extra'])).toThrow(HttpError);
  });

  it('rejects malformed entries with an invalid_request error that names only the index', () => {
    const cases: unknown[] = ['model/a', ['model/a', 7], [''], ['   '], ['model/a\u0000b'], ['m'.repeat(201)]];
    for (const value of cases) {
      expect(() => keyAllowedModelsFrom(value), JSON.stringify(value)).toThrow(HttpError);
      try {
        keyAllowedModelsFrom(value);
      } catch (error) {
        expect((error as HttpError).code).toBe('invalid_request');
        // Position-only messages: a rejected id is never reflected back.
        expect((error as HttpError).message).not.toContain('model/a');
      }
    }
  });
});
