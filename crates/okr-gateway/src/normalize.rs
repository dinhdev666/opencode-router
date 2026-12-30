//! Reasoning effort normalization and chat streaming usage injection.

use okr_core::models::resolve_effort;
use okr_core::types::{ModelRow, Surface};
use serde_json::{Map, Value};

#[derive(Debug, Clone)]
pub struct NormalizedBody {
    pub body: Value,
    pub requested_effort: Option<String>,
    pub applied_effort: Option<String>,
    pub usage_injected: bool,
    pub changed: bool,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct NormalizeOptions {
    pub count_tokens: bool,
    pub plain: bool,
}

fn as_object(value: Option<&Value>) -> Option<&Map<String, Value>> {
    value.and_then(|v| v.as_object())
}

/// Anthropic `thinking.budget_tokens` -> nearest canonical effort, for logging only.
pub fn effort_from_thinking(thinking: Option<&Value>) -> Option<String> {
    let config = as_object(thinking)?;
    if config.get("type").and_then(|v| v.as_str()) == Some("disabled") {
        return None;
    }
    let raw_budget = config.get("budget_tokens");
    let budget: Option<f64> = match raw_budget {
        Some(Value::Number(n)) => n.as_f64().filter(|f| f.is_finite()),
        Some(Value::String(s)) => {
            // JS Number.parseInt("1024abc", 10) -> 1024
            let t = s.trim_start();
            let mut end = 0;
            if t.starts_with('-') || t.starts_with('+') {
                end = 1;
            }
            let bytes = t.as_bytes();
            let mut digit_end = end;
            while digit_end < bytes.len() && bytes[digit_end].is_ascii_digit() {
                digit_end += 1;
            }
            if digit_end == end {
                None
            } else {
                t[..digit_end].parse::<f64>().ok()
            }
        }
        _ => None,
    };
    let Some(budget) = budget else {
        return if config.get("type").and_then(|v| v.as_str()) == Some("enabled") {
            Some("medium".to_string())
        } else {
            None
        };
    };
    if budget <= 1024.0 {
        Some("low".to_string())
    } else if budget <= 4096.0 {
        Some("medium".to_string())
    } else if budget <= 16384.0 {
        Some("high".to_string())
    } else {
        Some("max".to_string())
    }
}

/// Effort requested by the client, per surface.
pub fn requested_effort_for(surface: Surface, body: &Value) -> Option<String> {
    let obj = body.as_object()?;
    match surface {
        Surface::Chat => {
            let effort = obj.get("reasoning_effort").and_then(|v| v.as_str())?.trim();
            if effort.is_empty() {
                None
            } else {
                Some(effort.to_string())
            }
        }
        Surface::Responses => {
            let reasoning = as_object(obj.get("reasoning"))?;
            let effort = reasoning.get("effort").and_then(|v| v.as_str())?.trim();
            if effort.is_empty() {
                None
            } else {
                Some(effort.to_string())
            }
        }
        _ => effort_from_thinking(obj.get("thinking")),
    }
}

/// Applies SPEC §2.3 reasoning normalization and chat streaming usage injection.
/// Mutates nothing: the returned body is a copy.
pub fn normalize_body(
    surface: Surface,
    body: &Value,
    model: Option<&ModelRow>,
    options: NormalizeOptions,
) -> NormalizedBody {
    let mut next = body.as_object().cloned().unwrap_or_default();
    let mut changed = false;
    if let Some(Value::String(model_id)) = next.get("model") {
        let trimmed = model_id.trim();
        if model_id != trimmed && !trimmed.is_empty() {
            next.insert("model".into(), Value::String(trimmed.to_string()));
            changed = true;
        }
    }
    let mut requested_effort = requested_effort_for(surface, body);
    let mut applied_effort: Option<String> = None;
    let reasons_on = surface != Surface::Embeddings && !options.plain;
    if let Some(model) = model.filter(|_| reasons_on) {
        if !model.reasoning.supported {
            for key in ["reasoning_effort", "reasoning", "thinking"] {
                if next.remove(key).is_some() {
                    changed = true;
                }
            }
            requested_effort = None;
        } else {
            let hint_surface = match surface {
                Surface::Chat => Some("reasoning_effort"),
                Surface::Responses => Some("reasoning"),
                _ => None,
            };
            if hint_surface.is_some() && requested_effort.is_some() {
                let requested = requested_effort.as_deref().unwrap();
                let resolved = resolve_effort(
                    Some(requested),
                    &model.reasoning.efforts,
                    model.reasoning.default_effort.as_deref(),
                );
                match resolved {
                    None => {
                        if surface == Surface::Chat {
                            if next.remove("reasoning_effort").is_some() {
                                changed = true;
                            }
                        } else if let Some(reasoning) =
                            body.get("reasoning").and_then(|v| v.as_object())
                        {
                            if reasoning.contains_key("effort") {
                                let mut copy = reasoning.clone();
                                copy.remove("effort");
                                if copy.is_empty() {
                                    next.remove("reasoning");
                                } else {
                                    next.insert("reasoning".into(), Value::Object(copy));
                                }
                                changed = true;
                            }
                        }
                        requested_effort = None;
                    }
                    Some(applied) => {
                        if surface == Surface::Chat {
                            let existing = next.get("reasoning_effort").and_then(|v| v.as_str());
                            if existing != Some(applied.as_str()) {
                                changed = true;
                            }
                            next.insert("reasoning_effort".into(), Value::String(applied.clone()));
                        } else {
                            let existing = body
                                .get("reasoning")
                                .and_then(|v| v.as_object())
                                .and_then(|o| o.get("effort"))
                                .and_then(|v| v.as_str());
                            if existing != Some(applied.as_str()) {
                                changed = true;
                            }
                            let mut reasoning = body
                                .get("reasoning")
                                .and_then(|v| v.as_object())
                                .cloned()
                                .unwrap_or_default();
                            reasoning.insert("effort".into(), Value::String(applied.clone()));
                            next.insert("reasoning".into(), Value::Object(reasoning));
                        }
                        applied_effort = Some(applied);
                    }
                }
            }
        }
    }
    if options.count_tokens && next.remove("stream").is_some() {
        changed = true;
    }
    let mut usage_injected = false;
    if surface == Surface::Chat
        && !options.plain
        && !options.count_tokens
        && body.get("stream").and_then(|v| v.as_bool()) == Some(true)
    {
        let existing = body.get("stream_options").and_then(|v| v.as_object());
        let include_usage_present = existing
            .map(|o| o.contains_key("include_usage"))
            .unwrap_or(false);
        if !include_usage_present {
            let mut opts = existing.cloned().unwrap_or_default();
            opts.insert("include_usage".into(), Value::Bool(true));
            next.insert("stream_options".into(), Value::Object(opts));
            usage_injected = true;
            changed = true;
        }
    }
    NormalizedBody {
        body: Value::Object(next),
        requested_effort,
        applied_effort,
        usage_injected,
        changed,
    }
}
