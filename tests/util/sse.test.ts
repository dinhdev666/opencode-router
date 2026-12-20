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

  it('detects CRLF and bare-CR frame boundaries incrementally across chunks', () => {
    const parser = new SseParser();
    expect(parser.push('event: message\r\ndata: {"a":1}\r')).toEqual([]);
    const crlf = parser.push('\n\r\n');
    expect(crlf).toHaveLength(1);
    expect(crlf[0]!.event).toBe('message');
    expect(crlf[0]!.data).toBe('{"a":1}');
    expect(crlf[0]!.raw).toBe('event: message\r\ndata: {"a":1}');

    expect(parser.push('data: one\rdata: two\r')).toEqual([]);
    const cr = parser.push('\r');
    expect(cr).toHaveLength(1);
    expect(cr[0]!.data).toBe('one\ntwo');
    expect(cr[0]!.raw).toBe('data: one\rdata: two');
  });

  it('flush preserves the original buffered frame as raw', () => {
    const parser = new SseParser();
    expect(parser.push('data: tail\r\n')).toEqual([]);
    const flushed = parser.flush();
    expect(flushed).toHaveLength(1);
    expect(flushed[0]!.data).toBe('tail');
    expect(flushed[0]!.raw).toBe('data: tail\r\n');
  });

  it('parses a BOM-prefixed first frame without altering its raw text', () => {
    const parser = new SseParser();
    const messages = parser.push('\uFEFFdata: {"usage":{"prompt_tokens":5}}\n\n');
    expect(messages).toHaveLength(1);
    expect(messages[0]!.data).toBe('{"usage":{"prompt_tokens":5}}');
    expect(messages[0]!.raw).toBe('\uFEFFdata: {"usage":{"prompt_tokens":5}}');
  });
});
