import type { IncomingHttpHeaders } from 'node:http';
import type { AppContext } from '../core/context.js';
import type { ApiKeyRow } from '../types.js';
import { ApiError } from '../util/errors.js';

export const NO_API_KEY_MESSAGE =
  'No gateway API key configured. Create one in the dashboard (API Keys tab).';

/**
 * Reads the gateway key from `Authorization: Bearer <key>` or `x-api-key`.
 * GW-13: any other `Authorization` scheme (Basic, Digest, a bare token) is treated
 * as absent instead of being used verbatim as the key — SPEC §Auth documents
 * `Bearer` or `x-api-key` only.
 */
export function extractApiKey(headers: IncomingHttpHeaders): string | null {
  const authorization = headers.authorization;
  if (typeof authorization === 'string' && authorization.trim().length > 0) {
    const match = /^bearer\s+(.+)$/i.exec(authorization.trim());
    const token = match?.[1]?.trim() ?? '';
    if (token.length > 0) return token;
  }
  const headerKey = headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 0) return headerKey.trim();
  if (Array.isArray(headerKey) && headerKey.length > 0) {
    const first = headerKey[0];
    if (typeof first === 'string' && first.trim().length > 0) return first.trim();
  }
  return null;
}

/**
 * Mandatory gateway authentication. Throws an ApiError (401) when the gateway has
 * no active key at all, when the header is missing, or when the key is unknown,
 * disabled or revoked. Touches the key row on success.
 */
export function authenticate(ctx: AppContext, headers: IncomingHttpHeaders): ApiKeyRow {
  if (!ctx.repo.hasActiveApiKey()) {
    throw new ApiError('authentication_error', NO_API_KEY_MESSAGE, { code: 'no_api_key_configured' });
  }
  const provided = extractApiKey(headers);
  if (!provided) {
    throw new ApiError(
      'authentication_error',
      'Missing API key. Send "Authorization: Bearer <key>" or "x-api-key: <key>".',
      { code: 'missing_api_key' },
    );
  }
  const key = ctx.repo.findApiKeyByPlaintext(provided);
  if (!key || !key.enabled || key.revokedAt !== null) {
    throw new ApiError('authentication_error', 'Invalid, disabled or revoked API key.', {
      code: 'invalid_api_key',
    });
  }
  ctx.repo.touchApiKey(key.id);
  return key;
}
