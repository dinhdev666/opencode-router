import { describe, expect, it } from 'vitest';
import {
  ApiError,
  MAX_ERROR_MESSAGE_LENGTH,
  isErrorType,
  isRetryableStatus,
  sanitizeErrorMessage,
  scrubSecrets,
  upstreamErrorFrom,
} from '../../src/util/errors.js';

describe('isRetryableStatus (A-14)', () => {
  it('A-14: treats every 5xx as retryable and keeps 408/409/425/429', () => {
    for (const status of [500, 501, 502, 505, 507, 508, 510, 511, 599]) {
      expect(isRetryableStatus(status), `status ${status}`).toBe(true);
    }
    expect(isRetryableStatus(408)).toBe(true);
    expect(isRetryableStatus(409)).toBe(true);
    expect(isRetryableStatus(425)).toBe(true);
    expect(isRetryableStatus(429)).toBe(true);
    expect(isRetryableStatus(529)).toBe(true);
  });

  it('A-14: keeps client errors and boundary statuses non-retryable', () => {
    expect(isRetryableStatus(400)).toBe(false);
    expect(isRetryableStatus(404)).toBe(false);
    expect(isRetryableStatus(422)).toBe(false);
    expect(isRetryableStatus(499)).toBe(false);
    expect(isRetryableStatus(399)).toBe(false);
    expect(isRetryableStatus(600)).toBe(false);
  });
});

describe('type validation (A-05)', () => {
  it('A-05: only accepts the documented ErrorType union', () => {
    expect(isErrorType('api_error')).toBe(true);
    expect(isErrorType('rate_limit_error')).toBe(true);
    expect(isErrorType('mystery_type')).toBe(false);
    expect(isErrorType(7)).toBe(false);
    expect(isErrorType(null)).toBe(false);
  });

  it('A-05: maps an unknown upstream type to api_error instead of casting it', () => {
    const error = upstreamErrorFrom(
      400,
      JSON.stringify({ type: 'error', error: { type: 'mystery_type', message: 'boom' } }),
      'p1',
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error.type).toBe('api_error');
    expect(error.message).toBe('boom');

    const known = upstreamErrorFrom(
      400,
      JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'bad' } }),
      'p1',
    );
    expect(known.type).toBe('invalid_request_error');
  });
});

describe('message clamping (A-05)', () => {
  it('A-05: clamps a 200 kB upstream message to 500 chars after control-character stripping', () => {
    const huge = `start${'a'.repeat(200_000)}end`;
    const error = upstreamErrorFrom(500, JSON.stringify({ error: { message: huge } }), 'p1');
    expect(error.message.length).toBe(MAX_ERROR_MESSAGE_LENGTH);
    expect(error.message.startsWith('start')).toBe(true);
    expect(error.message).not.toContain('end');
  });

  it('A-05: strips control characters from upstream bodies and defaults the message', () => {
    const error = upstreamErrorFrom(502, 'line\u0000one\u0007two\nthree', 'p1');
    expect(error.message).toBe('lineonetwothree');
    expect(error.message).not.toMatch(/[\u0000-\u001F\u007F]/);
  });
});

describe('upstream error code sanitization (B-01)', () => {
  it('clamps and strips control characters from upstream error.code', () => {
    const huge = `bad\u0000\u0007${'e'.repeat(100_000)}`;
    const error = upstreamErrorFrom(400, JSON.stringify({ error: { message: 'bad request', code: huge } }), 'p1');
    expect(error.code).not.toBeNull();
    expect(error.code!.length).toBeLessThanOrEqual(128);
    expect(error.code).not.toMatch(/[\u0000-\u001F\u007F]/);
  });

  it('scrubs configured secrets and credential shapes from upstream error.code', () => {
    const key = 'sk-provider-super-secret-1234';
    const error = upstreamErrorFrom(
      401,
      JSON.stringify({ error: { message: 'bad credential', code: `Bearer ${key}` } }),
      'p1',
      [key],
    );
    expect(error.code).not.toContain(key);
    expect(error.code).toContain('[redacted]');
    expect(JSON.stringify(error.toJSON('chat'))).not.toContain(key);
  });
});

describe('scrubSecrets (A-05)', () => {
  it('A-05: replaces the configured provider key with [redacted]', () => {
    const key = 'sk-live-super-secret-value';
    const text = `provider echoed Authorization: Bearer ${key} and said ${key}`;
    const scrubbed = scrubSecrets(text, [key]);
    expect(scrubbed).not.toContain(key);
    expect(scrubbed).toContain('[redacted]');
  });

  it('A-05: redacts credential-shaped tokens even without a configured secret', () => {
    const scrubbed = scrubSecrets(
      'Bearer abcdef123456 sk-proj-abcdef123456 x-api-key: sk-other-123456 authorization=Bearer%20tok',
    );
    expect(scrubbed).not.toContain('abcdef123456');
    expect(scrubbed).not.toContain('sk-proj-abcdef123456');
    expect(scrubbed).not.toContain('sk-other-123456');
    expect(scrubbed).toContain('[redacted]');
  });

  it('A-05: sanitizeErrorMessage scrubs before clamping so a key cannot survive the cut', () => {
    const key = 'sk-secret-that-sits-right-at-the-boundary';
    const text = `${'b'.repeat(MAX_ERROR_MESSAGE_LENGTH - 10)}${key}`;
    const sanitized = sanitizeErrorMessage(text, [key]);
    expect(sanitized.length).toBeLessThanOrEqual(MAX_ERROR_MESSAGE_LENGTH);
    expect(sanitized).not.toContain(key);
    expect(sanitized).not.toContain('sk-secret');
  });

  it('A-05: upstreamErrorFrom scrubs the configured key from JSON and plain-text bodies', () => {
    const key = 'sk-provider-9f8e7d6c';
    const json = upstreamErrorFrom(
      500,
      JSON.stringify({ error: { message: `upstream rejected key ${key}` } }),
      'p1',
      [key],
    );
    expect(json.message).not.toContain(key);
    expect(json.message).toContain('[redacted]');

    const plain = upstreamErrorFrom(500, `raw body with ${key}`, 'p1', [key]);
    expect(plain.message).not.toContain(key);

    const anthropic = upstreamErrorFrom(
      500,
      JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: `key ${key}` } }),
      'p1',
      [key],
    );
    expect(anthropic.type).toBe('overloaded_error');
    expect(anthropic.message).not.toContain(key);
  });
});
