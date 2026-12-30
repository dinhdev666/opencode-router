//! Token usage extraction tolerating OpenAI, Anthropic and Responses shapes.

use okr_core::types::Usage;
use serde_json::Value;

pub fn empty_usage() -> Usage {
    Usage::default()
}

fn finite_number(value: Option<&Value>) -> Option<f64> {
    match value? {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        Value::String(s) if !s.trim().is_empty() => {
            s.trim().parse::<f64>().ok().filter(|f| f.is_finite())
        }
        _ => None,
    }
}

fn nested_number(value: Option<&Value>, key: &str) -> Option<f64> {
    finite_number(value?.get(key))
}

fn as_i64(value: Option<f64>) -> Option<i64> {
    value.map(|v| v as i64)
}

/// Partial usage patch; absent fields stay absent.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UsagePatch {
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub total_tokens: Option<i64>,
    pub reasoning_tokens: Option<i64>,
    pub cached_tokens: Option<i64>,
}

impl UsagePatch {
    pub fn merge(&mut self, other: &UsagePatch) {
        if other.input_tokens.is_some() {
            self.input_tokens = other.input_tokens;
        }
        if other.output_tokens.is_some() {
            self.output_tokens = other.output_tokens;
        }
        if other.total_tokens.is_some() {
            self.total_tokens = other.total_tokens;
        }
        if other.reasoning_tokens.is_some() {
            self.reasoning_tokens = other.reasoning_tokens;
        }
        if other.cached_tokens.is_some() {
            self.cached_tokens = other.cached_tokens;
        }
    }
}

pub fn usage_from_payload(value: Option<&Value>) -> UsagePatch {
    let Some(raw) = value.and_then(|v| v.as_object()) else {
        return UsagePatch::default();
    };
    let get = |k: &str| raw.get(k);
    let input = finite_number(get("input_tokens")).or_else(|| finite_number(get("prompt_tokens")));
    let output =
        finite_number(get("output_tokens")).or_else(|| finite_number(get("completion_tokens")));
    let total = finite_number(get("total_tokens"));
    let reasoning = nested_number(get("completion_tokens_details"), "reasoning_tokens")
        .or_else(|| nested_number(get("output_tokens_details"), "reasoning_tokens"))
        .or_else(|| finite_number(get("reasoning_tokens")));
    let cached = nested_number(get("prompt_tokens_details"), "cached_tokens")
        .or_else(|| nested_number(get("input_tokens_details"), "cached_tokens"));
    let cache_read = finite_number(get("cache_read_input_tokens"));
    let cache_creation = finite_number(get("cache_creation_input_tokens"));
    UsagePatch {
        input_tokens: as_i64(input),
        output_tokens: as_i64(output),
        total_tokens: as_i64(total),
        reasoning_tokens: as_i64(reasoning),
        cached_tokens: as_i64(cached).or_else(|| match (cache_read, cache_creation) {
            (None, None) => None,
            (read, creation) => Some(read.unwrap_or(0.0) as i64 + creation.unwrap_or(0.0) as i64),
        }),
    }
}

pub fn merge_usage(base: Usage, patch: &UsagePatch) -> Usage {
    let mut next = base;
    if let Some(v) = patch.input_tokens {
        next.input_tokens = v;
    }
    if let Some(v) = patch.output_tokens {
        next.output_tokens = v;
    }
    if let Some(v) = patch.reasoning_tokens {
        next.reasoning_tokens = v;
    }
    if let Some(v) = patch.cached_tokens {
        next.cached_tokens = v;
    }
    if let Some(v) = patch.total_tokens {
        next.total_tokens = v;
    } else if patch.input_tokens.is_some() || patch.output_tokens.is_some() {
        next.total_tokens = next.input_tokens + next.output_tokens;
    }
    next
}

pub fn extract_usage_from_json(payload: Option<&Value>) -> UsagePatch {
    let Some(record) = payload.and_then(|v| v.as_object()) else {
        return UsagePatch::default();
    };
    let mut out = UsagePatch::default();
    if let Some(response) = record.get("response").and_then(|v| v.as_object()) {
        out.merge(&usage_from_payload(response.get("usage")));
    }
    if let Some(message) = record.get("message").and_then(|v| v.as_object()) {
        out.merge(&usage_from_payload(message.get("usage")));
    }
    out.merge(&usage_from_payload(record.get("usage")));
    out
}

pub fn extract_usage_from_frame(data: Option<&str>) -> UsagePatch {
    let Some(data) = data else {
        return UsagePatch::default();
    };
    if data.is_empty() || data == "[DONE]" || !data.contains("usage") {
        return UsagePatch::default();
    }
    match serde_json::from_str::<Value>(data) {
        Ok(value) => extract_usage_from_json(Some(&value)),
        Err(_) => UsagePatch::default(),
    }
}
