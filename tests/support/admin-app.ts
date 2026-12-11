/**
 * Shared harness for the admin route suites: one fastify app with a throw-away data dir,
 * signed-session cookies, the `request`/`json` inject helpers and the fixture teardown.
 * Each suite keeps its own temp-dir prefix, config overrides and app registry, so the
 * only thing shared here is the boilerplate that used to be copied five times.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type LightMyRequestResponse,
} from 'fastify';
import { registerAdminRoutes } from '../../src/admin/index.js';
import { SESSION_COOKIE, buildSessionCookie } from '../../src/admin/session.js';
import type { AppConfig } from '../../src/config.js';
import type { AppContext } from '../../src/core/context.js';
import { EventBus } from '../../src/core/events.js';
import { openDatabase, type DbHandle } from '../../src/db/index.js';
import { Repo } from '../../src/db/repos.js';
import { buildServer } from '../../src/server.js';
import { tempDataDir, testConfig } from '../helpers.js';

/** Records only the `warn`/`info` calls a suite asserts on. */
export interface CaptureLogger {
  warnings: Array<{ message: string; extra: Record<string, unknown> }>;
  infos: string[];
}

export function captureLogger(): CaptureLogger {
  return { warnings: [], infos: [] };
}

/** Minimal `FastifyBaseLogger` whose `warn`/`info` records land in `capture`. */
export function loggerFor(capture: CaptureLogger): FastifyBaseLogger {
  const record = (level: 'info' | 'warn') => (extra: unknown, message?: string) => {
    const text = message ?? (typeof extra === 'string' ? extra : String(extra));
    if (level === 'warn') capture.warnings.push({ message: text, extra: {} });
    else capture.infos.push(text);
  };
  return {
    info: record('info'),
    warn: record('warn'),
    error: () => {},
    debug: () => {},
    trace: () => {},
    fatal: () => {},
    silent: () => {},
    level: 'silent',
    child: () => loggerFor(capture),
  } as unknown as FastifyBaseLogger;
}

export interface AdminTestApp {
  app: FastifyInstance;
  ctx: AppContext;
  repo: Repo;
  handle: DbHandle;
  dataDir: string;
  /**
   * Always present, but it only records when the fixture was built with
   * `captureLogs: true`; otherwise `ctx.logger` stays the fastify `app.log`.
   */
  logger: CaptureLogger;
  /** A valid signed session cookie for direct route calls. */
  cookie(sessionId?: string): string;
  /** Real `/login` round-trip; returns the cookie header value. */
  login(password?: string): Promise<string>;
  request(
    method: string,
    url: string,
    payload?: unknown,
    cookie?: string,
    headers?: Record<string, string>,
  ): Promise<LightMyRequestResponse>;
  json<T>(
    method: string,
    url: string,
    payload?: unknown,
    cookie?: string,
    headers?: Record<string, string>,
  ): Promise<T>;
  close(): Promise<void>;
}

export interface CreateAdminAppOptions {
  /** `mkdtemp` prefix; kept per suite so temp dirs stay identifiable. */
  prefix?: string;
  /** `bodyLimit` override; omitted keeps the `testConfig` default (1024). */
  bodyLimit?: number;
  /** Extra config fields, applied last exactly like the per-file override spread. */
  config?: Partial<AppConfig>;
  /** Install a capture logger on `ctx` instead of `app.log` (see `AdminTestApp.logger`). */
  captureLogs?: boolean;
}

/**
 * Builds the superset admin app: the extra `headers` argument is optional, `cookie`
 * optionally pins the session id and `login`/`json` are available to every suite.
 */
