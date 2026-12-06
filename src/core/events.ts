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
  constructor() {
    super();
    // Every dashboard SSE client attaches three listeners; the default cap of 10
    // would spam MaxListenersExceededWarning on busy dashboards.
    this.setMaxListeners(0);
  }

  emitRequestStart(event: RequestStartEvent): void {
    this.emit('request:start', event);
  }
  emitRequestEnd(event: RequestEndEvent): void {
    this.emit('request:end', event);
  }
  emitProvider(event: ProviderEvent): void {
    this.emit('provider:update', event);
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