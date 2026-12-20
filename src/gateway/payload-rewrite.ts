/**
 * Byte-faithful rewriting of provider-internal `x_opencode` metadata in buffered bodies
 * and SSE frames. Untouched payloads are returned as the original reference/string so
 * invalid UTF-8, BOMs and all other fields pass through verbatim.
 */

/**
 * Removes provider-internal `x_opencode` keys from a parsed payload: at its top
 * level and inside the known event wrappers (`response`, `message`) that the
 * Responses / Messages SSE surfaces use. Returns the input untouched when there
 * is nothing to strip so byte-faithful forwarding is preserved.
 */
export function stripXOpencode(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const record = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = { ...record };
  if ('x_opencode' in out) {
    delete out.x_opencode;
    changed = true;
  }
  for (const wrapper of ['response', 'message']) {
    const nested = out[wrapper];
    if (
      nested &&
      typeof nested === 'object' &&
      !Array.isArray(nested) &&
      'x_opencode' in (nested as Record<string, unknown>)
    ) {
      const nestedCopy = { ...(nested as Record<string, unknown>) };
      delete nestedCopy.x_opencode;
      out[wrapper] = nestedCopy;
      changed = true;
    }
  }
  return changed ? out : value;
}

/**
 * A-06: string form of the `x_opencode` rewrite. `stripTopLevelXOpencode` wraps this for
 * byte buffers; the caller decodes the body once and reuses the returned text for the
 * usage parse instead of decoding it twice.
 */
export function stripXOpencodeText(text: string): { text: string; changed: boolean } {
  if (!text.includes('x_opencode')) return { text, changed: false };
  try {
    const parsed = JSON.parse(text) as unknown;
    const stripped = stripXOpencode(parsed);
    if (stripped !== parsed) return { text: JSON.stringify(stripped), changed: true };
  } catch {
    /* not JSON, forward untouched */
  }
  return { text, changed: false };
}

/** Removes provider-internal `x_opencode` keys, keeping all other bytes when possible. */
export function stripTopLevelXOpencode(buffer: Buffer): Buffer {
  const result = stripXOpencodeText(buffer.toString('utf8'));
  return result.changed ? Buffer.from(result.text, 'utf8') : buffer;
}

/**
 * A-07: rewrites a single SSE frame only when it carries a provider `x_opencode` key.
 * Every `data:` line of the frame is joined (SSE semantics) before parsing, and a
 * change is re-emitted as one canonical `data:` line; an untouched frame is returned
 * byte-identical so invalid UTF-8 / BOMs are never re-encoded.
 */
export function rewriteSseFrame(frame: string): string {
  if (!frame.includes('x_opencode')) return frame;
  const bom = frame.startsWith('\uFEFF') ? '\uFEFF' : '';
  const content = bom ? frame.slice(1) : frame;
  // SSE allows LF, CRLF and bare CR line endings; `nextBoundary` accepts all of them
  // as terminators, so detection must split on all of them too (G2). Splitting keeps
  // the line count, so the untouched-frame path still returns the original bytes.
  const lines = content.split(/\r\n|\r|\n/);
  const dataIndexes: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.startsWith('data:')) dataIndexes.push(index);
  }
  if (dataIndexes.length === 0) return frame;
  const payload = dataIndexes.map((index) => lines[index]!.slice(5).replace(/^ /, '')).join('\n');
  if (!payload.startsWith('{')) return frame;
  try {
    const parsed = JSON.parse(payload) as unknown;
    const stripped = stripXOpencode(parsed);
    if (stripped === parsed) return frame;
    lines[dataIndexes[0]!] = `data: ${JSON.stringify(stripped)}`;
    // Drop the remaining data lines; a single canonical line stands for the frame.
    for (let index = dataIndexes.length - 1; index >= 1; index -= 1) lines.splice(dataIndexes[index]!, 1);
    // Keep the leading BOM byte sequence on rewritten frames as well: it belongs to the
    // stream, not to the provider metadata being removed.
    return `${bom}${lines.join('\n')}`;
  } catch {
    return frame;
  }
}

/**
 * A-07: returns the byte range of the earliest SSE frame terminator. All separators
 * Node streams may emit are recognized (`\r\n\r\n`, `\n\n`, `\r\n\n`, `\n\r\n`, `\r\r`),
 * so a provider using a mixed line ending no longer stalls until the idle timeout.
 */
export function nextBoundary(buffer: Buffer): { index: number; length: number } | null {
  let index = 0;
  while (index < buffer.length) {
    // Jump between candidate line-ending bytes so large frames are not scanned byte
    // by byte in JS (the buffers can be up to the SSE frame cap).
    const lf = buffer.indexOf(0x0a, index);
    const cr = buffer.indexOf(0x0d, index);
    if (lf === -1 && cr === -1) return null;
    index = cr === -1 ? lf : lf === -1 ? cr : Math.min(lf, cr);
    const byte = buffer[index]!;
    const second = buffer[index + 1];
    if (byte === 0x0a) {
      // \n\n / \n\r\n
      if (second === 0x0a) return { index, length: 2 };
      if (second === 0x0d && buffer[index + 2] === 0x0a) return { index, length: 3 };
    } else {
      // \r\r / \r\n\r\n / \r\n\n
      if (second === 0x0d) return { index, length: 2 };
      if (second === 0x0a) {
        if (buffer[index + 2] === 0x0d && buffer[index + 3] === 0x0a) return { index, length: 4 };
        if (buffer[index + 2] === 0x0a) return { index, length: 3 };
      }
    }
    index += 1;
  }
  return null;
}
