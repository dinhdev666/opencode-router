import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Loopback mock providers for the gateway suites.
 *
 * The suites used to inline this ~45-line harness; the copies had drifted into a handful of
 * real variants (string-vs-buffer bodies, staggered SSE frames, charset-qualified SSE
 * content type). Those variants are preserved here as explicit options so every call site
 * keeps the exact wire behaviour it had before.
 */

export interface MockRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

/** Recorded request when the suite asked for `captureBodyAs: 'string'`. */
export interface TextMockRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface MockUpstream {
  baseUrl: string;
  port: number;
  requests: MockRequest[];
  close(): Promise<void>;
}

export interface TextMockUpstream {
  baseUrl: string;
  port: number;
  requests: TextMockRequest[];
  close(): Promise<void>;
}

export type MockHandler = (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>;

export type TextMockHandler = (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>;

export interface StartUpstreamOptions {
  /** Record the request body as UTF-8 text instead of the raw buffer. */
  captureBodyAs?: 'buffer' | 'string';
}

interface RecordedRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer | string;
}

interface RegisteredUpstream {
  close(): Promise<void>;
}

const upstreams: RegisteredUpstream[] = [];

/** Loopback mock provider on an ephemeral port (never a fixed port). */
export function startUpstream(handler: MockHandler, options?: StartUpstreamOptions & { captureBodyAs?: 'buffer' }): Promise<MockUpstream>;
export function startUpstream(handler: TextMockHandler, options: StartUpstreamOptions & { captureBodyAs: 'string' }): Promise<TextMockUpstream>;
export async function startUpstream(
  handler: MockHandler | TextMockHandler,
  options: StartUpstreamOptions = {},
): Promise<MockUpstream | TextMockUpstream> {
  const asString = options.captureBodyAs === 'string';
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body: Buffer | string = asString ? raw.toString('utf8') : raw;
      requests.push({ url: req.url ?? '', headers: req.headers, body });
      if (asString) void (handler as TextMockHandler)(req, res, body as string);
      else void (handler as MockHandler)(req, res, body as Buffer);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const upstream = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    port,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  upstreams.push(upstream);
  if (asString) return { ...upstream, requests: requests as TextMockRequest[] };
  return { ...upstream, requests: requests as MockRequest[] };
}

/** Closes every upstream started since the last call, in registration order. */
export async function closeAllUpstreams(): Promise<void> {
  for (const upstream of upstreams.splice(0)) await upstream.close();
}

export function jsonResponse(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(body.length), ...headers });
  res.end(body);
}

/** Writes every frame and ends the response in one tick. */
export function sseResponse(res: ServerResponse, frames: string[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const frame of frames) res.write(frame);
  res.end();
}

/**
 * Drips frames one macrotask apart with the charset-qualified content type. Kept separate
 * from `sseResponse`: the suites that use it depend on the frame write timing.
 */
export function sseStreamResponse(res: ServerResponse, chunks: string | string[], delayMs = 0): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  const list = Array.isArray(chunks) ? chunks : [chunks];
  let index = 0;
  const pump = (): void => {
    if (index >= list.length) {
      res.end();
      return;
    }
    res.write(list[index]!);
    index += 1;
    setTimeout(pump, delayMs);
  };
  pump();
}

export async function waitFor<T>(fn: () => T | null | undefined | false, label: string, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = fn();
    if (value) return value as T;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
