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
  for (const line of raw.split('\n')) {
    const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (trimmed.startsWith('event:')) event = trimmed.slice(6).trim();
    else if (trimmed.startsWith('data:')) dataLines.push(trimmed.slice(5).replace(/^ /, ''));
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
