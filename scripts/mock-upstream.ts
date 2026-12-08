import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

/**
 * Deterministic mock upstream that mirrors the reference provider's API surface:
 * OpenAI Chat Completions, OpenAI Responses, Anthropic Messages (stream + non-stream),
 * OpenAI Embeddings, `/models`, `/messages/count_tokens`, `/responses/input_tokens`,
 * tool calls, vision and reasoning usage.
 *
 * Test-only. It exists so gateway mechanics can be verified without burning the real
 * provider's free quota. Quota/rate-limit behaviour is injectable via `/__control`.
 *
 * Env: MOCK_PORT (20196), MOCK_KEY (sk-dummy-123)
 */

const PORT = Number(process.env.MOCK_PORT ?? 20196);
const KEY = process.env.MOCK_KEY ?? 'sk-dummy-123';
const NAME = process.env.MOCK_NAME ?? 'mock';

const MODELS = [
  {
    id: 'opencode/flint-40b-free',
    name: 'Flint 40B Free',
    created: 1792540800,
    context_length: 262144,
    max_output_tokens: 65536,
    capabilities: { tools: true, input: ['text'], output: ['text'], temperature: true },
    reasoning: { supported: true, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'medium' },
  },
  {
    id: 'opencode/hy4-flash-free',
    name: 'Hy4 flash Free',
    created: 1794787200,
    context_length: 1048576,
    max_output_tokens: 65536,
    capabilities: { tools: true, input: ['text', 'image'], output: ['text'], temperature: true },
    reasoning: { supported: true, efforts: ['none', 'high'], default_effort: 'high' },
  },
  {
    id: 'opencode/big-pickle',
    name: 'Big Pickle',
    created: 1760659200,
    context_length: 200000,
    max_output_tokens: 32000,
    capabilities: { tools: true, input: ['text'], output: ['text'], temperature: true },
    reasoning: { supported: false, efforts: [], default_effort: null },
  },
];

interface Control {
  failAfter: number | null;
  alwaysStatus: number | null;
  delayMs: number;
  /** When set, every request gets 429 + `retry-after: <seconds>` (FEAT-01 e2e). */
  retryAfterSeconds: number | null;
  /** Delay between SSE frames in the chat stream (client-abort / slow-consumer e2e). */
  frameDelayMs: number;
  /** Prefix the chat stream with raw bytes: a UTF-8 BOM + a comment line holding a lone 0x80. */
  fidelityFrames: boolean;
  /** Suppress the chat-stream usage frame even when the client asked for usage. */
  omitUsage: boolean;
  /** Inject a top-level `x_opencode` key into the first chat SSE data frame. */
  chatStreamXOpencode: boolean;
  /**
   * D-16: frame terminator the chat stream emits. `\n\n` is the canonical form;
   * `\r\n\n` proves the gateway's boundary scanner handles mixed line endings.
   */
  frameTerminator: string;
  /** A6: answer a streaming chat request with `204` + `text/event-stream` and no body. */
  streamNoBody: boolean;
  /** P01: answer a streaming chat request with `200` + `text/event-stream` and send no frame. */
  streamEmpty200: boolean;
  served: number;
  total: number;
}

const control: Control = {
  failAfter: null,
  alwaysStatus: null,
  delayMs: 0,
  retryAfterSeconds: null,
  frameDelayMs: 0,
  fidelityFrames: false,
  omitUsage: false,
  chatStreamXOpencode: false,
  frameTerminator: '\n\n',
  streamNoBody: false,
  streamEmpty200: false,
  served: 0,
  total: 0,
};
/** Most recent `anthropic-version` the upstream received, echoed by `/__stats` (B4). */
let lastAnthropicVersion: string | null = null;
/** Cap for the diagnostic list: `/__control` only ever returns the last 5 entries. */
const AUTH_FAILURE_LIMIT = 20;
const authFailures: string[] = [];

