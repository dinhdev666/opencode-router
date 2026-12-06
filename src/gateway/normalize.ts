import type { Json, ModelRow, Surface } from '../types.js';
import { resolveEffort } from '../util/models.js';

export interface NormalizedBody {
  /** Body that will be forwarded upstream (reasoning hints applied/adjusted). */
  body: Json;
  /** Effort the client asked for, mapped from the surface specific field. */
  requestedEffort: string | null;
  /** Effort actually forwarded upstream (null when left to the provider default). */
  appliedEffort: string | null;
  /** True when `stream_options.include_usage` had to be injected. */
  usageInjected: boolean;
}

function asJson(value: unknown): Json | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Json;
}

/**
 * Anthropic `thinking.budget_tokens` → nearest canonical effort, used for logging
 * only: the `thinking` block itself is forwarded untouched.
 */
export function effortFromThinking(thinking: unknown): string | null {
  const config = asJson(thinking);
  if (!config) return null;
  if (config.type === 'disabled') return null;
  const rawBudget = config.budget_tokens;
  const budget =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget)
      ? rawBudget
      : typeof rawBudget === 'string'
        ? Number.parseInt(rawBudget, 10)
        : Number.NaN;
  if (!Number.isFinite(budget)) return config.type === 'enabled' ? 'medium' : null;
  if (budget <= 1024) return 'low';
  if (budget <= 4096) return 'medium';
  if (budget <= 16384) return 'high';
  return 'max';
}

/** Effort requested by the client, per surface. */
export function requestedEffortFor(surface: Surface, body: Json): string | null {
  if (surface === 'chat') {
    const effort = body.reasoning_effort;
    return typeof effort === 'string' && effort.trim().length > 0 ? effort.trim() : null;
  }
  if (surface === 'responses') {
    const reasoning = asJson(body.reasoning);
    const effort = reasoning?.effort;
    return typeof effort === 'string' && effort.trim().length > 0 ? effort.trim() : null;
  }
  return effortFromThinking(body.thinking);
}

/**
 * Applies §2.3 reasoning normalization and (for chat streaming) makes sure the
 * upstream reports usage. Mutates nothing: the returned body is a shallow copy.
 */
export function normalizeBody(
  surface: Surface,
  body: Json,
  model: ModelRow | null,
  options: { countTokens?: boolean } = {},
): NormalizedBody {
  const next: Json = { ...body };
  // GW-11: the gateway routes and logs the trimmed model id, so the trimmed id is
  // also what the provider must receive (`" x "` would otherwise be rejected).
  if (typeof next.model === 'string' && next.model !== next.model.trim() && next.model.trim().length > 0) {
    next.model = next.model.trim();
  }
  let requestedEffort = requestedEffortFor(surface, body);
  let appliedEffort: string | null = null;

  if (model && model.reasoning.supported === false) {
    // Non-reasoning models: providers reject unknown reasoning hints.
    delete next.reasoning_effort;
    delete next.reasoning;
    delete next.thinking;
    requestedEffort = null;
  } else if (model && model.reasoning.supported) {
    if (surface === 'chat' && requestedEffort !== null) {
      appliedEffort = resolveEffort(requestedEffort, model.reasoning.efforts);
      if (appliedEffort !== null) next.reasoning_effort = appliedEffort;
    } else if (surface === 'responses' && requestedEffort !== null) {
      appliedEffort = resolveEffort(requestedEffort, model.reasoning.efforts);
      if (appliedEffort !== null) next.reasoning = { ...(asJson(body.reasoning) ?? {}), effort: appliedEffort };
    }
    // messages: `thinking` is passed through untouched, the budget is authoritative.
  }

  let usageInjected = false;
  if (surface === 'chat' && options.countTokens !== true && body.stream === true) {
    const existing = asJson(body.stream_options);
    if (existing?.include_usage !== true) {
      next.stream_options = { ...(existing ?? {}), include_usage: true };
      usageInjected = true;
    }
  }

  return { body: next, requestedEffort, appliedEffort, usageInjected };
}
