import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { AppContext } from './core/context.js';
import { ApiError } from './util/errors.js';
import { registerGatewayRoutes } from './gateway/index.js';
import { registerAdminRoutes } from './admin/index.js';
import { resolveSession } from './admin/session.js';

function surfaceForUrl(url: string): 'chat' | 'responses' | 'messages' {
  if (url.startsWith('/v1/messages')) return 'messages';
  if (url.startsWith('/v1/responses')) return 'responses';
  return 'chat';
}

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

  await app.register(fastifyCookie);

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
    version: '1.0.0',
    uptimeMs: Date.now() - ctx.startedAt,
    startedAt: ctx.startedAt,
    providers: ctx.repo.listProviders().filter((provider) => provider.enabled).length,
    models: ctx.repo.enabledModelIds().length,
    apiKeys: ctx.repo.hasActiveApiKey(),
  }));

  await registerGatewayRoutes(app, ctx);
  await registerAdminRoutes(app, ctx);

  const indexHtml = join(webDist, 'index.html');
  // Shell content cache: read once, re-read only when the build changes on disk.
  let shellCache: { mtimeMs: number; html: string } | null = null;
  const readShell = (): string | null => {
    try {
      const { mtimeMs } = statSync(indexHtml);
      if (!shellCache || shellCache.mtimeMs !== mtimeMs) {
        shellCache = { mtimeMs, html: readFileSync(indexHtml, 'utf8') };
      }
      return shellCache.html;
    } catch {
      return null;
    }
  };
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
        `<!doctype html><html><head><meta charset="utf-8"><title>OpenCode Router</title></head><body style="font-family:system-ui;background:#0a0a0a;color:#eee;padding:40px"><h1>OpenCode Router</h1><p>The dashboard has not been built yet. Run <code>pnpm build:web</code> to generate <code>web/dist</code>.</p><p>API endpoints: <code>/v1/chat/completions</code>, <code>/v1/responses</code>, <code>/v1/messages</code></p></body></html>`,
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
      const error = new ApiError('not_found_error', `Unknown endpoint: ${request.method} ${request.url}`, {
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

  app.setErrorHandler(async (error, request, reply) => {
    if (error instanceof ApiError) {
      await reply.status(error.status).send(error.toJSON(surfaceForUrl(request.url)));
      return;
    }
    const failure = error as Error & { statusCode?: number; code?: string };
    const status = failure.statusCode ?? 500;
    if (status >= 500) {
      app.log.error({ err: error, url: request.url }, 'request failed');
    }
    const message = failure.message || 'Internal Server Error';
    if (request.url.startsWith('/v1/')) {
      await reply
        .status(status)
        .send(new ApiError(status >= 500 ? 'api_error' : 'invalid_request_error', message).toJSON(surfaceForUrl(request.url)));
      return;
    }
    await reply.status(status).send({ error: { message, code: failure.code ?? null } });
  });

  return app;
}