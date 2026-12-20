import type { ModelCapabilities, ModelReasoning } from '../types.js';

export interface NormalizedModel {
  id: string;
  name: string;
  contextLength: number | null;
  maxOutputTokens: number | null;
  capabilities: ModelCapabilities;
  reasoning: ModelReasoning;
}

/** Canonical reasoning effort levels, ordered from cheapest to most expensive. */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/**
 * A4: provider catalogs are untrusted input; an unbounded model id/name would be
 * persisted and echoed by every admin/gateway response. 200 characters comfortably
 * covers real ids (`provider/family-version`) while staying header/log friendly.
 */
export const MAX_MODEL_ID_CHARS = 200;
export const MAX_MODEL_NAME_CHARS = 200;

/**
 * B-14: one metadata contract shared by `POST/PATCH /admin/api/models`, snapshot
 * import and provider-catalog normalization. The previous route/import/sync parsers
 * disagreed on entry counts, non-string items, duplicate efforts and whether
 * `defaultEffort` had to be advertised, so a route-accepted model could fail its own
 * export/import round-trip and an upstream catalog could persist unusable metadata.
 */
export const MAX_CAPABILITY_ENTRIES = 16;
export const MAX_CAPABILITY_VALUE_CHARS = 32;
export const MAX_REASONING_EFFORTS = 16;

export type StrictMetadataResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export const DEFAULT_MODEL_CAPABILITIES: ModelCapabilities = {
  tools: true,
  input: ['text'],
  output: ['text'],
  temperature: true,
};

export const DEFAULT_MODEL_REASONING: ModelReasoning = {
  supported: false,
  efforts: [],
  defaultEffort: null,
};

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function invalid<T>(error: string): StrictMetadataResult<T> {
  return { ok: false, error };
}

function strictBoolean(
  value: unknown,
  field: string,
  fallback: boolean,
): StrictMetadataResult<boolean> {
  if (value === undefined) return { ok: true, value: fallback };
  if (typeof value === 'boolean') return { ok: true, value };
  return invalid(`${field} must be true or false`);
}

