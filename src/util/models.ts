import type { ModelCapabilities, ModelReasoning } from '../types.js';

export interface NormalizedModel {
  id: string;
  name: string;
  contextLength: number | null;
  maxOutputTokens: number | null;
  capabilities: ModelCapabilities;
  reasoning: ModelReasoning;
}

export const DEFAULT_CAPABILITIES: ModelCapabilities = {
  tools: true,
  input: ['text'],
  output: ['text'],
  temperature: true,
};

export const DEFAULT_REASONING: ModelReasoning = { supported: false, efforts: [], defaultEffort: null };

/** Canonical reasoning effort levels, ordered from cheapest to most expensive. */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function toArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

/**
 * Accepts the many shapes providers use for `/v1/models` entries and produces a
 * single normalized model descriptor.
 */
export function normalizeProviderModel(raw: unknown): NormalizedModel | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const entry = raw as Record<string, unknown>;
  const id = typeof entry.id === 'string' ? entry.id : typeof entry.model === 'string' ? entry.model : null;
  if (!id) return null;

  const capsRaw = (entry.capabilities ?? {}) as Record<string, unknown>;
  const capabilities: ModelCapabilities = {
    tools: typeof capsRaw.tools === 'boolean' ? capsRaw.tools : true,
    input: toArray(capsRaw.input).length > 0 ? toArray(capsRaw.input) : ['text'],
    output: toArray(capsRaw.output).length > 0 ? toArray(capsRaw.output) : ['text'],
    temperature: typeof capsRaw.temperature === 'boolean' ? capsRaw.temperature : true,
  };

  const reasoningRaw = (entry.reasoning ?? {}) as Record<string, unknown>;
  const efforts = toArray(reasoningRaw.efforts).filter((effort) => effort.length > 0);
  const defaultEffort =
    typeof reasoningRaw.default_effort === 'string'
      ? reasoningRaw.default_effort
      : typeof reasoningRaw.defaultEffort === 'string'
        ? reasoningRaw.defaultEffort
        : null;
  const reasoning: ModelReasoning = {
    supported: typeof reasoningRaw.supported === 'boolean' ? reasoningRaw.supported : efforts.length > 0,
    efforts,
    defaultEffort,
  };

  return {
    id,
    name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : id,
    contextLength: toNumber(entry.context_length ?? entry.contextLength),
    maxOutputTokens: toNumber(entry.max_output_tokens ?? entry.maxOutputTokens),
    capabilities,
    reasoning,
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
 */
export function resolveEffort(requested: string | null, supported: string[]): string | null {
  if (supported.length === 0) return null;
  if (requested && supported.includes(requested)) return requested;
  if (!requested) return supported.includes('medium') ? 'medium' : (supported[0] ?? null);
  // Map by ordinal distance so `xhigh` degrades to `high` rather than `none`.
  const order = EFFORT_LEVELS as readonly string[];
  const target = order.indexOf(requested);
  if (target === -1) return supported[0] ?? null;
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
