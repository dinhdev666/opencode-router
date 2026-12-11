/**
 * Gateway-key limit parsing for the Keys create/edit forms. Dependency-free so the rules are
 * testable in the node vitest environment, and shared by both modals so a key cannot be
 * created with a payload the edit form would reject.
 */

import type { ApiKeyLimitsInput } from './types.js';

/** C3: the server caps, mirrored so the form can fail fast with the same wording. */
const MAX_RATE_LIMIT_RPM = 100_000;
const MAX_ALLOWED_MODELS = 200;
const MAX_ALLOWED_MODEL_CHARS = 200;

/** Splits the allowlist textarea into exact model ids (one per line, blank lines dropped). */
export function modelsFromText(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/** Renders the allowlist textarea for a key's stored list. */
export function modelsToText(models: readonly string[] | undefined): string {
  return (models ?? []).join('\n');
}

/**
 * C3: parses the request budget. Kept per-field so a rejected rate limit is reported by the
 * rate-limit field alone instead of marking the whole form invalid.
 */
export function parseRateLimitField(rateLimit: string): { rateLimitRpm: number } | { error: string } {
  const raw = rateLimit.trim();
  if (raw === '') return { rateLimitRpm: 0 };
  if (!/^\d+$/.test(raw)) return { error: 'Requests per minute must be a whole number (0 = unlimited).' };
  const rateLimitRpm = Number(raw);
  if (rateLimitRpm > MAX_RATE_LIMIT_RPM) {
    return { error: `Requests per minute must be between 0 and ${MAX_RATE_LIMIT_RPM}.` };
  }
  return { rateLimitRpm };
}

/** C3: parses the model allowlist; an empty list means every model. */
export function parseAllowedModelsField(modelsText: string): { allowedModels: string[] } | { error: string } {
  const allowedModels = modelsFromText(modelsText);
  if (allowedModels.length > MAX_ALLOWED_MODELS) {
    return { error: `List at most ${MAX_ALLOWED_MODELS} model ids.` };
  }
  const tooLong = allowedModels.find((model) => model.length > MAX_ALLOWED_MODEL_CHARS);
  if (tooLong !== undefined) {
    return { error: `Every model id must be at most ${MAX_ALLOWED_MODEL_CHARS} characters.` };
  }
  return { allowedModels };
}

/**
 * C3: validates both limit fields for the create and edit forms and builds the API payload.
 * Reports an error per field so each `<Field>` binds its own description node (C-08).
 */
export function limitsFromFields(
  rateLimit: string,
  modelsText: string,
): { limits: Required<ApiKeyLimitsInput>; errors: { rateLimit?: string; allowedModels?: string } } {
  const rate = parseRateLimitField(rateLimit);
  const models = parseAllowedModelsField(modelsText);
  return {
    limits: {
      rateLimitRpm: 'error' in rate ? 0 : rate.rateLimitRpm,
      allowedModels: 'error' in models ? [] : models.allowedModels,
    },
    errors: {
      ...('error' in rate ? { rateLimit: rate.error } : {}),
      ...('error' in models ? { allowedModels: models.error } : {}),
    },
  };
}
