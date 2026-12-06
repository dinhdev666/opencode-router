import { ApiError } from './errors.js';

export function joinUrl(baseUrl: string, path: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const suffix = path.startsWith('/') ? path : `/${path}`;
  // A base that already ends in /v1 should not get a duplicated prefix.
  return `${base}${suffix}`;
}

export interface UpstreamRequest {
  baseUrl: string;
  apiKey: string;
  path: string;
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal | null;
  userAgent?: string;
}

export interface UpstreamResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  response: Response;
}

/**
 * Performs a request against an OpenAI/Anthropic compatible provider endpoint.
 * Network level failures are converted into ApiError instances.
 */
export async function upstreamFetch(req: UpstreamRequest): Promise<UpstreamResponse> {
  const url = joinUrl(req.baseUrl, req.path);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('upstream timeout')), req.timeoutMs ?? 600_000);
  const onAbort = (): void => controller.abort(new Error('client aborted'));
  if (req.signal) {
    if (req.signal.aborted) onAbort();
    else req.signal.addEventListener('abort', onAbort, { once: true });
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${req.apiKey}`,
    'x-api-key': req.apiKey,
    'anthropic-version': '2023-06-01',
    'user-agent': req.userAgent ?? 'opencode-router/1.0',
    ...(req.headers ?? {}),
  };

  try {
    const response = await fetch(url, {
      method: req.method ?? 'POST',
      headers,
      body: req.body === undefined ? undefined : JSON.stringify(req.body),
      signal: controller.signal,
    });
    return { status: response.status, ok: response.ok, headers: response.headers, response };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (controller.signal.aborted && !(req.signal?.aborted ?? false)) {
      throw new ApiError('timeout_error', `Upstream request to ${url} timed out: ${message}`);
    }
    throw new ApiError('connection_error', `Cannot reach upstream provider at ${url}: ${message}`);
  } finally {
    clearTimeout(timeout);
    if (req.signal) req.signal.removeEventListener('abort', onAbort);
  }
}

export async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text.trim().length === 0) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
