import { dateTimeLocalValue, modelsToText } from './key-form.js';
import type { ApiKey } from './types.js';

const MAX_RATE_LIMIT_RPM = 100_000;
const MAX_ALLOWED_MODELS = 200;
const MAX_ALLOWED_MODEL_CHARS = 200;

export interface KeyEditFields {
  name: string;
  rateLimit: string;
  models: string;
  expiresAt: string;
}

export type KeyEditPatch = {
  name: string;
  rateLimitRpm?: number;
  allowedModels?: string[];
  expiresAt?: number | null;
};

export type KeyEditResult =
  | { patch: KeyEditPatch }
  | { errors: { name?: string; rateLimit?: string; allowedModels?: string; expiresAt?: string } };

export type KeyStatus = 'revoked' | 'expired' | 'disabled' | 'active';

/** Expiry takes precedence over the enabled pill so an expired key never reads Active. */
export function keyStatus(key: Pick<ApiKey, 'enabled' | 'revokedAt' | 'expiresAt'>, now = Date.now()): KeyStatus {
  if (key.revokedAt !== null) return 'revoked';
  if (key.expiresAt !== null && key.expiresAt <= now) return 'expired';
  return key.enabled ? 'active' : 'disabled';
}

/**
 * Builds a minimal PATCH. An unchanged stored expiry (even one already in the past) is
 * omitted, so renaming an expired key never rewrites/reactivates its credential; clearing
 * the field explicitly sends null, and a newly typed past date is rejected.
 */
export function keyEditPatch(key: ApiKey, fields: KeyEditFields, now = Date.now()): KeyEditResult {
  const errors: { name?: string; rateLimit?: string; allowedModels?: string; expiresAt?: string } = {};
  const name = fields.name.trim();
  if (!name) errors.name = 'Give the key a name so you can identify it later.';

  const rawRate = fields.rateLimit.trim();
  let rateLimitRpm = 0;
  if (rawRate !== '') {
    if (!/^\d+$/.test(rawRate) || Number(rawRate) > MAX_RATE_LIMIT_RPM) {
      errors.rateLimit = `Requests per minute must be a whole number between 0 and ${MAX_RATE_LIMIT_RPM}.`;
    } else {
      rateLimitRpm = Number(rawRate);
    }
  }

  const allowedModels = fields.models
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (allowedModels.length > MAX_ALLOWED_MODELS) {
    errors.allowedModels = `List at most ${MAX_ALLOWED_MODELS} model ids.`;
  } else if (allowedModels.some((model) => model.length > MAX_ALLOWED_MODEL_CHARS)) {
    errors.allowedModels = `Every model id must be at most ${MAX_ALLOWED_MODEL_CHARS} characters.`;
  }

  const currentLocal = dateTimeLocalValue(key.expiresAt);
  let expiresAt: number | null | undefined;
  if (fields.expiresAt.trim() === currentLocal) {
    expiresAt = undefined;
  } else if (fields.expiresAt.trim() === '') {
    expiresAt = key.expiresAt === null ? undefined : null;
  } else {
    const parsed = new Date(fields.expiresAt.trim()).getTime();
    if (!Number.isFinite(parsed)) errors.expiresAt = 'Enter a valid expiry date and time.';
    else if (parsed <= now) errors.expiresAt = 'Expiry must be in the future.';
    else expiresAt = parsed;
  }

  if (Object.keys(errors).length > 0) return { errors };
  const patch: KeyEditPatch = { name };
  if (rateLimitRpm !== key.rateLimitRpm) patch.rateLimitRpm = rateLimitRpm;
  if (allowedModels.join('\n') !== key.allowedModels.join('\n')) patch.allowedModels = allowedModels;
  if (expiresAt !== undefined) patch.expiresAt = expiresAt;
  return { patch };
}

export { modelsToText };
