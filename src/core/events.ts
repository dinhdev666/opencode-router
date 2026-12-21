import { EventEmitter } from 'node:events';
import type { RequestLogRow, Surface } from '../types.js';

export interface RequestStartEvent {
  id: string;
  ts: number;
  surface: Surface;
  model: string | null;
  stream: boolean;
  keyName: string | null;
}

export interface RequestEndEvent {
  log: RequestLogRow;
}

export interface ProviderEvent {
  providerId: string;
  state: 'ok' | 'cooldown' | 'error';
  status: number | null;
  message: string | null;
  ts: number;
}

export class EventBus extends EventEmitter {
  private listenerErrorHandler: ((error: unknown, event: string) => void) | null = null;

  constructor() {
    super();
    // Every dashboard SSE client attaches three listeners; the default cap of 10
    // would spam MaxListenersExceededWarning on busy dashboards.
    this.setMaxListeners(0);
  }

  /** Installed by the server once the Fastify logger exists. */
  setListenerErrorHandler(handler: ((error: unknown, event: string) => void) | null): void {
    this.listenerErrorHandler = handler;
  }

  /**
   * I-03: callers use these helpers instead of raw `emit()` so one throwing SSE
   * listener cannot prevent later listeners or fail the gateway/probe path.
   */
  private safeEmit(event: string, payload: unknown): void {
    for (const listener of this.rawListeners(event)) {
      try {
        const result = (listener as (this: EventBus, value: unknown) => unknown).call(this, payload);
        if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
          const then = (result as { then?: unknown }).then;
          if (typeof then === 'function') {
            void Promise.resolve(result).catch((error: unknown) => {
              this.listenerErrorHandler?.(error, event);
            });
          }
        }
      } catch (error) {
        this.listenerErrorHandler?.(error, event);
      }
    }
  }

  emitRequestStart(event: RequestStartEvent): void {
    this.safeEmit('request:start', event);
  }
  emitRequestEnd(event: RequestEndEvent): void {
    this.safeEmit('request:end', event);
  }
  emitProvider(event: ProviderEvent): void {
    this.safeEmit('provider:update', event);
  }
  onRequestStart(listener: (event: RequestStartEvent) => void): () => void {
    this.on('request:start', listener);
    return () => this.off('request:start', listener);
  }
  onRequestEnd(listener: (event: RequestEndEvent) => void): () => void {
    this.on('request:end', listener);
    return () => this.off('request:end', listener);
  }
  onProvider(listener: (event: ProviderEvent) => void): () => void {
    this.on('provider:update', listener);
    return () => this.off('provider:update', listener);
  }
}
