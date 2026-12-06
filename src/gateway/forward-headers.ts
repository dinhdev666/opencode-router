import type { IncomingHttpHeaders } from 'node:http';

/**
 * Client headers the gateway forwards to the provider (FIX-08).
 *
 * Credentials (`authorization`, `x-api-key`), hop-by-hop headers
 * (`host`, `content-length`, `connection`) and `cookie` are never forwarded:
 * `upstreamFetch` re-injects the provider key and the fetch implementation
 * recomputes the length.
 */
const FORWARDED_HEADERS = [
  'anthropic-beta',
  'openai-beta',
  'accept',
  'accept-language',
  'x-request-id',
  'traceparent',
  'tracestate',
] as const;

const FORWARDED_PREFIXES = ['x-stainless-'] as const;

function firstValue(value: string | string[] | undefined): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (Array.isArray(value)) {
    const first = value.find((item) => typeof item === 'string' && item.length > 0);
    return first ?? null;
  }
  return null;
}

/**
 * Builds the upstream header allowlist from the client headers. `accept` is only
 * defaulted when streaming: a non-streaming client that sent its own `accept`
 * keeps it, and the default is required for SSE providers that branch on it.
 */
export function forwardHeaders(headers: IncomingHttpHeaders, options: { acceptJson?: boolean } = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const value = firstValue(headers[name]);
    if (value !== null) out[name] = value;
  }
  for (const [name, raw] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (!FORWARDED_PREFIXES.some((prefix) => lower.startsWith(prefix))) continue;
    const value = firstValue(raw);
    if (value !== null) out[lower] = value;
  }
  if (options.acceptJson === true && out.accept === undefined) out.accept = 'application/json';
  return out;
}
