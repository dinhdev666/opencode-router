//! Byte-faithful rewriting of provider-internal `x_opencode` metadata in buffered
//! bodies and SSE frames. Untouched payloads keep their original bytes.

use serde_json::Value;

/// Removes provider-internal `x_opencode` keys at top level and inside the known
/// event wrappers (`response`, `message`). Returns a clone only when something changed.
pub fn strip_x_opencode(value: &Value) -> Option<Value> {
    let record = value.as_object()?;
    let mut out = record.clone();
    let mut changed = false;
    if out.remove("x_opencode").is_some() {
        changed = true;
    }
    for wrapper in ["response", "message"] {
        let nested_has = out
            .get(wrapper)
            .and_then(|v| v.as_object())
            .map(|obj| obj.contains_key("x_opencode"))
            .unwrap_or(false);
        if nested_has {
            if let Some(Value::Object(nested)) = out.get_mut(wrapper) {
                nested.remove("x_opencode");
                changed = true;
            }
        }
    }
    if changed {
        Some(Value::Object(out))
    } else {
        None
    }
}

/// String form of the `x_opencode` rewrite. Returns the original string when untouched.
pub fn strip_x_opencode_text(text: &str) -> (String, bool) {
    if !text.contains("x_opencode") {
        return (text.to_string(), false);
    }
    match serde_json::from_str::<Value>(text) {
        Ok(parsed) => match strip_x_opencode(&parsed) {
            Some(stripped) => (
                serde_json::to_string(&stripped).unwrap_or_else(|_| text.to_string()),
                true,
            ),
            None => (text.to_string(), false),
        },
        Err(_) => (text.to_string(), false),
    }
}

/// Removes provider-internal `x_opencode` keys, keeping all other bytes when possible.
pub fn strip_top_level_x_opencode(buffer: &[u8]) -> Vec<u8> {
    let text = String::from_utf8_lossy(buffer);
    let (rewritten, changed) = strip_x_opencode_text(&text);
    if changed {
        rewritten.into_bytes()
    } else {
        buffer.to_vec()
    }
}

/// Rewrites a single SSE frame only when it carries a provider `x_opencode` key.
/// Every `data:` line is joined before parsing; a change re-emits one canonical line.
pub fn rewrite_sse_frame(frame: &str) -> String {
    if !frame.contains("x_opencode") {
        return frame.to_string();
    }
    let (bom, content) = match frame.strip_prefix('\u{FEFF}') {
        Some(rest) => ("\u{FEFF}", rest),
        None => ("", frame),
    };
    let mut lines: Vec<String> = split_sse_lines(content);
    let data_indexes: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter(|(_, line)| line.starts_with("data:"))
        .map(|(i, _)| i)
        .collect();
    if data_indexes.is_empty() {
        return frame.to_string();
    }
    let payload = data_indexes
        .iter()
        .map(|&i| {
            lines[i][5..]
                .strip_prefix(' ')
                .unwrap_or(&lines[i][5..])
                .to_string()
        })
        .collect::<Vec<_>>()
        .join("\n");
    if !payload.trim_start().starts_with('{') {
        return frame.to_string();
    }
    let Ok(parsed) = serde_json::from_str::<Value>(&payload) else {
        return frame.to_string();
    };
    let Some(stripped) = strip_x_opencode(&parsed) else {
        return frame.to_string();
    };
    let serialized = serde_json::to_string(&stripped).unwrap_or_default();
    lines[data_indexes[0]] = format!("data: {serialized}");
    for &index in data_indexes[1..].iter().rev() {
        lines.remove(index);
    }
    format!("{bom}{}", lines.join("\n"))
}

fn split_sse_lines(content: &str) -> Vec<String> {
    // Split on LF, CRLF or bare CR, keeping the line count semantics of JS split.
    let mut lines = Vec::new();
    let mut current = String::new();
    let mut chars = content.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                lines.push(std::mem::take(&mut current));
            }
            '\n' => lines.push(std::mem::take(&mut current)),
            other => current.push(other),
        }
    }
    lines.push(current);
    lines
}

/// Byte range of the earliest SSE frame terminator.
pub fn next_boundary(buffer: &[u8]) -> Option<(usize, usize)> {
    let token_length = |at: usize| -> usize {
        if at >= buffer.len() {
            return 0;
        }
        match buffer[at] {
            b'\n' => 1,
            b'\r' => {
                if buffer.get(at + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                }
            }
            _ => 0,
        }
    };
    let mut index = 0;
    while index < buffer.len() {
        let first = token_length(index);
        if first == 0 {
            index += 1;
            continue;
        }
        let second = token_length(index + first);
        if second > 0 {
            return Some((index, first + second));
        }
        index += first;
    }
    None
}