/** Records one rejected credential, keeping the array bounded (T18). */
function recordAuthFailure(message: string): void {
  authFailures.push(message);
  if (authFailures.length > AUTH_FAILURE_LIMIT) authFailures.shift();
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sseStart(res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

/** True when the (already normalized) request asked the provider for stream usage. */
function includeUsageRequested(body: Record<string, unknown>): boolean {
  const options = body.stream_options as { include_usage?: boolean } | undefined;
  return options?.include_usage === true;
}

function sse(res: ServerResponse, event: string | null, data: unknown): void {
  const lines: string[] = [];
  if (event) lines.push(`event: ${event}`);
  lines.push(`data: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  // D-16: the terminator is configurable so the e2e suite can exercise the gateway's
  // mixed-line-ending frame scanner (`\r\n\n`, `\n\r\n`, `\r\r`).
  res.write(`${lines.join('\n')}${control.frameTerminator}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'object' && part !== null && (part as { type?: string }).type === 'text') {
        return String((part as { text?: string }).text ?? '');
      }
      return '';
    })
    .join(' ');
}

function hasImage(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some((part) => {
    if (typeof part !== 'object' || part === null) return false;
    const type = (part as { type?: string }).type;
    return type === 'image_url' || type === 'image' || type === 'input_image';
  });
}

function wantsTool(body: Record<string, unknown>): boolean {
  const tools = body.tools;
  if (!Array.isArray(tools) || tools.length === 0) return false;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const input = body.input;
  const text = [
    ...messages.map((message) => textOf((message as { content?: unknown }).content)),
    typeof input === 'string' ? input : '',
  ]
    .join(' ')
    .toLowerCase();
  // The mock only calls a tool when explicitly asked, so plain-chat tests stay plain.
  return text.includes('call the tool') || text.includes('use the tool') || text.includes('weather');
}

function toolName(body: Record<string, unknown>): string {
  const tools = body.tools as Array<Record<string, unknown>>;
  const first = tools[0]!;
  if (typeof first.name === 'string') return first.name;
  const fn = first.function as { name?: string } | undefined;
  return fn?.name ?? 'get_weather';
}

function replyFor(body: Record<string, unknown>, surface: 'chat' | 'responses' | 'messages'): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const last = messages[messages.length - 1] as { content?: unknown } | undefined;
  const userText = last ? textOf(last.content) : typeof body.input === 'string' ? body.input : '';
  const marker = /say the word:\s*(\w+)/i.exec(userText)?.[1];
  if (marker) return marker;
  if (hasImage(last?.content)) return 'image';
  const count = /count from 1 to (\d+)/i.exec(userText)?.[1];
  if (count) return Array.from({ length: Math.min(Number(count), 5) }, (_, index) => index + 1).join(', ');
  if (userText.toLowerCase().includes('failover')) return `ok from ${NAME} (failover)`;
  if (userText.toLowerCase().includes('ping')) return `pong from ${NAME}`;
  if (surface === 'messages') return `mock messages reply from ${NAME}`;
  if (surface === 'responses') return `mock responses reply from ${NAME}`;
  return `mock chat reply from ${NAME}`;
}

function usageFor(text: string, reasoning: boolean): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  reasoningTokens: number;
} {
  const promptTokens = 7 + (NAME === 'mock' ? 0 : 1);
  const completionTokens = Math.max(1, Math.ceil(text.length / 4));
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    reasoningTokens: reasoning ? 12 : 0,
  };
}

function reasoningRequested(body: Record<string, unknown>, surface: 'chat' | 'responses' | 'messages'): boolean {
  if (surface === 'chat') return typeof body.reasoning_effort === 'string' && body.reasoning_effort !== 'none';
  if (surface === 'responses') return Boolean((body.reasoning as { effort?: string } | undefined)?.effort);
  return Boolean(body.thinking);
}

