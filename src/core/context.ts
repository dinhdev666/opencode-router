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
  /**
   * O01: short-lived memo for the Prometheus exposition. `renderPrometheusMetrics` runs the
   * same expensive window aggregate as `/admin/api/stats` (which already caches it for 2 s),
   * so a scraper hitting `/metrics` repeatedly must not re-sort the window's latencies on
   * every scrape. Owned by `src/admin/metrics.ts`; optional so a bare test context needs no
   * setup.
   */
  metricsCache?: { at: number; text: string };
}

let activeRequests = 0;
let draining = false;

export function incActiveRequests(): void {
  activeRequests += 1;
}

export function decActiveRequests(): void {
  activeRequests = Math.max(0, activeRequests - 1);
}

export function getActiveRequests(): number {
  return activeRequests;
}

export function setDraining(value: boolean): void {
  draining = value;
}

export function isDraining(): boolean {
  return draining;
}