export async function createAdminApp(options: CreateAdminAppOptions = {}): Promise<AdminTestApp> {
  const dataDir = tempDataDir(options.prefix ?? 'okr-admin-');
  const config: AppConfig = {
    ...testConfig(dataDir),
    ...(options.bodyLimit === undefined ? {} : { bodyLimit: options.bodyLimit }),
    ...options.config,
  };
  const handle = openDatabase(config);
  const repo = new Repo(handle.db);
  const capture = captureLogger();
  const ctx: AppContext = {
    config,
    db: handle,
    repo,
    events: new EventBus(),
    logger: null as never,
    startedAt: Date.now(),
  };
  const app = Fastify({ logger: false, bodyLimit: config.bodyLimit, trustProxy: config.trustProxy });
  ctx.logger = options.captureLogs === true ? loggerFor(capture) : app.log;
  await app.register(fastifyCookie);
  await registerAdminRoutes(app, ctx);

  const request = async (
    method: string,
    url: string,
    payload?: unknown,
    cookie?: string,
    headers?: Record<string, string>,
  ): Promise<LightMyRequestResponse> =>
    app.inject({
      method: method as 'GET',
      url,
      ...(payload === undefined ? {} : { payload: payload as object }),
      ...(cookie === undefined && headers === undefined
        ? {}
        : { headers: { ...(cookie === undefined ? {} : { cookie }), ...(headers ?? {}) } }),
    });

  return {
    app,
    ctx,
    repo,
    handle,
    dataDir,
    logger: capture,
    cookie(sessionId?: string): string {
      const id = sessionId ?? randomUUID();
      const session = repo.createSession({
        id,
        ttlMs: config.sessionTtlMs,
        clientIp: '127.0.0.1',
        userAgent: 'vitest',
      });
      return `${SESSION_COOKIE}=${buildSessionCookie(ctx.db.secret, session.id, session.expiresAt)}`;
    },
    async login(password = '123456'): Promise<string> {
      const response = await request('POST', '/admin/api/login', { password });
      const cookie = response.cookies.find((item) => item.name === SESSION_COOKIE);
      if (!cookie) throw new Error(`login failed: ${response.statusCode} ${response.body}`);
      return `${SESSION_COOKIE}=${cookie.value}`;
    },
    request,
    async json<T>(
      method: string,
      url: string,
      payload?: unknown,
      cookie?: string,
      headers?: Record<string, string>,
    ): Promise<T> {
      const response = await request(method, url, payload, cookie, headers);
      return JSON.parse(response.body) as T;
    },
    async close(): Promise<void> {
      await app.close();
      handle.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

export interface ShellServerFixture {
  server: FastifyInstance;
  ctx: AppContext;
  dataDir: string;
  close(): Promise<void>;
}

export interface CreateShellServerOptions {
  /** `mkdtemp` prefix; kept per suite so temp dirs stay identifiable. */
  prefix?: string;
  /** Contents written to `web/dist/index.html` (the fake built shell). */
  shell: string;
}

/**
 * Boots the real `buildServer` against a throw-away data dir containing a fake
 * `web/dist` shell (index.html + one asset) for the dashboard-gate tests.
 */
export async function createShellServer(options: CreateShellServerOptions): Promise<ShellServerFixture> {
  const dataDir = tempDataDir(options.prefix ?? 'okr-shell-');
  const webDist = join(dataDir, 'web');
  mkdirSync(join(webDist, 'assets'), { recursive: true });
  writeFileSync(join(webDist, 'index.html'), options.shell);
  writeFileSync(join(webDist, 'assets', 'app.js'), 'console.log("app")');
  const config: AppConfig = { ...testConfig(dataDir), webDistDir: webDist };
  const handle = openDatabase(config);
  const ctx: AppContext = {
    config,
    db: handle,
    repo: new Repo(handle.db),
    events: new EventBus(),
    logger: null as never,
    startedAt: Date.now(),
  };
  const server = await buildServer(ctx);
  // `buildServer` already assigns `ctx.logger = app.log`; kept explicit for the suites
  // that relied on the server instance's logger.
  ctx.logger = server.log;
  return {
    server,
    ctx,
    dataDir,
    async close(): Promise<void> {
      await server.close();
      ctx.db.db.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
