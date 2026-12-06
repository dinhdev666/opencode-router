import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import type { DbHandle } from '../db/index.js';
import type { Repo } from '../db/repos.js';
import type { EventBus } from './events.js';

export interface AppContext {
  config: AppConfig;
  db: DbHandle;
  repo: Repo;
  events: EventBus;
  logger: FastifyBaseLogger;
  startedAt: number;
}

let activeRequests = 0;

export function incActiveRequests(): void {
  activeRequests += 1;
}

export function decActiveRequests(): void {
  activeRequests = Math.max(0, activeRequests - 1);
}

export function getActiveRequests(): number {
  return activeRequests;
}