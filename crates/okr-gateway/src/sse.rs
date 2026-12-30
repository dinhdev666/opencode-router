//! Minimal server-sent-events helpers (pass-through streaming + admin events).

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseMessage {
    pub event: Option<String>,
    pub data: String,
    pub raw: String,
}

/// Incremental parser for `text/event-stream` payloads.
#[derive(Debug, Default)]
pub struct SseParser {
    buffer: String,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &str) -> Vec<SseMessage> {
        self.buffer.push_str(chunk);
        let mut messages = Vec::new();
        while let Some(boundary) = next_frame_boundary(&self.buffer) {
            let raw = self.buffer[..boundary.0].to_string();
            self.buffer = self.buffer[boundary.0 + boundary.1..].to_string();
            if let Some(parsed) = parse_frame(&raw) {
                messages.push(SseMessage {
                    event: parsed.0,
                    data: parsed.1,
                    raw,
                });
            }
        }
        messages
    }

    pub fn flush(&mut self) -> Vec<SseMessage> {
        if self.buffer.trim().is_empty() {
            self.buffer.clear();
            return Vec::new();
        }
        let raw = std::mem::take(&mut self.buffer);
        match parse_frame(&raw) {
            Some((event, data)) => vec![SseMessage { event, data, raw }],
            None => Vec::new(),
        }
    }
}

/// Earliest SSE blank-line boundary (\n\n, \r\n\r\n, \r\n\n, \n\r\n or \r\r).
fn next_frame_boundary(buffer: &str) -> Option<(usize, usize)> {
    let bytes = buffer.as_bytes();
    let token_length = |at: usize| -> usize {
        if at >= bytes.len() {
            return 0;
        }
        match bytes[at] {
            b'\n' => 1,
            b'\r' => {
                if bytes.get(at + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                }
            }
            _ => 0,
        }
    };
    let mut index = 0;
    while index < bytes.len() {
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

fn strip_leading_bom(value: &str) -> &str {
    value.strip_prefix('\u{FEFF}').unwrap_or(value)
}

fn parse_frame(raw: &str) -> Option<(Option<String>, String)> {
    let mut event: Option<String> = None;
    let mut data_lines: Vec<String> = Vec::new();
    for line in strip_leading_bom(raw).split(['\r', '\n']) {
        // `split` on both CR and LF yields empty pieces for CRLF; SSE fields never
        // start with an empty line, so skipping empties matches splitting on /\r\n|\r|\n/.
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("event:") {
            event = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("data:") {
            let rest = rest.strip_prefix(' ').unwrap_or(rest);
            data_lines.push(rest.to_string());
        } else if line == "data" {
            data_lines.push(String::new());
        }
    }
    if event.is_none() && data_lines.is_empty() {
        return None;
    }
    Some((event, data_lines.join("\n")))
}

pub fn format_sse_frame(event: Option<&str>, data: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    if let Some(event) = event {
        if !event.is_empty() {
            lines.push(format!("event: {event}"));
        }
    }
    for line in data.split('\n') {
        lines.push(format!("data: {line}"));
    }
    format!("{}\n\n", lines.join("\n"))
}

pub fn format_sse_json(event: Option<&str>, payload: &serde_json::Value) -> String {
    let data = serde_json::to_string(payload).unwrap_or_else(|_| "null".to_string());
    format_sse_frame(event, &data)
}