async function gate(res: ServerResponse): Promise<boolean> {
  control.total += 1;
  if (control.retryAfterSeconds !== null) {
    const body = JSON.stringify({
      error: { message: `mock retry-after ${control.retryAfterSeconds}s`, type: 'rate_limit_error', code: 'provider.free-limit' },
    });
    res.writeHead(429, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      'retry-after': String(control.retryAfterSeconds),
    });
    res.end(body);
    return false;
  }
  if (control.alwaysStatus !== null) {
    json(res, control.alwaysStatus, {
      error: { message: `mock forced status ${control.alwaysStatus}`, type: 'rate_limit_error', code: 'provider.free-limit' },
    });
    return false;
  }
  if (control.failAfter !== null && control.served >= control.failAfter) {
    json(res, 429, {
      error: { message: 'Free usage limit reached (mock).', type: 'rate_limit_error', code: 'provider.free-limit' },
    });
    return false;
  }
  control.served += 1;
  if (control.delayMs > 0) await sleep(control.delayMs);
  return true;
}

/* -------------------------------------------------------- chat completions */

async function handleChat(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
  if (!(await gate(res))) return;
  const model = String(body.model ?? 'mock-model');
  const stream = body.stream === true;
  // A6: a provider that negotiates streaming but answers `204` with an SSE content type.
  if (stream && control.streamNoBody) {
    res.writeHead(204, { 'content-type': 'text/event-stream' });
    res.end();
    return;
  }
  // P01: a provider that negotiates streaming, flushes the SSE head and then closes
  // without a single frame — the gateway must treat it as retryable, not as success.
  if (stream && control.streamEmpty200) {
    sseStart(res);
    res.end();
    return;
  }
  const includeUsage = includeUsageRequested(body);
  const reasoning = reasoningRequested(body, 'chat');
  const useTool = wantsTool(body);

  if (useTool) {
    const name = toolName(body);
    const args = '{"city":"Hanoi"}';
    const call = { id: 'call_mock_1', type: 'function', function: { name, arguments: args } };
    if (stream) {
      sseStart(res);
      sse(res, null, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: null }, finish_reason: null }],
      });
      sse(res, null, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model,
        choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: null }],
      });
      sse(res, null, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      });
      // Real providers only report usage when the client asked for it; the e2e suite
      // asserts the gateway's include_usage injection through this branch.
      if (includeUsage && !control.omitUsage) {
        sse(res, null, {
          id: 'chatcmpl-mock',
          object: 'chat.completion.chunk',
          created: Date.now(),
          model,
          choices: [],
          usage: { prompt_tokens: 9, completion_tokens: 8, total_tokens: 17 },
        });
      }
      sse(res, null, '[DONE]');
      res.end();
      return;
    }
    json(res, 200, {
      id: 'chatcmpl-mock',
      object: 'chat.completion',
      created: Date.now(),
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 9, completion_tokens: 8, total_tokens: 17 },
    });
    return;
  }

  const reply = replyFor(body, 'chat');
  const usage = usageFor(reply, reasoning);

  if (stream) {
    sseStart(res);
    if (control.fidelityFrames) {
      // Raw byte-fidelity prefix (FIX-03 e2e): a leading UTF-8 BOM, then an SSE
      // comment line containing a lone 0x80 byte, which is invalid UTF-8. The
      // gateway must forward these bytes verbatim instead of re-encoding them.
      res.write(Buffer.from([0xef, 0xbb, 0xbf]));
      res.write(Buffer.from([0x3a, 0x20, 0x80, 0x0a, 0x0a]));
    }
    const firstChunk: Record<string, unknown> = {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: Date.now(),
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    };
    // e2e: provider-internal metadata injected into a live SSE frame must be stripped.
    if (control.chatStreamXOpencode) firstChunk.x_opencode = { session_id: 'ses_mock_stream_should_be_stripped' };
    sse(res, null, firstChunk);
    if (reasoning) {
      if (control.frameDelayMs > 0) await sleep(control.frameDelayMs);
      sse(res, null, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model,
        choices: [{ index: 0, delta: { reasoning_content: 'thinking about it' }, finish_reason: null }],
      });
    }
    for (const word of reply.split(' ')) {
      if (control.frameDelayMs > 0) await sleep(control.frameDelayMs);
      sse(res, null, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model,
        choices: [{ index: 0, delta: { content: `${word} ` }, finish_reason: null }],
      });
    }
    sse(res, null, {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: Date.now(),
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    if (includeUsage && !control.omitUsage) {
      sse(res, null, {
        id: 'chatcmpl-mock',
        object: 'chat.completion.chunk',
        created: Date.now(),
        model,
        choices: [],
        usage: {
          prompt_tokens: usage.promptTokens,
          completion_tokens: usage.completionTokens,
          total_tokens: usage.totalTokens,
          completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
          prompt_tokens_details: { cached_tokens: 3 },
        },
      });
    }
    sse(res, null, '[DONE]');
    res.end();
    return;
  }

  json(res, 200, {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: Date.now(),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: reply, reasoning_content: reasoning ? 'thought briefly' : undefined },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: usage.promptTokens,
      completion_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
      completion_tokens_details: { reasoning_tokens: usage.reasoningTokens },
      prompt_tokens_details: { cached_tokens: 3 },
    },
    x_opencode: { session_id: 'ses_mock_should_be_stripped' },
  });
}

