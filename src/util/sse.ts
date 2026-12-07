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
    let index = this.buffer.indexOf('\n\n');
    while (index !== -1) {
      const raw = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      const parsed = parseFrame(raw);
      if (parsed) messages.push({ ...parsed, raw });
      index = this.buffer.indexOf('\n\n');
    }
    return messages;
  }

  flush(): SseMessage[] {
    if (this.buffer.trim().length === 0) {
      this.buffer = '';
      return [];
    }
    const parsed = parseFrame(this.buffer);
    this.buffer = '';
    return parsed ? [{ ...parsed, raw: parsed.data }] : [];
  }
}

function parseFrame(raw: string): { event: string | null; data: string } | null {
  let event: string | null = null;
  const dataLines: string[] = [];
  // G7: the gateway's frame scanner accepts LF, CRLF and bare CR terminators, so the
  // payload parser must split on all three too. Splitting on `\n` only joined a
  // bare-CR multi-line frame into one bogus data line whose JSON never parsed, so its
  // usage was silently logged as zero.
  for (const line of raw.split(/\r\n|\r|\n/)) {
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
