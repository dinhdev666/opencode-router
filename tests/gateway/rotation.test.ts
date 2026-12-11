import { beforeEach, describe, expect, it } from 'vitest';
import { orderProviders, parseRotationStrategy, resetRotationCursor } from '../../src/gateway/rotation.js';
import { provider } from '../helpers.js';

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

  it('A-15: produces the exact permutation for an injected RNG sequence', () => {
    const candidates = [provider('a'), provider('b'), provider('c'), provider('d')];
    const rotation = orderProviders(candidates, 0, 'random', { random: () => 0 });
    // Fisher-Yates with random() === 0 swaps every index with 0: d,c,b,a -> b,c,d,a.
    expect(ids(rotation.candidates)).toEqual(['b', 'c', 'd', 'a']);

    const sequence = [0.9, 0.2, 0.5];
    let index = 0;
    const second = orderProviders(candidates, 0, 'random', { random: () => sequence[index++] ?? 0 });
    expect(ids(second.candidates)).toEqual(['c', 'b', 'a', 'd']);
  });

  it('A-15: still applies cooldown skipping and fallback with an injected RNG', () => {
    const now = 1_000_000;
    const warm = orderProviders(
      [provider('warm'), provider('cool', { cooldownUntil: now + 5_000 })],
      now,
      'random',
      { random: () => 0 },
    );
    expect(warm.cooldownFallback).toBe(false);
    expect(ids(warm.candidates)).toEqual(['warm']);

    const fallback = orderProviders(
      [
        provider('late', { cooldownUntil: now + 60_000 }),
        provider('soon', { cooldownUntil: now + 1_000 }),
      ],
      now,
      'random',
      { random: () => 0 },
    );
    expect(fallback.cooldownFallback).toBe(true);
    expect(ids(fallback.candidates)).toEqual(['soon', 'late']);
  });

  it('A-15: production default still uses Math.random and shuffles a copy', () => {
    const candidates = [provider('a'), provider('b'), provider('c')];
    const rotation = orderProviders(candidates, 0, 'random');
    expect(ids(rotation.candidates).sort()).toEqual(['a', 'b', 'c']);
    expect(ids(candidates)).toEqual(['a', 'b', 'c']);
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

describe('orderProviders model ownership (G3)', () => {
  beforeEach(() => resetRotationCursor(0));

  it('G3: tries the model owner first and keeps the other providers as failover', () => {
    const candidates = [provider('a'), provider('b'), provider('c')];
    const rotation = orderProviders(candidates, 0, 'round-robin', { ownerProviderId: 'c' });
    expect(ids(rotation.candidates)).toEqual(['c', 'a', 'b']);
  });

  it('G3: keeps the strategy order when the owner is not an enabled candidate', () => {
    const candidates = [provider('a'), provider('b', { enabled: false }), provider('c')];
    const rotation = orderProviders(candidates, 0, 'priority', { ownerProviderId: 'b' });
    expect(ids(rotation.candidates)).toEqual(['a', 'c']);
  });

  it('G3: null owner keeps the pure rotation', () => {
    const candidates = [provider('a'), provider('b')];
    expect(ids(orderProviders(candidates, 0, 'priority', { ownerProviderId: null }).candidates)).toEqual(['a', 'b']);
    resetRotationCursor(0);
    expect(ids(orderProviders(candidates, 0, 'round-robin').candidates)).toEqual(['a', 'b']);
  });

  it('G3: a cooling owner is still skipped in favour of a warm provider', () => {
    const now = 1_000_000;
    const rotation = orderProviders(
      [provider('owner', { cooldownUntil: now + 5_000 }), provider('other')],
      now,
      'priority',
      { ownerProviderId: 'owner' },
    );
    expect(ids(rotation.candidates)).toEqual(['other']);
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