/* --------------------------------------------------------------- responses */

async function handleResponses(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
  if (!(await gate(res))) return;
  const model = String(body.model ?? 'mock-model');
  const stream = body.stream === true;
  const reasoning = reasoningRequested(body, 'responses');
  const useTool = wantsTool(body);
  const id = 'resp_mock_1';

  if (useTool) {
    const name = toolName(body);
    const output = [
      { type: 'function_call', id: 'fc_mock_1', call_id: 'call_mock_1', name, arguments: '{"city":"Hanoi"}', status: 'completed' },
    ];
    const payload = {
      id,
      object: 'response',
      created_at: Date.now(),
      status: 'completed',
      model,
      output,
      output_text: '',
      usage: { input_tokens: 9, output_tokens: 8, total_tokens: 17 },
      x_opencode: { session_id: 'ses_mock_should_be_stripped' },
    };
    if (stream) {
      sseStart(res);
      sse(res, 'response.created', { type: 'response.created', sequence_number: 0, response: { ...payload, status: 'in_progress', output: [], usage: null } });
      sse(res, 'response.completed', { type: 'response.completed', sequence_number: 1, response: payload });
      res.end();
      return;
    }
    json(res, 200, payload);
    return;
  }

  const reply = replyFor(body, 'responses');
  const usage = usageFor(reply, reasoning);
  const payload = {
    id,
    object: 'response',
    created_at: Date.now(),
    status: 'completed',
    model,
    output: [
      {
        id: 'msg_mock_1',
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text: reply, annotations: [] }],
      },
    ],
    output_text: reply,
    reasoning: reasoning ? { effort: (body.reasoning as { effort?: string })?.effort ?? null, summary: 'brief' } : { effort: null, summary: null },
    usage: {
      input_tokens: usage.promptTokens,
      output_tokens: usage.completionTokens,
      total_tokens: usage.totalTokens,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
    },
    x_opencode: { session_id: 'ses_mock_should_be_stripped' },
  };

  if (stream) {
    sseStart(res);
    sse(res, 'response.created', { type: 'response.created', sequence_number: 0, response: { ...payload, status: 'in_progress', output: [], usage: null } });
    sse(res, 'response.output_item.added', {
      type: 'response.output_item.added',
      sequence_number: 1,
      output_index: 0,
      item: payload.output[0],
    });
    sse(res, 'response.output_text.delta', { type: 'response.output_text.delta', sequence_number: 2, item_id: 'msg_mock_1', output_index: 0, content_index: 0, delta: reply });
    sse(res, 'response.output_text.done', { type: 'response.output_text.done', sequence_number: 3, item_id: 'msg_mock_1', output_index: 0, content_index: 0, text: reply });
    sse(res, 'response.completed', { type: 'response.completed', sequence_number: 4, response: payload });
    res.end();
    return;
  }

  json(res, 200, payload);
}

/* ---------------------------------------------------------------- messages */

