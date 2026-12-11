import { describe, expect, it } from 'vitest';
import {
  extractUsageFromFrame,
  extractUsageFromJson,
  mergeUsage,
  usageFromPayload,
} from '../../src/gateway/usage.js';
import type { Usage } from '../../src/types.js';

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

  it('characterizes the Anthropic cache accounting: cache tokens never enter input or total', () => {
    // Anthropic reports `input_tokens` *excluding* cache reads/writes and has no
    // `total_tokens`, so the derived total is provider input + output (10 here) while
    // `cachedTokens` folds reads and writes together. This pins the current cross-surface
    // divergence: unlike OpenAI (`cached_tokens` is a subset of `input_tokens`, writes are
    // a separate field), nothing is double counted, but the dashboard total excludes the
    // cached input. Changing it needs a SPEC/schema decision (no `cache_write_tokens`
    // column exists), so the audit deliberately leaves it as is.
    const partial = usageFromPayload({
      input_tokens: 7,
      output_tokens: 3,
      cache_read_input_tokens: 4,
      cache_creation_input_tokens: 6,
    });
    const zero: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0 };
    expect(mergeUsage(zero, partial)).toEqual({
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
      reasoningTokens: 0,
      cachedTokens: 10,
    });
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

  it('never counts cached tokens twice in inputTokens or the derived total', () => {
    const zero: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0 };
    // OpenAI semantics: `cached_tokens` is a *subset* of `input_tokens`, so a cached
    // token must not be added again to input or to the derived total.
    const patch = { inputTokens: 9, outputTokens: 8, cachedTokens: 2, reasoningTokens: 1 };
    expect(mergeUsage(zero, patch)).toEqual({
      inputTokens: 9,
      outputTokens: 8,
      totalTokens: 17,
      reasoningTokens: 1,
      cachedTokens: 2,
    });
    // A usage frame that only reports cache tokens must not move the total either.
    expect(mergeUsage(zero, { cachedTokens: 2 }).totalTokens).toBe(0);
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

  it('reads Responses usage from every terminal event, not only response.completed', () => {
    // `response.incomplete` (e.g. max_output_tokens) still bills the produced tokens.
    expect(
      extractUsageFromJson({
        type: 'response.incomplete',
        response: {
          status: 'incomplete',
          usage: {
            input_tokens: 6,
            output_tokens: 4,
            total_tokens: 10,
            input_tokens_details: { cached_tokens: 1 },
            output_tokens_details: { reasoning_tokens: 2 },
          },
        },
      }),
    ).toEqual({ inputTokens: 6, outputTokens: 4, totalTokens: 10, reasoningTokens: 2, cachedTokens: 1 });

    // `response.failed` may carry usage (partial generation) or a null usage object.
    expect(
      extractUsageFromJson({
        type: 'response.failed',
        response: { status: 'failed', usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } },
      }),
    ).toEqual({ inputTokens: 3, outputTokens: 1, totalTokens: 4 });
    expect(
      extractUsageFromJson({ type: 'response.failed', response: { status: 'failed', usage: null } }),
    ).toEqual({});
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
