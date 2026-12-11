import { describe, expect, it } from 'vitest';
import { SseParser, formatSseFrame } from '../../src/util/sse.js';

describe('SseParser line endings (G7)', () => {
  it('G7: parses a bare-CR multi-line frame as one payload', () => {
    const parser = new SseParser();
    // A provider that terminates frame boundaries with `\r\r` (accepted by the gateway
    // frame scanner) also separates the frame's own lines with bare CR.
    const messages = parser.push('data: {"usage":{"prompt_tokens":7,\rdata: "completion_tokens":3}}\n\n');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.data).toBe('{"usage":{"prompt_tokens":7,\n"completion_tokens":3}}');
  });

  it('G7: still decodes mixed LF/CRLF frames', () => {
    const parser = new SseParser();
    const messages = parser.push('event: message\r\ndata: {"a":1}\n\n');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.event).toBe('message');
    expect(messages[0]!.data).toBe('{"a":1}');
  });

  it('G7: treats a bare `data` line as an empty payload field', () => {
    const parser = new SseParser();
    const messages = parser.push('data\ndata: x\n\n');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.data).toBe('\nx');
  });

  it('keeps the existing LF behaviour and formatSseFrame output', () => {
    const parser = new SseParser();
    const messages = parser.push(formatSseFrame('message', '{"a":1}'));
    expect(messages).toHaveLength(1);
    expect(messages[0]!.event).toBe('message');
    expect(messages[0]!.data).toBe('{"a":1}');
  });
});
