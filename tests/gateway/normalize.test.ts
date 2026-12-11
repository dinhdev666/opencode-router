import { describe, expect, it } from 'vitest';
import { effortFromThinking, normalizeBody, requestedEffortFor } from '../../src/gateway/normalize.js';
import type { Json, ModelRow } from '../../src/types.js';

function model(patch: Partial<ModelRow> = {}): ModelRow {
  return {
    id: 'test/model',
    name: 'Test Model',
    providerId: 'p1',
    contextLength: null,
    maxOutputTokens: null,
    capabilities: { tools: true, input: ['text'], output: ['text'], temperature: true },
    reasoning: { supported: true, efforts: ['low', 'high'], defaultEffort: 'low' },
    enabled: true,
    source: 'sync',
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  };
}

const reasoningModel = model();
const plainModel = model({ reasoning: { supported: false, efforts: [], defaultEffort: null } });

describe('requestedEffortFor', () => {
  it('reads the chat surface reasoning_effort', () => {
    expect(requestedEffortFor('chat', { reasoning_effort: ' high ' })).toBe('high');
    expect(requestedEffortFor('chat', { reasoning_effort: '' })).toBeNull();
    expect(requestedEffortFor('chat', {})).toBeNull();
    expect(requestedEffortFor('chat', { reasoning_effort: 42 })).toBeNull();
  });

  it('reads the responses surface reasoning.effort', () => {
    expect(requestedEffortFor('responses', { reasoning: { effort: 'low' } })).toBe('low');
    expect(requestedEffortFor('responses', { reasoning: { effort: 3 } })).toBeNull();
    expect(requestedEffortFor('responses', { reasoning: 'low' })).toBeNull();
    expect(requestedEffortFor('responses', {})).toBeNull();
  });

  it('maps the messages surface thinking budget', () => {
    expect(requestedEffortFor('messages', { thinking: { type: 'enabled', budget_tokens: 1024 } })).toBe('low');
    expect(requestedEffortFor('messages', { thinking: { type: 'enabled', budget_tokens: 16385 } })).toBe('max');
    expect(requestedEffortFor('messages', {})).toBeNull();
  });
});

describe('effortFromThinking', () => {
  it('maps budget tokens onto the canonical effort ladder', () => {
    expect(effortFromThinking({ type: 'enabled', budget_tokens: 512 })).toBe('low');
    expect(effortFromThinking({ type: 'enabled', budget_tokens: 1024 })).toBe('low');
    expect(effortFromThinking({ type: 'enabled', budget_tokens: 1025 })).toBe('medium');
    expect(effortFromThinking({ type: 'enabled', budget_tokens: 4096 })).toBe('medium');
    expect(effortFromThinking({ type: 'enabled', budget_tokens: 4097 })).toBe('high');
    expect(effortFromThinking({ type: 'enabled', budget_tokens: 16384 })).toBe('high');
    expect(effortFromThinking({ type: 'enabled', budget_tokens: 16385 })).toBe('max');
  });

  it('accepts numeric strings and enabled-without-budget', () => {
    expect(effortFromThinking({ type: 'enabled', budget_tokens: '2048' })).toBe('medium');
    expect(effortFromThinking({ type: 'enabled' })).toBe('medium');
  });

  it('returns null for disabled or unusable configs', () => {
    expect(effortFromThinking({ type: 'disabled', budget_tokens: 5000 })).toBeNull();
    expect(effortFromThinking({ budget_tokens: 'nope' })).toBeNull();
    expect(effortFromThinking(null)).toBeNull();
    expect(effortFromThinking('enabled')).toBeNull();
    expect(effortFromThinking([1, 2])).toBeNull();
  });
});