async function handleMessages(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
  if (!(await gate(res))) return;
  const model = String(body.model ?? 'mock-model');
  const stream = body.stream === true;
  const reasoning = reasoningRequested(body, 'messages');
  const useTool = wantsTool(body);
  const id = 'msg_mock_1';

  if (useTool) {
    const name = toolName(body);
    const content = [{ type: 'tool_use', id: 'toolu_mock_1', name, input: { city: 'Hanoi' } }];
    const payload = {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content,
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 9, output_tokens: 8, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      x_opencode: { session_id: 'ses_mock_should_be_stripped' },
    };
    if (stream) {
      sseStart(res);
      sse(res, 'message_start', { type: 'message_start', message: { ...payload, content: [], usage: { input_tokens: 9, output_tokens: 0 } } });
      sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: content[0] });
      sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
      sse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 8 } });
      sse(res, 'message_stop', { type: 'message_stop' });
      res.end();
      return;
    }
    json(res, 200, payload);
    return;
  }

  const reply = replyFor(body, 'messages');
  const usage = usageFor(reply, reasoning);
  const content = [{ type: 'text', text: reply }];
  const payload = {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: usage.promptTokens,
      output_tokens: usage.completionTokens,
      cache_read_input_tokens: reasoning ? 5 : 0,
      cache_creation_input_tokens: 0,
    },
    x_opencode: { session_id: 'ses_mock_should_be_stripped' },
  };

  if (stream) {
    sseStart(res);
    sse(res, 'message_start', {
      type: 'message_start',
      message: { ...payload, content: [], usage: { input_tokens: usage.promptTokens, output_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 0 } },
    });
    if (reasoning) {
      sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thinking about it' } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_mock' } });
      sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
      sse(res, 'content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: reply } });
      sse(res, 'content_block_stop', { type: 'content_block_stop', index: 1 });
    } else {
      sse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      sse(res, 'content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } });
      sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
    }
    sse(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: usage.completionTokens },
    });
    sse(res, 'message_stop', { type: 'message_stop' });
    res.end();
    return;
  }

  json(res, 200, payload);
}

/* ---------------------------------------------------------- embeddings (C2) */

/**
 * OpenAI Embeddings pass-through target. Always buffered: the reference provider has no
 * streaming embeddings mode, and the gateway must treat an event-stream answer as the
 * retryable `502 upstream_unexpected_stream` rather than inventing SSE support.
 * Usage reports `prompt_tokens`/`total_tokens` only (there are no completion tokens).
 */
async function handleEmbeddings(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = JSON.parse((await readBody(req)) || '{}') as Record<string, unknown>;
  if (!(await gate(res))) return;
  const model = String(body.model ?? 'mock-model');
  const input = body.input;
  const items = Array.isArray(input) ? input.length : input === undefined ? 0 : 1;
  const dimensions = typeof body.dimensions === 'number' ? body.dimensions : 4;
  const vector = Array.from({ length: Math.max(1, Math.min(dimensions, 8)) }, (_, index) =>
    Number(((items + index + 1) / 10).toFixed(2)),
  );
  const promptTokens = 7 + items;
  json(res, 200, {
    object: 'list',
    data: [{ object: 'embedding', index: 0, embedding: vector }],
    model,
    usage: { prompt_tokens: promptTokens, total_tokens: promptTokens },
    x_opencode: { session_id: 'ses_mock_should_be_stripped' },
  });
}

/* ----------------------------------------------------------------- routing */

