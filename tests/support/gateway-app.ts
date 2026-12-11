import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AppConfig } from '../../src/config.js';
import type { AppContext } from '../../src/core/context.js';
import { EventBus } from '../../src/core/events.js';
import { registerGatewayRoutes } from '../../src/gateway/index.js';
import { testConfig, type TestDb } from '../helpers.js';

/**
 * Shared gateway-app boot and request helpers.
 *
 * Each suite used to inline the same Fastify/AppContext wiring; the copies differed in
 * whether they mirrored `bodyLimit` onto Fastify, which root hooks they added and how they
 * seeded providers. Those knobs stay opt-in so a boot is line-for-line what it was.
 */

export interface GatewayAppOptions {
  db: TestDb;
  /** Defaults to `testConfig(db.dataDir)`. */
  config?: AppConfig;
  /** Defaults to a fresh bus; pass one in to subscribe before the app is built. */
  events?: EventBus;
  /** Mirror the config's body limit onto Fastify (the suites that assert 413 behaviour). */
  bodyLimit?: boolean;
  /** Root-scope hook registration, inherited by the encapsulated gateway scope. */
  beforeRoutes?: (app: FastifyInstance) => void;
}

export interface GatewayApp {
  app: FastifyInstance;
  ctx: AppContext;
  origin: string;
  port: number;
}

export async function buildGatewayApp(options: GatewayAppOptions): Promise<GatewayApp> {
  const config = options.config ?? testConfig(options.db.dataDir);
  const app = Fastify(options.bodyLimit === true ? { logger: false, bodyLimit: config.bodyLimit } : { logger: false });
  options.beforeRoutes?.(app);
  const ctx: AppContext = {
    config,
    db: options.db.handle,
    repo: options.db.repo,
    events: options.events ?? new EventBus(),
    logger: app.log,
    startedAt: Date.now(),
  };
  await registerGatewayRoutes(app, ctx);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as AddressInfo;
  return { app, ctx, origin: `http://127.0.0.1:${port}`, port };
}

export function seedProvider(db: TestDb, id: string, baseUrl: string, priority: number, apiKey = 'sk-provider'): void {
  db.repo.createProvider({ id, name: id, baseUrl, apiKey, priority });
}

/**
 * Authenticated gateway request. An existing `authorization` header wins (the suites that
 * assert non-Bearer schemes rely on it); `null` sends the request anonymously.
 */
export function gatewayFetch(origin: string, apiKey: string | null, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (apiKey !== null && !headers.has('authorization')) headers.set('authorization', `Bearer ${apiKey}`);
  if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${origin}${path}`, { ...init, headers });
}

/** `{"model":"test/model","messages":[{"role":"user","content":"ping"}]}` plus a patch. */
export function chatBody(patch: Record<string, unknown> = {}): string {
  return JSON.stringify({ model: 'test/model', messages: [{ role: 'user', content: 'ping' }], ...patch });
}

/** The same message with an explicit model. */
export function chatBodyForModel(model = 'test/model'): string {
  return JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] });
}
