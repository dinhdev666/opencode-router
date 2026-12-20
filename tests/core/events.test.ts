import { describe, expect, it } from 'vitest';
import { EventBus } from '../../src/core/events.js';

describe('EventBus listener isolation (I-03)', () => {
  it('keeps delivering to healthy listeners when one throws and reports the failure', () => {
    const bus = new EventBus();
    const seen: string[] = [];
    const errors: string[] = [];
    bus.setListenerErrorHandler((_error, event) => errors.push(event));
    bus.onProvider(() => {
      throw new Error('broken dashboard listener');
    });
    bus.onProvider((event) => seen.push(event.providerId));

    expect(() =>
      bus.emitProvider({ providerId: 'p1', state: 'error', status: 500, message: 'boom', ts: 1 }),
    ).not.toThrow();
    expect(seen).toEqual(['p1']);
    expect(errors).toEqual(['provider:update']);
  });
});
