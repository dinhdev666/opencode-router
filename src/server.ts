import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { AppContext } from './core/context.js';
import { ApiError, unknownEndpointMessage } from './util/errors.js';
import { safeEqual } from './util/crypto.js';
import { METRICS_CONTENT_TYPE, renderPrometheusMetrics } from './admin/metrics.js';
import { registerGatewayRoutes } from './gateway/index.js';
import { surfaceForUrl } from './gateway/errors.js';
import { rememberInlineScriptHashes, securityHeaders } from './gateway/security-headers.js';
import { registerAdminRoutes } from './admin/index.js';
import { resolveSession } from './admin/session.js';
import { APP_VERSION } from './version.js';
import { isDraining } from './core/context.js';

export async function buildServer(ctx: AppContext): Promise<FastifyInstance> {
  const app = Fastify({
    logger: {
      level: ctx.config.logLevel,
      transport:
        process.env.NODE_ENV === 'production'
          ? undefined
          : { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss', ignore: 'pid,hostname' } },
    },
    bodyLimit: ctx.config.bodyLimit,
    trustProxy: ctx.config.trustProxy,
    routerOptions: { ignoreTrailingSlash: true },
  });
  ctx.logger = app.log;
  ctx.events.setListenerErrorHandler((error, event) => {
    app.log.warn({ err: error, event }, 'event listener threw');
  });

  await app.register(fastifyCookie);

  // A17 + A7: the same header policy is used by this hook and by the router-owned
  // `writeHead` calls of hijacked `/v1/*` replies (see `gateway/security-headers.ts`),
  // so a proxied/streamed response carries the identical static headers.
  // `cache-control: no-store` is scoped to `/admin/api/*` (session-scoped data).
  app.addHook('onSend', async (request, reply, payload) => {
    for (const [name, value] of Object.entries(securityHeaders())) reply.header(name, value);
    if (request.url.startsWith('/admin/api/')) reply.header('cache-control', 'no-store');
    return payload;
  });

  // B-16: register the root error handler before every route/plugin. Registering it
  // after `/health` and `/metrics` was observed to leave those routes on Fastify's
  // default envelope, which echoed the raw SQLite/driver message to the client.
  // The `/v1` and `/admin` scopes set their own handlers and still override this one.
  app.setErrorHandler(async (error, request, reply) => {
    if (error instanceof ApiError) {
      // Authored errors carry client-safe text for both 4xx and any authored 5xx.
      await reply.status(error.status).send(error.toJSON(surfaceForUrl(request.url)));
      return;
    }
    const failure = error as Error & { statusCode?: number; code?: string };
    const reported = failure.statusCode;
    const status = typeof reported === 'number' && reported >= 400 && reported <= 599 ? reported : 500;
    if (status >= 500) {
      // Unexpected 5xx: detail stays in the server log, never in the response.
      app.log.error({ err: error, url: request.url }, 'request failed');
      if (request.url.startsWith('/v1/')) {
        await reply
          .status(status)
          .send(
            new ApiError('api_error', 'Internal server error.', {
              status,
              code: 'internal_error',
            }).toJSON(surfaceForUrl(request.url)),
          );
        return;
      }
      await reply.status(status).send({
        error: { message: 'Internal server error', code: 'internal_error' },
      });
      return;
    }
    const message = failure.message || 'Invalid request';
    if (request.url.startsWith('/v1/')) {
      await reply
        .status(status)
        .send(new ApiError('invalid_request_error', message).toJSON(surfaceForUrl(request.url)));
      return;
    }
    await reply.status(status).send({ error: { message, code: failure.code ?? null } });
  });

  const webDist = ctx.config.webDistDir;
  if (!existsSync(webDist)) {
    mkdirSync(webDist, { recursive: true });
  }
  await app.register(fastifyStatic, {
    root: webDist,
    prefix: '/',
    wildcard: false,
    decorateReply: true,
    index: false,
    // The dashboard shell is gated server-side for every path that serves it, so
    // `/index.html` must never be answered by the static handler (which has no
    // session check). Unknown shell paths fall through to the gated not-found
    // handler; `sendSpa` below reads the file after the gate instead.
    allowedPath: (pathname: string): boolean => pathname !== '/index.html' && pathname !== '/',
  });

  app.get('/health', async () => ({
    status: 'ok',
    name: 'OpenCode Router',
    version: APP_VERSION,
    uptimeMs: Date.now() - ctx.startedAt,
    startedAt: ctx.startedAt,
    providers: ctx.repo.listProviders().filter((provider) => provider.enabled).length,
    models: ctx.repo.countEnabledModels(),
    apiKeys: ctx.repo.hasActiveApiKey(),
  }));

  app.get('/ready', async (_request, reply) => {
    const reasons: string[] = [];
    try {
      ctx.db.db.prepare('SELECT 1').get();
    } catch {
      reasons.push('database_unavailable');
    }
    if (isDraining()) reasons.push('draining');
    let configured = false;
    try {
      configured =
        ctx.repo.hasActiveApiKey() &&
        ctx.repo.countEnabledModels() > 0 &&
        ctx.repo.listProviders().some((provider) => provider.enabled);
    } catch {
      reasons.push('configuration_unavailable');
    }
    if (!configured && !reasons.includes('configuration_unavailable')) reasons.push('gateway_not_configured');
    reply.header('cache-control', 'no-store');
    if (reasons.length > 0) {
      await reply.status(503).send({ ready: false, reasons });
      return;
    }
    await reply.send({ ready: true });
  });

  // C4: Prometheus scrape endpoint. Opt-in through `METRICS_TOKEN`; without a token the
  // route answers 404 (not 401) so an unconfigured deployment does not advertise it, and
  // the token is compared in constant time. Nothing here touches the gateway log.
  app.get('/metrics', async (request, reply) => {
    const expected = ctx.config.metricsToken;
    if (expected === null) {
      await reply.status(404).send({ error: { message: 'Not found', code: 'not_found' } });
      return;
    }
    const header = request.headers.authorization;
    const bearer = typeof header === 'string' ? /^bearer\s+(.+)$/i.exec(header.trim())?.[1]?.trim() : undefined;
    const rawToken = request.headers['x-metrics-token'];
    const provided = bearer ?? (typeof rawToken === 'string' ? rawToken.trim() : undefined);
    if (provided === undefined || provided.length === 0 || !safeEqual(provided, expected)) {
      reply.header('www-authenticate', 'Bearer realm="opencode-router-metrics"');
      await reply
        .status(401)
        .send({ error: { message: 'Invalid or missing metrics token.', code: 'unauthorized' } });
      return;
    }
    await reply.header('cache-control', 'no-store').type(METRICS_CONTENT_TYPE).send(renderPrometheusMetrics(ctx));
  });

  await registerGatewayRoutes(app, ctx);
  await registerAdminRoutes(app, ctx);

  const indexHtml = join(webDist, 'index.html');
  // Shell content cache: read once, re-read only when the build changes on disk.
  let shellCache: { mtimeMs: number; html: string } | null = null;
  const readShell = (): string | null => {
    try {
      const { mtimeMs } = statSync(indexHtml);
      if (!shellCache || shellCache.mtimeMs !== mtimeMs) {
        const html = readFileSync(indexHtml, 'utf8');
        shellCache = { mtimeMs, html };
        // The CSP must authorise exactly the inline scripts of the shell on disk.
        rememberInlineScriptHashes(html);
      }
      return shellCache.html;
    } catch {
      return null;
    }
  };
  // Prime the shell (and therefore the CSP hashes) so the very first HTML response is
  // already covered even if it is not the one that reads the file.
  readShell();
  const sendSpa = async (_request: unknown, reply: import('fastify').FastifyReply): Promise<void> => {
    const html = existsSync(indexHtml) ? readShell() : null;
    if (html !== null) {
      await reply.status(200).type('text/html; charset=utf-8').send(html);
      return;
    }
    await reply
      .status(200)
      .type('text/html; charset=utf-8')
      .send(
        `<!doctype html><html><head><meta charset="utf-8"><title>OpenCode Router</title></head><body style="font-family:system-ui;background:#0a0a0a;color:#eee;padding:40px"><h1>OpenCode Router</h1><p>The dashboard has not been built yet. Run <code>pnpm build:web</code> to generate <code>web/dist</code>.</p><p>API endpoints: <code>/v1/chat/completions</code>, <code>/v1/responses</code>, <code>/v1/responses/input_tokens</code>, <code>/v1/messages</code>, <code>/v1/messages/count_tokens</code>, <code>/v1/embeddings</code>, <code>/v1/models</code></p></body></html>`,
      );
  };

  // "/" always sends the operator to the dashboard; the dashboard itself is gated
  // server-side so the shell is never served without a valid session.
  app.get('/', async (_request, reply) => {
    await reply.redirect('/dashboard', 302);
  });

  app.get('/login', sendSpa);
  app.get('/dashboard', async (request, reply) => {
    if (!resolveSession(ctx, request)) {
      await reply.redirect('/login', 302);
      return;
    }
    await sendSpa(request, reply);
  });
  app.get('/dashboard/*', async (request, reply) => {
    if (!resolveSession(ctx, request)) {
      await reply.redirect('/login', 302);
      return;
    }
    await sendSpa(request, reply);
  });
  app.get('/assets/*', async (request, reply) => {
    const wildcard = (request.params as { '*': string })['*'];
    const filePath = resolve(webDist, 'assets', wildcard);
    // Directory containment check: a prefix test would also accept sibling
    // directories such as `web/dist-evil`.
    const relativePath = relative(webDist, filePath);
    if (relativePath.startsWith('..') || isAbsolute(relativePath) || !existsSync(filePath)) {
      await reply.status(404).send({ error: { message: 'Not found', type: 'not_found_error' } });
      return;
    }
    await reply.sendFile(`assets/${wildcard}`);
  });

  app.setNotFoundHandler(async (request, reply) => {
    if (request.url.startsWith('/v1/')) {
      const error = new ApiError('not_found_error', unknownEndpointMessage(request.method, request.url), {
        code: 'unknown_endpoint',
      });
      await reply.status(404).send(error.toJSON(surfaceForUrl(request.url)));
      return;
    }
    if (request.url.startsWith('/admin/api/')) {
      await reply.status(404).send({ error: { message: 'Not found', code: 'not_found' } });
      return;
    }
    // The dashboard shell is gated server-side for every path that serves it.
    if (!resolveSession(ctx, request)) {
      await reply.redirect('/login', 302);
      return;
    }
    await sendSpa(request, reply);
  });

  return app;
}
