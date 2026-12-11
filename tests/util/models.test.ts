import { describe, expect, it } from 'vitest';
import {
  MAX_MODEL_ID_CHARS,
  MAX_MODEL_NAME_CHARS,
  normalizeProviderModel,
  resolveEffort,
} from '../../src/util/models.js';

describe('resolveEffort off-ladder fallback (G16)', () => {
  it('G16: prefers the model default effort for an unknown level', () => {
    expect(resolveEffort('ultra', ['none', 'low', 'high'], 'high')).toBe('high');
    // A default that is not advertised cannot be used, so the ladder fallback applies.
    expect(resolveEffort('ultra', ['none', 'low', 'high'], 'medium')).toBe('high');
  });

  it('G16: then the middle of the ladder, then the highest supported level', () => {
    expect(resolveEffort('ultra', ['none', 'medium', 'high'], null)).toBe('medium');
    expect(resolveEffort('ultra', ['none', 'high'], null)).toBe('high');
    expect(resolveEffort('ultra', ['none', 'low'], null)).toBe('low');
    expect(resolveEffort('ultra', ['none'], null)).toBe('none');
  });

  it('never turns reasoning off when the client asked for an unknown higher level', () => {
    // The old fallback returned `supported[0]` (`none`) and silently disabled reasoning.
    expect(resolveEffort('ultra', ['none', 'low', 'high'])).toBe('high');
  });

  it('keeps the documented ladder mapping and empty-list behaviour', () => {
    expect(resolveEffort('xhigh', ['low', 'high', 'max'])).toBe('high');
    expect(resolveEffort('minimal', ['none', 'high'])).toBe('none');
    expect(resolveEffort(null, ['low', 'high'])).toBe('low');
    expect(resolveEffort(null, [])).toBeNull();
    expect(resolveEffort('high', [])).toBeNull();
  });
});

describe('normalizeProviderModel length caps (A4)', () => {
  it('A4: drops an entry whose id exceeds the cap', () => {
    expect(normalizeProviderModel({ id: 'x'.repeat(MAX_MODEL_ID_CHARS + 1) })).toBeNull();
    expect(normalizeProviderModel({ id: 'x'.repeat(MAX_MODEL_ID_CHARS) })?.id).toHaveLength(MAX_MODEL_ID_CHARS);
  });

  it('A4: truncates an over-long display name but keeps the id', () => {
    const model = normalizeProviderModel({ id: 'ok/model', name: 'n'.repeat(MAX_MODEL_NAME_CHARS + 50) });
    expect(model?.id).toBe('ok/model');
    expect(model?.name).toHaveLength(MAX_MODEL_NAME_CHARS);
  });
});