describe('normalizeBody', () => {
  it('strips every reasoning hint for a non-reasoning model', () => {
    const body: Json = {
      model: 'test/model',
      reasoning_effort: 'high',
      reasoning: { effort: 'high' },
      thinking: { type: 'enabled', budget_tokens: 2000 },
      stream: true,
    };
    const out = normalizeBody('chat', body, plainModel);
    expect(out.requestedEffort).toBeNull();
    expect(out.appliedEffort).toBeNull();
    expect('reasoning_effort' in out.body).toBe(false);
    expect('reasoning' in out.body).toBe(false);
    expect('thinking' in out.body).toBe(false);
    // The caller's body is never mutated.
    expect(body.reasoning_effort).toBe('high');
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 2000 });
    // Usage injection is independent of the reasoning hints.
    expect(out.usageInjected).toBe(true);
    expect(out.body.stream_options).toEqual({ include_usage: true });
  });

  it('maps a requested chat effort onto the supported list', () => {
    const out = normalizeBody('chat', { model: 'm', reasoning_effort: 'xhigh' }, reasoningModel);
    expect(out.requestedEffort).toBe('xhigh');
    expect(out.appliedEffort).toBe('high');
    expect(out.body.reasoning_effort).toBe('high');
  });

  it('maps a requested responses effort and keeps sibling reasoning fields', () => {
    const out = normalizeBody('responses', { model: 'm', reasoning: { effort: 'xhigh', summary: 'auto' } }, reasoningModel);
    expect(out.requestedEffort).toBe('xhigh');
    expect(out.appliedEffort).toBe('high');
    expect(out.body.reasoning).toEqual({ effort: 'high', summary: 'auto' });
  });

  it('passes an Anthropic thinking block through untouched', () => {
    const thinking = { type: 'enabled', budget_tokens: 8000 };
    const out = normalizeBody('messages', { model: 'm', thinking }, reasoningModel);
    expect(out.requestedEffort).toBe('high');
    expect(out.appliedEffort).toBeNull();
    expect(out.body.thinking).toEqual(thinking);
  });

  it('does not invent an effort when the client sent none', () => {
    const out = normalizeBody('chat', { model: 'm' }, reasoningModel);
    expect(out.requestedEffort).toBeNull();
    expect(out.appliedEffort).toBeNull();
    expect('reasoning_effort' in out.body).toBe(false);
  });

  it('injects stream_options.include_usage for chat streaming only', () => {
    const injected = normalizeBody('chat', { model: 'm', stream: true }, null);
    expect(injected.usageInjected).toBe(true);
    expect(injected.body.stream_options).toEqual({ include_usage: true });

    const preserved = normalizeBody('chat', { model: 'm', stream: true, stream_options: { include_usage: true, foo: 1 } }, null);
    expect(preserved.usageInjected).toBe(false);
    expect(preserved.body.stream_options).toEqual({ include_usage: true, foo: 1 });

    const merged = normalizeBody('chat', { model: 'm', stream: true, stream_options: { foo: 1 } }, null);
    expect(merged.usageInjected).toBe(true);
    expect(merged.body.stream_options).toEqual({ foo: 1, include_usage: true });

    expect(normalizeBody('chat', { model: 'm' }, null).usageInjected).toBe(false);
    expect(normalizeBody('chat', { model: 'm', stream: true }, null, { countTokens: true }).usageInjected).toBe(false);
    expect(normalizeBody('responses', { model: 'm', stream: true }, null).usageInjected).toBe(false);
    expect(normalizeBody('messages', { model: 'm', stream: true }, null).usageInjected).toBe(false);
  });

  it('G6: never overwrites an explicit include_usage:false', () => {
    const out = normalizeBody('chat', { model: 'm', stream: true, stream_options: { include_usage: false } }, null);
    expect(out.usageInjected).toBe(false);
    expect(out.body.stream_options).toEqual({ include_usage: false });
    expect(out.changed).toBe(false);

    // Sibling options are still preserved when injection does happen.
    const sibling = normalizeBody('chat', { model: 'm', stream: true, stream_options: { include_usage: false, foo: 2 } }, null);
    expect(sibling.body.stream_options).toEqual({ include_usage: false, foo: 2 });
  });

  it('G8: strips the hint for a model that claims reasoning support with no efforts', () => {
    const supportedWithoutEfforts = model({ reasoning: { supported: true, efforts: [], defaultEffort: null } });
    const chat = normalizeBody('chat', { model: 'm', reasoning_effort: 'high' }, supportedWithoutEfforts);
    expect('reasoning_effort' in chat.body).toBe(false);
    expect(chat.changed).toBe(true);
    expect(chat.requestedEffort).toBeNull();
    expect(chat.appliedEffort).toBeNull();

    const responses = normalizeBody('responses', { model: 'm', reasoning: { effort: 'high', summary: 'auto' } }, supportedWithoutEfforts);
    // Only the effort field is dropped; the client's `summary` option is preserved.
    expect(responses.body.reasoning).toEqual({ summary: 'auto' });
    expect(responses.changed).toBe(true);

    const responsesOnlyEffort = normalizeBody('responses', { model: 'm', reasoning: { effort: 'high' } }, supportedWithoutEfforts);
    expect('reasoning' in responsesOnlyEffort.body).toBe(false);
  });

  it('G16: forwards the default/highest effort for an off-ladder request', () => {
    const defaulted = model({
      reasoning: { supported: true, efforts: ['none', 'low', 'high'], defaultEffort: 'high' },
    });
    const out = normalizeBody('chat', { model: 'm', reasoning_effort: 'ultra' }, defaulted);
    expect(out.appliedEffort).toBe('high');
    expect(out.body.reasoning_effort).toBe('high');
    expect(out.changed).toBe(true);
  });

  it('G18: drops stream from a count_tokens body and marks it changed', () => {
    const out = normalizeBody(
      'messages',
      { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      null,
      { countTokens: true },
    );
    expect('stream' in out.body).toBe(false);
    expect(out.changed).toBe(true);

    // A body without `stream` keeps the raw-bytes fast path.
    const untouched = normalizeBody('messages', { model: 'm', messages: [] }, null, { countTokens: true });
    expect(untouched.changed).toBe(false);
  });

  it('G18: drops stream and does not inject usage for /v1/responses/input_tokens', () => {
    const out = normalizeBody(
      'responses',
      { model: 'm', input: 'hello', stream: true },
      null,
      { countTokens: true },
    );
    expect('stream' in out.body).toBe(false);
    expect(out.changed).toBe(true);
    expect(out.usageInjected).toBe(false);
    expect('stream_options' in out.body).toBe(false);

    // Without a client `stream` field the raw bytes still take the fast path.
    const untouched = normalizeBody('responses', { model: 'm', input: 'hello' }, null, { countTokens: true });
    expect(untouched.changed).toBe(false);
    expect(untouched.usageInjected).toBe(false);
  });

  it('returns a copy rather than mutating the caller body', () => {
    const body: Json = { model: 'm', stream: true };
    const out = normalizeBody('chat', body, null);
    expect(out.body).not.toBe(body);
    expect('stream_options' in body).toBe(false);
  });
});

