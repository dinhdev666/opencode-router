import type { IncomingHttpHeaders } from 'node:http';
import type { AppContext } from '../core/context.js';
import type { ApiKeyRow } from '../types.js';
import { ApiError } from '../util/errors.js';

const NO_API_KEY_MESSAGE =
  'No gateway API key configured. Create one in the dashboard (API Keys tab).';

/**
 * G19: `last_used_at`/`request_count` are dashboard-only metadata; the per-request
 * audit trail is `request_logs`, so one `UPDATE api_keys` per key per 30 s is enough
 * for the hot path (same idea as the admin session touch throttle).
 */
const API_KEY_TOUCH_INTERVAL_MS = 30_000;
/** Upper bound on tracked key ids; elapsed entries are dropped once it is exceeded. */
const API_KEY_TOUCH_CACHE_MAX = 4_096;
const lastTouchedAt = new Map<string, number>();

/** Test seam (and settings-restore hook) for the touch throttle. */
export function resetApiKeyTouchThrottle(): void {
  lastTouchedAt.clear();
}

function touchApiKeyThrottled(ctx: AppContext, keyId: string): void {
  const now = Date.now();
  const previous = lastTouchedAt.get(keyId);
  if (previous !== undefined && now - previous < API_KEY_TOUCH_INTERVAL_MS) return;
  ctx.repo.touchApiKey(keyId);
  // Record after a successful write: a throwing UPDATE must not suppress the next
  // window of touches.
  lastTouchedAt.set(keyId, now);
  if (lastTouchedAt.size > API_KEY_TOUCH_CACHE_MAX) {
    for (const [id, at] of lastTouchedAt) {
      if (now - at >= API_KEY_TOUCH_INTERVAL_MS) lastTouchedAt.delete(id);
    }
  }
}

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
 * disabled or revoked. Touches the key row on success at most once per 30 s (G19).
 */
export function authenticate(ctx: AppContext, headers: IncomingHttpHeaders): ApiKeyRow {
  const provided = extractApiKey(headers);
  if (!provided) {
    if (!ctx.repo.hasActiveApiKey()) {
      throw new ApiError('authentication_error', NO_API_KEY_MESSAGE, { code: 'no_api_key_configured' });
    }
    throw new ApiError(
      'authentication_error',
      'Missing API key. Send "Authorization: Bearer <key>" or "x-api-key: <key>".',
      { code: 'missing_api_key' },
    );
  }
  const key = ctx.repo.findApiKeyByPlaintext(provided);
  if (!key) {
    if (!ctx.repo.hasActiveApiKey()) {
      throw new ApiError('authentication_error', NO_API_KEY_MESSAGE, { code: 'no_api_key_configured' });
    }
    throw new ApiError('authentication_error', 'Invalid, disabled or revoked API key.', {
      code: 'invalid_api_key',
    });
  }
  if (!key.enabled || key.revokedAt !== null) {
    throw new ApiError('authentication_error', 'Invalid, disabled or revoked API key.', {
      code: 'invalid_api_key',
    });
  }
  if (key.expiresAt !== null && key.expiresAt <= Date.now()) {
    throw new ApiError('authentication_error', 'This API key has expired.', {
      code: 'key_expired',
    });
  }
  touchApiKeyThrottled(ctx, key.id);
  return key;
}