function parseCapabilityList(value: unknown, field: string): StrictMetadataResult<string[]> {
  if (value === undefined) return { ok: true, value: ['text'] };
  if (!Array.isArray(value)) {
    return invalid(`${field} must be an array of at most ${MAX_CAPABILITY_ENTRIES} strings`);
  }
  if (value.length > MAX_CAPABILITY_ENTRIES) {
    return invalid(`${field} must contain at most ${MAX_CAPABILITY_ENTRIES} entries`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry: unknown = value[index];
    const at = `${field}[${index}]`;
    if (typeof entry !== 'string') return invalid(`${at} must be a string`);
    const trimmed = entry.trim();
    if (trimmed.length === 0) return invalid(`${at} must not be empty`);
    if (CONTROL_CHARS.test(trimmed)) return invalid(`${at} must not contain control characters`);
    if (trimmed.length > MAX_CAPABILITY_VALUE_CHARS) {
      return invalid(`${at} must be at most ${MAX_CAPABILITY_VALUE_CHARS} characters`);
    }
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  // An explicit empty list canonicalizes to the text default on every path (the
  // manual route already behaved this way; import used to persist an unusable []).
  return { ok: true, value: out.length > 0 ? out : ['text'] };
}

/** Strict capabilities validator: booleans only, bounded non-empty string lists, deduped. */
export function parseModelCapabilitiesStrict(
  value: unknown,
  field = 'capabilities',
): StrictMetadataResult<ModelCapabilities> {
  if (value === undefined) {
    return {
      ok: true,
      value: { tools: true, input: ['text'], output: ['text'], temperature: true },
    };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${field} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  const tools = strictBoolean(raw.tools, `${field}.tools`, true);
  if (!tools.ok) return tools;
  const temperature = strictBoolean(raw.temperature, `${field}.temperature`, true);
  if (!temperature.ok) return temperature;
  const input = parseCapabilityList(raw.input, `${field}.input`);
  if (!input.ok) return input;
  const output = parseCapabilityList(raw.output, `${field}.output`);
  if (!output.ok) return output;
  return {
    ok: true,
    value: { tools: tools.value, input: input.value, output: output.value, temperature: temperature.value },
  };
}

/**
 * Strict reasoning validator: canonical effort strings only, trimmed and deduped, at
 * most 16 raw entries, and a non-null `defaultEffort` must be advertised by the model.
 */
export function parseModelReasoningStrict(
  value: unknown,
  field = 'reasoning',
): StrictMetadataResult<ModelReasoning> {
  if (value === undefined) {
    return { ok: true, value: { supported: false, efforts: [], defaultEffort: null } };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return invalid(`${field} must be an object`);
  }
  const raw = value as Record<string, unknown>;
  const known = new Set<string>(EFFORT_LEVELS);
  const efforts: string[] = [];
  if (raw.efforts !== undefined) {
    if (!Array.isArray(raw.efforts)) {
      return invalid(`${field}.efforts must be an array of at most ${MAX_REASONING_EFFORTS} strings`);
    }
    if (raw.efforts.length > MAX_REASONING_EFFORTS) {
      return invalid(`${field}.efforts must contain at most ${MAX_REASONING_EFFORTS} entries`);
    }
    const seen = new Set<string>();
    for (let index = 0; index < raw.efforts.length; index += 1) {
      const entry: unknown = raw.efforts[index];
      const at = `${field}.efforts[${index}]`;
      if (typeof entry !== 'string') return invalid(`${at} must be a string`);
      const trimmed = entry.trim();
      if (CONTROL_CHARS.test(trimmed)) return invalid(`${at} must not contain control characters`);
      if (!known.has(trimmed)) {
        return invalid(`Unknown reasoning effort "${trimmed}" (allowed: ${EFFORT_LEVELS.join(', ')})`);
      }
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      efforts.push(trimmed);
    }
  }
  const supportedRaw = raw.supported;
  let supported: boolean;
  if (supportedRaw === undefined) supported = efforts.length > 0;
  else if (typeof supportedRaw === 'boolean') supported = supportedRaw;
  else return invalid(`${field}.supported must be true or false`);

  const defaultRaw = raw.defaultEffort ?? raw.default_effort ?? null;
  let defaultEffort: string | null = null;
  if (defaultRaw !== null) {
    if (typeof defaultRaw !== 'string') return invalid(`${field}.defaultEffort must be a string or null`);
    const trimmed = defaultRaw.trim();
    if (trimmed.length > 0) {
      if (CONTROL_CHARS.test(trimmed)) {
        return invalid(`${field}.defaultEffort must not contain control characters`);
      }
      if (!known.has(trimmed)) return invalid(`Unknown default reasoning effort "${trimmed}"`);
      if (!efforts.includes(trimmed)) {
        return invalid(`${field}.defaultEffort must be one of the advertised efforts`);
      }
      defaultEffort = trimmed;
    }
  }
  return { ok: true, value: { supported, efforts, defaultEffort } };
}

/**
 * Upstream catalogs are untrusted and may mix valid and malformed entries. The strict
 * parser decides the fast path; a malformed field is salvaged into a canonical value
 * (only known efforts, no control characters, defaults for bad booleans/lists) so the
 * synced row can always be re-imported and never carries blank/hostile metadata.
 */
export function sanitizeProviderCapabilities(value: unknown): ModelCapabilities {
  const parsed = parseModelCapabilitiesStrict(value);
  if (parsed.ok) return parsed.value;
  const raw =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const list = (input: unknown): string[] => {
    if (!Array.isArray(input)) return ['text'];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of input) {
      if (out.length >= MAX_CAPABILITY_ENTRIES) break;
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (trimmed.length === 0 || CONTROL_CHARS.test(trimmed)) continue;
      if (trimmed.length > MAX_CAPABILITY_VALUE_CHARS) continue;
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out.length > 0 ? out : ['text'];
  };
  return {
    tools: typeof raw.tools === 'boolean' ? raw.tools : true,
    input: list(raw.input),
    output: list(raw.output),
    temperature: typeof raw.temperature === 'boolean' ? raw.temperature : true,
  };
}

export function sanitizeProviderReasoning(value: unknown): ModelReasoning {
  const parsed = parseModelReasoningStrict(value);
  if (parsed.ok) return parsed.value;
  const raw =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const known = new Set<string>(EFFORT_LEVELS);
  const efforts: string[] = [];
  if (Array.isArray(raw.efforts)) {
    for (const entry of raw.efforts) {
      if (efforts.length >= MAX_REASONING_EFFORTS) break;
      if (typeof entry !== 'string') continue;
      const trimmed = entry.trim();
      if (!known.has(trimmed) || efforts.includes(trimmed)) continue;
      efforts.push(trimmed);
    }
  }
  const supported = typeof raw.supported === 'boolean' ? raw.supported : efforts.length > 0;
  const defaultRaw = raw.defaultEffort ?? raw.default_effort ?? null;
  let defaultEffort: string | null = null;
  if (typeof defaultRaw === 'string') {
    const trimmed = defaultRaw.trim();
    if (efforts.includes(trimmed)) defaultEffort = trimmed;
  }
  return { supported, efforts, defaultEffort };
}

/** Strict non-negative safe integer for model numeric metadata (sync side). */
function toSafeNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!/^\d+$/.test(text)) return null;
    const parsed = Number(text);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

/**
 * Accepts the many shapes providers use for `/v1/models` entries and produces a
 * single normalized model descriptor.
 */
export function normalizeProviderModel(raw: unknown): NormalizedModel | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const entry = raw as Record<string, unknown>;
  const rawId = typeof entry.id === 'string' ? entry.id : typeof entry.model === 'string' ? entry.model : null;
  if (rawId === null) return null;
  // B-14: trim first, then reject blank/control/over-long ids. Truncating or persisting
  // them would alias two provider models or store unusable catalog rows.
  const id = rawId.trim();
  if (id.length === 0 || CONTROL_CHARS.test(id) || id.length > MAX_MODEL_ID_CHARS) return null;

  let name = id;
  if (typeof entry.name === 'string') {
    const trimmed = entry.name.trim();
    if (trimmed.length > 0 && !CONTROL_CHARS.test(trimmed)) {
      name = trimmed.length > MAX_MODEL_NAME_CHARS ? trimmed.slice(0, MAX_MODEL_NAME_CHARS) : trimmed;
    }
  }
  return {
    id,
    name,
    // Loose parseInt used to turn "1e6" into 1 and "12abc" into 12; malformed numeric
    // metadata is now dropped to null instead of persisting a wrong value.
    contextLength: toSafeNonNegativeInt(entry.context_length ?? entry.contextLength),
    maxOutputTokens: toSafeNonNegativeInt(entry.max_output_tokens ?? entry.maxOutputTokens),
    capabilities: sanitizeProviderCapabilities(entry.capabilities),
    reasoning: sanitizeProviderReasoning(entry.reasoning),
  };
}

export function extractModels(payload: unknown): NormalizedModel[] {
  const list: unknown[] = Array.isArray(payload)
    ? payload
    : Array.isArray((payload as Record<string, unknown> | null)?.data)
      ? ((payload as Record<string, unknown>).data as unknown[])
      : Array.isArray((payload as Record<string, unknown> | null)?.models)
        ? ((payload as Record<string, unknown>).models as unknown[])
        : [];
  const out: NormalizedModel[] = [];
  for (const item of list) {
    const normalized = normalizeProviderModel(item);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Picks the closest supported effort for a model. Returns null when reasoning is
 * unsupported, otherwise the concrete level the upstream should receive.
 *
 * `defaultEffort` is the model's documented default (G16): an off-ladder request must
 * never silently disable reasoning by landing on `supported[0]` (often `none`).
 */
export function resolveEffort(
  requested: string | null,
  supported: string[],
  defaultEffort: string | null = null,
): string | null {
  if (supported.length === 0) return null;
  if (requested && supported.includes(requested)) return requested;
  if (!requested) return supported.includes('medium') ? 'medium' : (supported[0] ?? null);
  // Map by ordinal distance so `xhigh` degrades to `high` rather than `none`.
  const order = EFFORT_LEVELS as readonly string[];
  const target = order.indexOf(requested);
  if (target === -1) {
    // G16: the client asked for a level outside the canonical ladder. Prefer the
    // model's declared default, then the middle of the ladder, then the highest level
    // it advertises — asking for more reasoning must not turn reasoning off.
    if (defaultEffort !== null && supported.includes(defaultEffort)) return defaultEffort;
    if (supported.includes('medium')) return 'medium';
    return highestSupportedEffort(supported);
  }
  let best = supported[0]!;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of supported) {
    const distance = Math.abs(order.indexOf(candidate) - target);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

/** Highest advertised effort level; unknown labels rank below every canonical one. */
function highestSupportedEffort(supported: string[]): string | null {
  const order = EFFORT_LEVELS as readonly string[];
  let best: string | null = null;
  let bestIndex = -1;
  for (const effort of supported) {
    const index = order.indexOf(effort);
    if (index >= bestIndex) {
      best = effort;
      bestIndex = index;
    }
  }
  return best ?? supported[0] ?? null;
}
