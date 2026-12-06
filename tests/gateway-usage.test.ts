import { describe, expect, it } from 'vitest';
import {
  extractUsageFromFrame,
  extractUsageFromJson,
  mergeUsage,
  usageFromPayload,
} from '../src/gateway/usage.js';
import type { Usage } from '../src/types.js';

describe('usageFromPayload', () => {
  it('reads an OpenAI chat usage object', () => {
    expect(
      usageFromPayload({
        prompt_tokens: 10,
        completion_tokens: 20,
        total_tokens: 30,
        completion_tokens_details: { reasoning_tokens: 5 },
        prompt_tokens_details: { cached_tokens: 2 },
      }),
    ).toEqual({ inputTokens: 10, outputTokens: 20, totalTokens: 30, reasoningTokens: 5, cachedTokens: 2 });
  });

  it('reads an Anthropic usage object including cache tokens', () => {
    expect(
      usageFromPayload({
        input_tokens: 7,
        output_tokens: 3,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 6,
      }),
    ).toEqual({ inputTokens: 7, outputTokens: 3, cachedTokens: 10 });
  });

  it('reads a Responses usage object', () => {
    expect(
      usageFromPayload({
        input_tokens: 9,
        output_tokens: 8,
        total_tokens: 17,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens_details: { reasoning_tokens: 12 },
      }),
    ).toEqual({ inputTokens: 9, outputTokens: 8, totalTokens: 17, reasoningTokens: 12, cachedTokens: 2 });
  });

  it('accepts numeric strings', () => {
    expect(usageFromPayload({ prompt_tokens: '5', completion_tokens: '6' })).toEqual({
      inputTokens: 5,
      outputTokens: 6,
    });
  });

  it('ignores junk payloads and junk fields', () => {
    expect(usageFromPayload(null)).toEqual({});
    expect(usageFromPayload(undefined)).toEqual({});
    expect(usageFromPayload('nope')).toEqual({});
    expect(usageFromPayload([1, 2])).toEqual({});
    expect(usageFromPayload({ prompt_tokens: 'abc', completion_tokens: null })).toEqual({});
  });

  it('prefers explicit cached fields over the Anthropic cache pair', () => {
    expect(
      usageFromPayload({ prompt_tokens_details: { cached_tokens: 3 }, cache_read_input_tokens: 9 }),
    ).toEqual({ cachedTokens: 3 });
  });
});

describe('mergeUsage', () => {
  const base: Usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3, reasoningTokens: 4, cachedTokens: 5 };

  it('keeps base fields the patch does not mention and re-derives the total', () => {
    // Patching input/output re-derives totalTokens (1 + 7); the other fields survive.
    expect(mergeUsage(base, { outputTokens: 7 })).toEqual({
      inputTokens: 1,
      outputTokens: 7,
      totalTokens: 8,
      reasoningTokens: 4,
      cachedTokens: 5,
    });
  });

  it('prefers an explicit total and otherwise derives it', () => {
    expect(mergeUsage(base, { outputTokens: 7, totalTokens: 9 }).totalTokens).toBe(9);
    const derived = mergeUsage({ ...base, totalTokens: 0 }, { inputTokens: 5, outputTokens: 6 });
    expect(derived.totalTokens).toBe(11);
    expect(mergeUsage(base, {}).totalTokens).toBe(3);
  });

  it('leaves the base object untouched', () => {
    mergeUsage(base, { inputTokens: 99 });
    expect(base.inputTokens).toBe(1);
  });
});

describe('extractUsageFromJson', () => {
  it('prefers the top-level usage', () => {
    expect(extractUsageFromJson({ usage: { prompt_tokens: 1 }, message: { usage: { input_tokens: 99 } } })).toEqual({
      inputTokens: 1,
    });
  });

  it('reads Anthropic message_start and message_delta payloads', () => {
    expect(
      extractUsageFromJson({ type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 0 } } }),
    ).toEqual({ inputTokens: 9, outputTokens: 0 });
    expect(extractUsageFromJson({ type: 'message_delta', usage: { output_tokens: 8 } })).toEqual({
      outputTokens: 8,
    });
  });

  it('reads Responses response.completed payloads', () => {
    expect(
      extractUsageFromJson({
        type: 'response.completed',
        response: { usage: { input_tokens: 7, output_tokens: 5, total_tokens: 12 } },
      }),
    ).toEqual({ inputTokens: 7, outputTokens: 5, totalTokens: 12 });
  });

  it('returns an empty patch for junk', () => {
    expect(extractUsageFromJson(null)).toEqual({});
    expect(extractUsageFromJson('x')).toEqual({});
    expect(extractUsageFromJson([])).toEqual({});
    expect(extractUsageFromJson({ usage: 'x' })).toEqual({});
  });
});

describe('extractUsageFromFrame', () => {
  it('parses a JSON SSE payload', () => {
    expect(extractUsageFromFrame('{"usage":{"total_tokens":11}}')).toEqual({ totalTokens: 11 });
  });

  it('ignores [DONE], empty and non-JSON frames', () => {
    expect(extractUsageFromFrame('[DONE]')).toEqual({});
    expect(extractUsageFromFrame('')).toEqual({});
    expect(extractUsageFromFrame(null)).toEqual({});
    expect(extractUsageFromFrame('not json')).toEqual({});
  });
});
