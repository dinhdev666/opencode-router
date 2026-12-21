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
  /**
   * A-04: true when this normalization actually changed the payload (model-id trim,
   * reasoning-hint removal/rewrite or usage injection). The proxy picks raw bytes vs
   * the normalized object from this flag instead of re-serializing both bodies.
   */
  changed: boolean;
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
  options: { countTokens?: boolean; plain?: boolean } = {},
): NormalizedBody {
  const next: Json = { ...body };
  let changed = false;
  // GW-11: the gateway routes and logs the trimmed model id, so the trimmed id is
  // also what the provider must receive (`" x "` would otherwise be rejected).
  if (typeof next.model === 'string' && next.model !== next.model.trim() && next.model.trim().length > 0) {
    next.model = next.model.trim();
    changed = true;
  }
  let requestedEffort = requestedEffortFor(surface, body);
  let appliedEffort: string | null = null;

  // C2: embeddings has no reasoning concept, so the reasoning hints below must never
  // rewrite (or drop) anything in an embeddings payload — those bodies are forwarded
  // byte-for-byte, like every other field the gateway does not own.
  const reasonsOn = surface !== 'embeddings' && options.plain !== true;
  if (reasonsOn && model && model.reasoning.supported === false) {
    // Non-reasoning models: providers reject unknown reasoning hints. Only a key that
    // is actually present counts as a change (`undefined` is dropped by JSON anyway).
    for (const key of ['reasoning_effort', 'reasoning', 'thinking']) {
      if (next[key] !== undefined) {
        delete next[key];
        changed = true;
      }
    }
    requestedEffort = null;
  } else if (reasonsOn && model && model.reasoning.supported) {
    const hintSurface = surface === 'chat' ? 'reasoning_effort' : surface === 'responses' ? 'reasoning' : null;
    if (hintSurface !== null && requestedEffort !== null) {
      appliedEffort = resolveEffort(
        requestedEffort,
        model.reasoning.efforts,
        model.reasoning.defaultEffort,
      );
      if (appliedEffort === null) {
        // G8: `supported: true` with an empty effort list is unmappable, so forwarding
        // the client's raw hint would reach a provider that cannot honor it. Strip only
        // the surface's own effort field; sibling options (responses `summary`) are
        // client input and stay byte-faithful.
        if (surface === 'chat') {
          if (next.reasoning_effort !== undefined) {
            delete next.reasoning_effort;
            changed = true;
          }
        } else {
          const reasoning = asJson(body.reasoning);
          if (reasoning !== null && reasoning.effort !== undefined) {
            const copy = { ...reasoning };
            delete copy.effort;
            if (Object.keys(copy).length === 0) delete next.reasoning;
            else next.reasoning = copy;
            changed = true;
          }
        }
        requestedEffort = null;
      } else if (surface === 'chat') {
        if (next.reasoning_effort !== appliedEffort) changed = true;
        next.reasoning_effort = appliedEffort;
      } else {
        if (asJson(body.reasoning)?.effort !== appliedEffort) changed = true;
        next.reasoning = { ...(asJson(body.reasoning) ?? {}), effort: appliedEffort };
      }
    }
    // messages: `thinking` is passed through untouched, the budget is authoritative.
  }

  // G18: `/v1/messages/count_tokens` is forced non-streaming, so a client `stream:true`
  // must not be forwarded verbatim to the provider's token counter.
  if (options.countTokens === true && next.stream !== undefined) {
    delete next.stream;
    changed = true;
  }

  let usageInjected = false;
  if (surface === 'chat' && options.plain !== true && options.countTokens !== true && body.stream === true) {
    const existing = asJson(body.stream_options);
    // G6: inject only when the client left `include_usage` unset; an explicit `false`
    // is the client's documented opt-out and must be forwarded unchanged (SPEC §2.5).
    if (existing === null || existing.include_usage === undefined) {
      next.stream_options = { ...(existing ?? {}), include_usage: true };
      usageInjected = true;
      changed = true;
    }
  }

  return { body: next, requestedEffort, appliedEffort, usageInjected, changed };
}