const server = createServer(async (req, res) => {
  // The e2e suite aborts requests (client abort, upstream timeout); writing to a dead
  // socket must not crash the deterministic upstream.
  res.on('error', () => undefined);
  try {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // B4: expose what the gateway forwarded so the e2e suite can prove that a
    // client-supplied `anthropic-version` survives the proxy hop.
    const receivedVersion = req.headers['anthropic-version'];
    if (typeof receivedVersion === 'string' && receivedVersion.trim().length > 0) {
      lastAnthropicVersion = receivedVersion;
    }

    if (path === '/__stats') {
      json(res, 200, {
        name: NAME,
        served: control.served,
        total: control.total,
        failAfter: control.failAfter,
        alwaysStatus: control.alwaysStatus,
        anthropicVersion: lastAnthropicVersion,
      });
      return;
    }
    if (path === '/__control') {
      const body = JSON.parse((await readBody(req)) || '{}') as Partial<Control> & { reset?: boolean };
      if (body.reset) {
        control.served = 0;
        control.total = 0;
        control.failAfter = null;
        control.alwaysStatus = null;
        control.delayMs = 0;
        control.retryAfterSeconds = null;
        control.frameDelayMs = 0;
        control.fidelityFrames = false;
        control.omitUsage = false;
        control.chatStreamXOpencode = false;
        control.frameTerminator = '\n\n';
        control.streamNoBody = false;
        control.streamEmpty200 = false;
        lastAnthropicVersion = null;
        // T18: a reset is a clean slate, so the credential-failure view must not be stale.
        authFailures.length = 0;
      }
      if (body.failAfter !== undefined) control.failAfter = body.failAfter;
      if (body.alwaysStatus !== undefined) control.alwaysStatus = body.alwaysStatus;
      if (body.delayMs !== undefined) control.delayMs = body.delayMs;
      if (body.retryAfterSeconds !== undefined) control.retryAfterSeconds = body.retryAfterSeconds;
      if (body.frameDelayMs !== undefined) control.frameDelayMs = body.frameDelayMs;
      if (body.fidelityFrames !== undefined) control.fidelityFrames = body.fidelityFrames;
      if (body.omitUsage !== undefined) control.omitUsage = body.omitUsage;
      if (body.chatStreamXOpencode !== undefined) control.chatStreamXOpencode = body.chatStreamXOpencode;
      if (body.frameTerminator !== undefined) control.frameTerminator = String(body.frameTerminator);
      if (body.streamNoBody !== undefined) control.streamNoBody = body.streamNoBody === true;
      if (body.streamEmpty200 !== undefined) control.streamEmpty200 = body.streamEmpty200 === true;
      json(res, 200, { ...control, authFailures: authFailures.slice(-5) });
      return;
    }

    const authorized =
      req.headers.authorization === `Bearer ${KEY}` || req.headers['x-api-key'] === KEY;
    if (!authorized) {
      recordAuthFailure(`missing/invalid key on ${path}`);
      json(res, 401, { error: { message: 'Invalid API key (mock)', type: 'authentication_error', code: 'invalid_api_key' } });
      return;
    }

    if (path === '/v1/models' || path === '/models') {
      json(res, 200, {
        object: 'list',
        data: MODELS.map((model) => ({ ...model, object: 'model', owned_by: 'opencode', status: 'active', enabled: true })),
      });
      return;
    }
    if (path === '/v1/chat/completions') return await handleChat(req, res);
    if (path === '/v1/responses') return await handleResponses(req, res);
    if (path === '/v1/messages') return await handleMessages(req, res);
    if (path === '/v1/embeddings') return await handleEmbeddings(req, res);
    if (path === '/v1/messages/count_tokens') {
      const body = JSON.parse((await readBody(req)) || '{}') as { messages?: unknown };
      json(res, 200, { input_tokens: 5 + (Array.isArray(body.messages) ? body.messages.length : 0) });
      return;
    }
    if (path === '/v1/responses/input_tokens') {
      const body = JSON.parse((await readBody(req)) || '{}') as { input?: unknown };
      const items = Array.isArray(body.input) ? body.input.length : body.input === undefined ? 0 : 1;
      json(res, 200, { object: 'response.input_tokens', input_tokens: 5 + items });
      return;
    }
    json(res, 404, { error: { message: `mock: unknown path ${path}` } });
  } catch (error) {
    json(res, 500, { error: { message: error instanceof Error ? error.message : String(error) } });
  }
});

server.on('error', (error: NodeJS.ErrnoException) => {
  // `pnpm mock` used to die with a raw stack when another process held the port.
  if (error.code === 'EADDRINUSE') {
    console.error(`mock upstream: port ${PORT} is in use; set MOCK_PORT to a free port`);
  } else {
    console.error(`mock upstream: ${error.message}`);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock upstream "${NAME}" listening on http://127.0.0.1:${PORT}/v1`);
});

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}