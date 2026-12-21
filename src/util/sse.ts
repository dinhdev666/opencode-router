/**
 * Minimal server-sent-events helpers used by the gateway (pass-through streaming)
 * and by the admin event feed.
 */

export interface SseMessage {
  event: string | null;
  data: string;
  raw: string;
}

/** Incremental parser for `text/event-stream` payloads. */
export class SseParser {
  private buffer = '';

  push(chunk: string): SseMessage[] {
    this.buffer += chunk;
    const messages: SseMessage[] = [];
    let boundary = nextFrameBoundary(this.buffer);
    while (boundary !== null) {
      const raw = this.buffer.slice(0, boundary.index);
      this.buffer = this.buffer.slice(boundary.index + boundary.length);
      const parsed = parseFrame(raw);
      if (parsed) messages.push({ ...parsed, raw });
      boundary = nextFrameBoundary(this.buffer);
    }
    return messages;
  }

  flush(): SseMessage[] {
    if (this.buffer.trim().length === 0) {
      this.buffer = '';
      return [];
    }
    const parsed = parseFrame(this.buffer);
    const raw = this.buffer;
    this.buffer = '';
    return parsed ? [{ ...parsed, raw }] : [];
  }
}

/** Earliest SSE blank-line boundary (\n\n, \r\n\r\n, \r\n\n, \n\r\n or \r\r). */
function nextFrameBoundary(buffer: string): { index: number; length: number } | null {
  const tokenLength = (at: number): number => {
    if (at >= buffer.length) return 0;
    const char = buffer[at];
    if (char === '\n') return 1;
    if (char === '\r') return buffer[at + 1] === '\n' ? 2 : 1;
    return 0;
  };
  let index = 0;
  while (index < buffer.length) {
    const first = tokenLength(index);
    if (first === 0) {
      index += 1;
      continue;
    }
    const second = tokenLength(index + first);
    if (second > 0) return { index, length: first + second };
    index += first;
  }
  return null;
}

function stripLeadingBom(value: string): string {
  return value.startsWith('\uFEFF') ? value.slice(1) : value;
}

function parseFrame(raw: string): { event: string | null; data: string } | null {
  let event: string | null = null;
  const dataLines: string[] = [];
  // G7: the gateway's frame scanner accepts LF, CRLF and bare CR terminators, so the
  // payload parser must split on all three too. Splitting on `\n` only joined a
  // bare-CR multi-line frame into one bogus data line whose JSON never parsed, so its
  // usage was silently logged as zero.
  for (const line of stripLeadingBom(raw).split(/\r\n|\r|\n/)) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    // The SSE spec treats a field with no colon as a field with an empty value.
    else if (line === 'data') dataLines.push('');
  }
  if (event === null && dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

export function formatSseFrame(event: string | null, data: string): string {
  const lines: string[] = [];
  if (event) lines.push(`event: ${event}`);
  for (const line of data.split('\n')) lines.push(`data: ${line}`);
  return `${lines.join('\n')}\n\n`;
}

export function formatSseJson(event: string | null, payload: unknown): string {
  return formatSseFrame(event, JSON.stringify(payload));
}