describe('A-04 explicit change flag', () => {
  interface Fixture {
    label: string;
    surface: 'chat' | 'responses' | 'messages';
    body: Json;
    model: ModelRow | null;
  }

  const fixtures: Fixture[] = [
    { label: 'untouched', surface: 'chat', body: { model: 'm', messages: [] }, model: null },
    { label: 'model trim', surface: 'chat', body: { model: '  m  ' }, model: null },
    { label: 'model already trimmed', surface: 'chat', body: { model: 'm' }, model: null },
    { label: 'usage injection', surface: 'chat', body: { model: 'm', stream: true }, model: null },
    {
      label: 'usage already present',
      surface: 'chat',
      body: { model: 'm', stream: true, stream_options: { include_usage: true } },
      model: null,
    },
    {
      label: 'non-reasoning hint removal',
      surface: 'chat',
      body: { model: 'm', reasoning_effort: 'high', reasoning: { effort: 'high' }, thinking: { type: 'enabled' } },
      model: plainModel,
    },
    {
      label: 'non-reasoning without hints',
      surface: 'chat',
      body: { model: 'm' },
      model: plainModel,
    },
    {
      label: 'chat effort rewrite',
      surface: 'chat',
      body: { model: 'm', reasoning_effort: 'xhigh' },
      model: reasoningModel,
    },
    {
      label: 'chat effort already supported',
      surface: 'chat',
      body: { model: 'm', reasoning_effort: 'high' },
      model: reasoningModel,
    },
    {
      label: 'responses effort rewrite',
      surface: 'responses',
      body: { model: 'm', reasoning: { effort: 'xhigh', summary: 'auto' } },
      model: reasoningModel,
    },
    {
      label: 'responses effort already supported',
      surface: 'responses',
      body: { model: 'm', reasoning: { effort: 'high', summary: 'auto' } },
      model: reasoningModel,
    },
    {
      label: 'messages thinking passthrough',
      surface: 'messages',
      body: { model: 'm', thinking: { type: 'enabled', budget_tokens: 8_000 } },
      model: reasoningModel,
    },
    {
      label: 'undefined reasoning hint',
      surface: 'chat',
      body: { model: 'm', reasoning_effort: undefined },
      model: plainModel,
    },
  ];

  it('A-04: the flag agrees with the old serialized-body comparison on a fixture table', () => {
    for (const fixture of fixtures) {
      const out = normalizeBody(fixture.surface, fixture.body, fixture.model);
      const oldChanged = JSON.stringify(out.body) !== JSON.stringify(fixture.body);
      expect(out.changed, fixture.label).toBe(oldChanged);
    }
  });

  it('A-04: flags reasoning removal, effort rewrite, model trim and usage injection', () => {
    expect(normalizeBody('chat', { model: '  m  ' }, null).changed).toBe(true);
    expect(normalizeBody('chat', { model: 'm' }, null).changed).toBe(false);
    expect(normalizeBody('chat', { model: 'm', stream: true }, null).changed).toBe(true);
    expect(
      normalizeBody('chat', { model: 'm', stream: true, stream_options: { include_usage: true } }, null).changed,
    ).toBe(false);
    expect(normalizeBody('chat', { model: 'm', reasoning_effort: 'high', thinking: {} }, plainModel).changed).toBe(
      true,
    );
    expect(normalizeBody('chat', { model: 'm' }, plainModel).changed).toBe(false);
    expect(normalizeBody('chat', { model: 'm', reasoning_effort: 'xhigh' }, reasoningModel).changed).toBe(true);
    expect(normalizeBody('chat', { model: 'm', reasoning_effort: 'high' }, reasoningModel).changed).toBe(false);
  });
});

describe('model id normalization (GW-11)', () => {
  it('forwards the trimmed model id', () => {
    const out = normalizeBody('chat', { model: '  opencode/flint  ' }, null);
    expect(out.body.model).toBe('opencode/flint');
  });

  it('leaves an already trimmed id untouched', () => {
    const body: Json = { model: 'opencode/flint', stream: false };
    const out = normalizeBody('chat', body, null);
    expect(out.body.model).toBe('opencode/flint');
    expect(out.body).not.toBe(body);
  });

  it('does not mutate the caller body and keeps a non-string model alone', () => {
    const body: Json = { model: ' x ' };
    normalizeBody('chat', body, null);
    expect(body.model).toBe(' x ');

    const numeric: Json = { model: 7 };
    expect(normalizeBody('chat', numeric, null).body.model).toBe(7);
  });
});
