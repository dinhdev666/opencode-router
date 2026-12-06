import { beforeEach, describe, expect, it } from 'vitest';
import { orderProviders, parseRotationStrategy, resetRotationCursor } from '../src/gateway/rotation.js';
import { provider } from './helpers.js';

const ids = (providers: Array<{ id: string }>): string[] => providers.map((entry) => entry.id);

describe('orderProviders round-robin', () => {
  beforeEach(() => resetRotationCursor(0));

  it('rotates the start position and advances the cursor', () => {
    const candidates = [provider('a'), provider('b'), provider('c')];
    expect(ids(orderProviders(candidates, 0, 'round-robin').candidates)).toEqual(['a', 'b', 'c']);
    expect(ids(orderProviders(candidates, 0, 'round-robin').candidates)).toEqual(['b', 'c', 'a']);
    expect(ids(orderProviders(candidates, 0, 'round-robin').candidates)).toEqual(['c', 'a', 'b']);
    expect(ids(orderProviders(candidates, 0, 'round-robin').candidates)).toEqual(['a', 'b', 'c']);
  });

  it('honours a manually reset cursor', () => {
    const candidates = [provider('a'), provider('b'), provider('c')];
    resetRotationCursor(2);
    expect(ids(orderProviders(candidates, 0, 'round-robin').candidates)).toEqual(['c', 'a', 'b']);
  });
});

describe('orderProviders priority', () => {
  beforeEach(() => resetRotationCursor(0));

  it('keeps the repo order and ignores the cursor', () => {
    resetRotationCursor(2);
    const candidates = [provider('a', { priority: 1 }), provider('b', { priority: 2 }), provider('c', { priority: 3 })];
    expect(ids(orderProviders(candidates, 0, 'priority').candidates)).toEqual(['a', 'b', 'c']);
    expect(ids(orderProviders(candidates, 0, 'priority').candidates)).toEqual(['a', 'b', 'c']);
  });
});

describe('orderProviders random', () => {
  it('returns every candidate exactly once', () => {
    const candidates = [provider('a'), provider('b'), provider('c'), provider('d')];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const ordered = orderProviders(candidates, 0, 'random').candidates;
      expect(ordered).toHaveLength(4);
      expect(ids(ordered).sort()).toEqual(['a', 'b', 'c', 'd']);
    }
  });
});

describe('orderProviders cooldown handling', () => {
  const now = 1_000_000;

  it('skips cooling providers while any candidate is warm', () => {
    const rotation = orderProviders(
      [provider('warm'), provider('cool', { cooldownUntil: now + 5_000 })],
      now,
      'priority',
    );
    expect(rotation.cooldownFallback).toBe(false);
    expect(ids(rotation.candidates)).toEqual(['warm']);
  });

  it('falls back to the least-cooling candidate when every one is cooling', () => {
    const rotation = orderProviders(
      [
        provider('late', { cooldownUntil: now + 60_000 }),
        provider('soon', { cooldownUntil: now + 1_000 }),
        provider('mid', { cooldownUntil: now + 5_000 }),
      ],
      now,
      'priority',
    );
    expect(rotation.cooldownFallback).toBe(true);
    expect(ids(rotation.candidates)).toEqual(['soon', 'mid', 'late']);
  });

  it('treats an elapsed cooldown as warm', () => {
    const rotation = orderProviders([provider('expired', { cooldownUntil: now - 1 })], now, 'priority');
    expect(rotation.cooldownFallback).toBe(false);
    expect(ids(rotation.candidates)).toEqual(['expired']);
  });
});

describe('orderProviders candidate set', () => {
  it('ignores disabled providers', () => {
    const rotation = orderProviders([provider('on'), provider('off', { enabled: false })], 0, 'priority');
    expect(ids(rotation.candidates)).toEqual(['on']);
  });

  it('returns an empty rotation when nothing is enabled', () => {
    expect(orderProviders([provider('off', { enabled: false })], 0, 'priority')).toEqual({
      candidates: [],
      cooldownFallback: false,
    });
    expect(orderProviders([], 0, 'priority')).toEqual({ candidates: [], cooldownFallback: false });
  });
});

describe('parseRotationStrategy', () => {
  it('accepts the three documented strategies', () => {
    expect(parseRotationStrategy('round-robin')).toBe('round-robin');
    expect(parseRotationStrategy('priority')).toBe('priority');
    expect(parseRotationStrategy('random')).toBe('random');
  });

  it('falls back to round-robin for missing or unknown values', () => {
    expect(parseRotationStrategy(null)).toBe('round-robin');
    expect(parseRotationStrategy('')).toBe('round-robin');
    expect(parseRotationStrategy('least-busy')).toBe('round-robin');
  });
});
