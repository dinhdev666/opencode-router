use crate::types::{ModelCapabilities, ModelReasoning};
use serde_json::Value;

pub const EFFORT_LEVELS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
pub const MAX_MODEL_ID_CHARS: usize = 200;
pub const MAX_MODEL_NAME_CHARS: usize = 200;
pub const MAX_CAPABILITY_ENTRIES: usize = 16;
pub const MAX_CAPABILITY_VALUE_CHARS: usize = 32;
pub const MAX_REASONING_EFFORTS: usize = 16;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedModel {
    pub id: String,
    pub name: String,
    pub context_length: Option<i64>,
    pub max_output_tokens: Option<i64>,
    pub capabilities: ModelCapabilities,
    pub reasoning: ModelReasoning,
}

fn control_chars(value: &str) -> bool {
    value
        .chars()
        .any(|c| (c as u32) <= 0x1f || (c as u32) == 0x7f)
}

fn strict_bool(value: Option<&Value>, field: &str, fallback: bool) -> Result<bool, String> {
    match value {
        None => Ok(fallback),
        Some(Value::Bool(b)) => Ok(*b),
        Some(_) => Err(format!("{field} must be true or false")),
    }
}

fn parse_capability_list(value: Option<&Value>, field: &str) -> Result<Vec<String>, String> {
    let Some(value) = value else {
        return Ok(vec!["text".to_string()]);
    };
    let Some(arr) = value.as_array() else {
        return Err(format!(
            "{field} must be an array of at most {MAX_CAPABILITY_ENTRIES} strings"
        ));
    };
    if arr.len() > MAX_CAPABILITY_ENTRIES {
        return Err(format!(
            "{field} must contain at most {MAX_CAPABILITY_ENTRIES} entries"
        ));
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for (index, entry) in arr.iter().enumerate() {
        let at = format!("{field}[{index}]");
        let Some(s) = entry.as_str() else {
            return Err(format!("{at} must be a string"));
        };
        let trimmed = s.trim();
        if trimmed.is_empty() {
            return Err(format!("{at} must not be empty"));
        }
        if control_chars(trimmed) {
            return Err(format!("{at} must not contain control characters"));
        }
        if trimmed.chars().count() > MAX_CAPABILITY_VALUE_CHARS {
            return Err(format!(
                "{at} must be at most {MAX_CAPABILITY_VALUE_CHARS} characters"
            ));
        }
        if seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    if out.is_empty() {
        out.push("text".to_string());
    }
    Ok(out)
}

pub fn parse_model_capabilities_strict(value: Option<&Value>) -> Result<ModelCapabilities, String> {
    let field = "capabilities";
    let Some(value) = value else {
        return Ok(ModelCapabilities::default());
    };
    let Some(raw) = value.as_object() else {
        return Err(format!("{field} must be an object"));
    };
    let tools = strict_bool(raw.get("tools"), &format!("{field}.tools"), true)?;
    let temperature = strict_bool(
        raw.get("temperature"),
        &format!("{field}.temperature"),
        true,
    )?;
    let input = parse_capability_list(raw.get("input"), &format!("{field}.input"))?;
    let output = parse_capability_list(raw.get("output"), &format!("{field}.output"))?;
    Ok(ModelCapabilities {
        tools,
        input,
        output,
        temperature,
    })
}

pub fn parse_model_reasoning_strict(value: Option<&Value>) -> Result<ModelReasoning, String> {
    let field = "reasoning";
    let Some(value) = value else {
        return Ok(ModelReasoning::default());
    };
    let Some(raw) = value.as_object() else {
        return Err(format!("{field} must be an object"));
    };
    let mut efforts: Vec<String> = Vec::new();
    if let Some(raw_efforts) = raw.get("efforts") {
        let Some(arr) = raw_efforts.as_array() else {
            return Err(format!(
                "{field}.efforts must be an array of at most {MAX_REASONING_EFFORTS} strings"
            ));
        };
        if arr.len() > MAX_REASONING_EFFORTS {
            return Err(format!(
                "{field}.efforts must contain at most {MAX_REASONING_EFFORTS} entries"
            ));
        }
        let mut seen = std::collections::HashSet::new();
        for (index, entry) in arr.iter().enumerate() {
            let at = format!("{field}.efforts[{index}]");
            let Some(s) = entry.as_str() else {
                return Err(format!("{at} must be a string"));
            };
            let trimmed = s.trim();
            if control_chars(trimmed) {
                return Err(format!("{at} must not contain control characters"));
            }
            if !EFFORT_LEVELS.contains(&trimmed) {
                return Err(format!(
                    "Unknown reasoning effort \"{trimmed}\" (allowed: {})",
                    EFFORT_LEVELS.join(", ")
                ));
            }
            if seen.insert(trimmed.to_string()) {
                efforts.push(trimmed.to_string());
            }
        }
    }
    let supported = match raw.get("supported") {
        None => !efforts.is_empty(),
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err(format!("{field}.supported must be true or false")),
    };
    let default_raw = raw
        .get("defaultEffort")
        .or_else(|| raw.get("default_effort"))
        .unwrap_or(&Value::Null);
    let mut default_effort: Option<String> = None;
    if !default_raw.is_null() {
        let Some(s) = default_raw.as_str() else {
            return Err(format!("{field}.defaultEffort must be a string or null"));
        };
        let trimmed = s.trim();
        if !trimmed.is_empty() {
            if control_chars(trimmed) {
                return Err(format!(
                    "{field}.defaultEffort must not contain control characters"
                ));
            }
            if !EFFORT_LEVELS.contains(&trimmed) {
                return Err(format!("Unknown default reasoning effort \"{trimmed}\""));
            }
            if !efforts.iter().any(|e| e == trimmed) {
                return Err(format!(
                    "{field}.defaultEffort must be one of the advertised efforts"
                ));
            }
            default_effort = Some(trimmed.to_string());
        }
    }
    Ok(ModelReasoning {
        supported,
        efforts,
        default_effort,
    })
}

pub fn sanitize_provider_capabilities(value: Option<&Value>) -> ModelCapabilities {
    if let Ok(v) = parse_model_capabilities_strict(value) {
        return v;
    }
    let raw = value.and_then(|v| v.as_object());
    let list = |input: Option<&Value>| -> Vec<String> {
        let Some(arr) = input.and_then(|v| v.as_array()) else {
            return vec!["text".to_string()];
        };
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for entry in arr {
            if out.len() >= MAX_CAPABILITY_ENTRIES {
                break;
            }
            let Some(s) = entry.as_str() else { continue };
            let trimmed = s.trim();
            if trimmed.is_empty() || control_chars(trimmed) {
                continue;
            }
            if trimmed.chars().count() > MAX_CAPABILITY_VALUE_CHARS {
                continue;
            }
            if seen.insert(trimmed.to_string()) {
                out.push(trimmed.to_string());
            }
        }
        if out.is_empty() {
            out.push("text".to_string());
        }
        out
    };
    ModelCapabilities {
        tools: raw
            .and_then(|r| r.get("tools"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
        input: list(raw.and_then(|r| r.get("input"))),
        output: list(raw.and_then(|r| r.get("output"))),
        temperature: raw
            .and_then(|r| r.get("temperature"))
            .and_then(|v| v.as_bool())
            .unwrap_or(true),
    }
}

pub fn sanitize_provider_reasoning(value: Option<&Value>) -> ModelReasoning {
    if let Ok(v) = parse_model_reasoning_strict(value) {
        return v;
    }
    let raw = value.and_then(|v| v.as_object());
    let mut efforts: Vec<String> = Vec::new();
    if let Some(arr) = raw
        .and_then(|r| r.get("efforts"))
        .and_then(|v| v.as_array())
    {
        for entry in arr {
            if efforts.len() >= MAX_REASONING_EFFORTS {
                break;
            }
            let Some(s) = entry.as_str() else { continue };
            let trimmed = s.trim();
            if !EFFORT_LEVELS.contains(&trimmed) || efforts.iter().any(|e| e == trimmed) {
                continue;
            }
            efforts.push(trimmed.to_string());
        }
    }
    let supported = raw
        .and_then(|r| r.get("supported"))
        .and_then(|v| v.as_bool())
        .unwrap_or(!efforts.is_empty());
    let default_raw = raw.and_then(|r| r.get("defaultEffort").or_else(|| r.get("default_effort")));
    let default_effort = default_raw
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| efforts.iter().any(|e| e == s));
    ModelReasoning {
        supported,
        efforts,
        default_effort,
    }
}

fn to_safe_non_negative_int(value: Option<&Value>) -> Option<i64> {
    const MAX_SAFE: i64 = 9_007_199_254_740_991;
    match value? {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                if (0..=MAX_SAFE).contains(&i) {
                    return Some(i);
                }
            }
            if let Some(f) = n.as_f64() {
                if f.fract() == 0.0 && f >= 0.0 && f <= MAX_SAFE as f64 {
                    return Some(f as i64);
                }
            }
            None
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            let parsed = trimmed.parse::<i64>().ok()?;
            if (0..=MAX_SAFE).contains(&parsed) {
                Some(parsed)
            } else {
                None
            }
        }
        _ => None,
    }
}

pub fn normalize_provider_model(raw: &Value) -> Option<NormalizedModel> {
    let entry = raw.as_object()?;
    let raw_id = entry
        .get("id")
        .and_then(|v| v.as_str())
        .or_else(|| entry.get("model").and_then(|v| v.as_str()))?;
    let id = raw_id.trim();
    if id.is_empty() || control_chars(id) || id.chars().count() > MAX_MODEL_ID_CHARS {
        return None;
    }
    let mut name = id.to_string();
    if let Some(candidate) = entry.get("name").and_then(|v| v.as_str()) {
        let trimmed = candidate.trim();
        if !trimmed.is_empty() && !control_chars(trimmed) {
            name = trimmed.chars().take(MAX_MODEL_NAME_CHARS).collect();
        }
    }
    Some(NormalizedModel {
        id: id.to_string(),
        name,
        context_length: to_safe_non_negative_int(
            entry
                .get("context_length")
                .or_else(|| entry.get("contextLength")),
        ),
        max_output_tokens: to_safe_non_negative_int(
            entry
                .get("max_output_tokens")
                .or_else(|| entry.get("maxOutputTokens")),
        ),
        capabilities: sanitize_provider_capabilities(entry.get("capabilities")),
        reasoning: sanitize_provider_reasoning(entry.get("reasoning")),
    })
}

pub fn extract_models(payload: &Value) -> Vec<NormalizedModel> {
    let list = if let Some(arr) = payload.as_array() {
        Some(arr)
    } else {
        payload
            .get("data")
            .and_then(|v| v.as_array())
            .or_else(|| payload.get("models").and_then(|v| v.as_array()))
    };
    let mut out = Vec::new();
    if let Some(list) = list {
        for item in list {
            if let Some(normalized) = normalize_provider_model(item) {
                out.push(normalized);
            }
        }
    }
    out
}

fn highest_supported_effort(supported: &[String]) -> Option<String> {
    let mut best: Option<&String> = None;
    let mut best_index: i64 = -1;
    for effort in supported {
        let index = EFFORT_LEVELS
            .iter()
            .position(|e| e == effort)
            .map(|i| i as i64)
            .unwrap_or(-1);
        if index >= best_index {
            best = Some(effort);
            best_index = index;
        }
    }
    best.cloned().or_else(|| supported.first().cloned())
}

pub fn resolve_effort(
    requested: Option<&str>,
    supported: &[String],
    default_effort: Option<&str>,
) -> Option<String> {
    if supported.is_empty() {
        return None;
    }
    if let Some(req) = requested {
        if supported.iter().any(|s| s == req) {
            return Some(req.to_string());
        }
    }
    let Some(req) = requested else {
        if supported.iter().any(|s| s == "medium") {
            return Some("medium".to_string());
        }
        return supported.first().cloned();
    };
    let Some(target) = EFFORT_LEVELS.iter().position(|e| *e == req) else {
        if let Some(def) = default_effort {
            if supported.iter().any(|s| s == def) {
                return Some(def.to_string());
            }
        }
        if supported.iter().any(|s| s == "medium") {
            return Some("medium".to_string());
        }
        return highest_supported_effort(supported);
    };
    let mut best = supported[0].clone();
    let mut best_distance = usize::MAX;
    for candidate in supported {
        let Some(index) = EFFORT_LEVELS.iter().position(|e| *e == candidate) else {
            continue;
        };
        let distance = index.abs_diff(target);
        if distance < best_distance {
            best = candidate.clone();
            best_distance = distance;
        }
    }
    Some(best)
}
