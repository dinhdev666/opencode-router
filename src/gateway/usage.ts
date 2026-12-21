import type { Usage } from '../types.js';
import { EMPTY_USAGE } from '../types.js';

export function emptyUsage(): Usage {
  return { ...EMPTY_USAGE };
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function nestedNumber(value: unknown, key: string): number | undefined {
  if (!value || typeof value !== 'object') return undefined;
  return finiteNumber((value as Record<string, unknown>)[key]);
}

/**
 * Tolerates OpenAI (`prompt_tokens`/`completion_tokens`), Anthropic
 * (`input_tokens`/`output_tokens`, `cache_read_input_tokens`,
 * `cache_creation_input_tokens`) and Responses (`input_tokens`/`output_tokens`,
 * `*_tokens_details`) usage objects. Missing fields are simply absent.
 */
export function usageFromPayload(value: unknown): Partial<Usage> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const out: Partial<Usage> = {};

  const input = finiteNumber(raw.input_tokens) ?? finiteNumber(raw.prompt_tokens);
  const output = finiteNumber(raw.output_tokens) ?? finiteNumber(raw.completion_tokens);
  const total = finiteNumber(raw.total_tokens);
  const reasoning =
    nestedNumber(raw.completion_tokens_details, 'reasoning_tokens') ??
    nestedNumber(raw.output_tokens_details, 'reasoning_tokens') ??
    finiteNumber(raw.reasoning_tokens);
  const cached =
    nestedNumber(raw.prompt_tokens_details, 'cached_tokens') ??
    nestedNumber(raw.input_tokens_details, 'cached_tokens');
  const cacheRead = finiteNumber(raw.cache_read_input_tokens);
  const cacheCreation = finiteNumber(raw.cache_creation_input_tokens);

  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  if (total !== undefined) out.totalTokens = total;
  if (reasoning !== undefined) out.reasoningTokens = reasoning;
  if (cached !== undefined) out.cachedTokens = cached;
  else if (cacheRead !== undefined || cacheCreation !== undefined) {
    out.cachedTokens = (cacheRead ?? 0) + (cacheCreation ?? 0);
  }
  return out;
}

function mergePartialUsage(base: Partial<Usage>, patch: Partial<Usage>): Partial<Usage> {
  return { ...base, ...patch };
}

export function mergeUsage(base: Usage, patch: Partial<Usage>): Usage {
  const next: Usage = { ...base };
  if (patch.inputTokens !== undefined) next.inputTokens = patch.inputTokens;
  if (patch.outputTokens !== undefined) next.outputTokens = patch.outputTokens;
  if (patch.reasoningTokens !== undefined) next.reasoningTokens = patch.reasoningTokens;
  if (patch.cachedTokens !== undefined) next.cachedTokens = patch.cachedTokens;
  if (patch.totalTokens !== undefined) next.totalTokens = patch.totalTokens;
  else if (patch.inputTokens !== undefined || patch.outputTokens !== undefined) {
    next.totalTokens = next.inputTokens + next.outputTokens;
  }
  return next;
}

/**
 * Extracts usage from any surface payload: the top-level `usage` (chat chunks,
 * Anthropic `message_delta`), `message.usage` (Anthropic `message_start`) and
 * `response.usage` (every Responses terminal event — `response.completed`,
 * `response.incomplete` and `response.failed` when it carries usage) are all
 * considered, the top-level one winning. The event type is deliberately not
 * inspected, so a new terminal event cannot silently drop its usage.
 */
export function extractUsageFromJson(payload: unknown): Partial<Usage> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const record = payload as Record<string, unknown>;
  let out: Partial<Usage> = {};
  const response = record.response;
  if (response && typeof response === 'object') {
    out = mergePartialUsage(out, usageFromPayload((response as Record<string, unknown>).usage));
  }
  const message = record.message;
  if (message && typeof message === 'object') {
    out = mergePartialUsage(out, usageFromPayload((message as Record<string, unknown>).usage));
  }
  out = mergePartialUsage(out, usageFromPayload(record.usage));
  return out;
}

/** Usage from a single SSE `data:` payload. */
export function extractUsageFromFrame(data: string | null | undefined): Partial<Usage> {
  if (!data || data === '[DONE]') return {};
  // Most token/chunk frames have no usage object; avoid JSON.parse on the hot path.
  if (!data.includes('usage')) return {};
  try {
    return extractUsageFromJson(JSON.parse(data) as unknown);
  } catch {
    return {};
  }
}
