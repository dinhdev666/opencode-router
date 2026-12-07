import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../core/context.js';
import { ApiError, unknownEndpointMessage } from '../util/errors.js';
import { sendApiError, surfaceForUrl } from './errors.js';
import { recordRequestLog } from './logging.js';
import { gatewayState } from './preauth.js';

interface KnownRoute {
  /** Path (no query string) matcher. */
  match: (path: string) => boolean;
  methods: readonly string[];
}

/**
 * A-13: real gateway routes keyed by path, so a known path called with the wrong
 * method gets a `405` + `Allow` instead of a misleading `404 unknown_endpoint`.
 * `HEAD` is implied by `GET`, matching Fastify's exposeHeadRoutes default.
 */
const KNOWN_GATEWAY_ROUTES: readonly KnownRoute[] = [
  { match: (path) => path === '/v1/chat/completions', methods: ['POST'] },
  { match: (path) => path === '/v1/responses', methods: ['POST'] },
  { match: (path) => path === '/v1/responses/input_tokens', methods: ['POST'] },
  { match: (path) => path === '/v1/messages', methods: ['POST'] },
  { match: (path) => path === '/v1/messages/count_tokens', methods: ['POST'] },
  { match: (path) => path === '/v1/embeddings', methods: ['POST'] },
  { match: (path) => path === '/v1/models', methods: ['GET', 'HEAD'] },
  { match: (path) => path.startsWith('/v1/models/'), methods: ['GET', 'HEAD'] },
];

function knownMethodsFor(path: string): readonly string[] | null {
  for (const route of KNOWN_GATEWAY_ROUTES) {
    if (route.match(path)) return route.methods;
  }
  return null;
}

/**
 * GW-04: unknown `/v1/*` paths used to fall through to the root not-found handler,
 * which runs outside the gateway scope — so the API-key hook never ran (anonymous
 * access) and no `request_logs` row was written (SPEC §Auth, golden rule 3).
 *
 * This catch-all lives inside the authenticated gateway scope and is registered
 * last, so real routes always win. It still writes exactly one log row and answers
 * with the surface-shaped error envelope; a known path with an unsupported method
 * answers `405` plus an `Allow` header (A-13).
 */
export function registerUnknownGatewayRoutes(app: FastifyInstance, ctx: AppContext): void {
  const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const state = gatewayState(request);
    const surface = surfaceForUrl(request.url);
    const queryIndex = request.url.indexOf('?');
    const path = queryIndex === -1 ? request.url : request.url.slice(0, queryIndex);
    const allowed = knownMethodsFor(path);
    const error =
      allowed === null
        ? new ApiError('not_found_error', unknownEndpointMessage(request.method, request.url), {
            code: 'unknown_endpoint',
          })
        : new ApiError(
            'invalid_request_error',
            `${request.method} is not allowed on ${path}; supported method(s): ${allowed.join(', ')}.`,
            { status: 405, code: 'method_not_allowed' },
          );
    if (allowed !== null) reply.header('allow', allowed.join(', '));
    const userAgent = request.headers['user-agent'];
    state.logged = true;
    recordRequestLog(ctx, {
      requestId: state.requestId,
      startedAt: state.startedAt,
      key: state.key,
      model: null,
      surface,
      stream: false,
      status: error.status,
      ok: false,
      errorCode: error.code ?? error.type,
      errorMessage: error.message,
      ttfbMs: null,
      attempts: 0,
      clientIp: request.ip ?? null,
      userAgent: typeof userAgent === 'string' ? userAgent : null,
    });
    sendApiError(reply, surface, error, state.requestId);
  };

  app.all('/v1/*', handler);
  // `/v1` itself is not covered by the wildcard; it is just as unknown.
  app.all('/v1', handler);
}
