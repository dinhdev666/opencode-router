pub const MAX_ERROR_MESSAGE_LENGTH: usize = 500;
pub const MAX_ERROR_CODE_LENGTH: usize = 128;

pub fn has_control_chars(value: &str) -> bool {
    value
        .chars()
        .any(|c| (c as u32) <= 0x1f || (c as u32) == 0x7f)
}

pub fn strip_control_chars(value: &str) -> String {
    value
        .chars()
        .filter(|c| !((*c as u32) <= 0x1f || (*c as u32) == 0x7f))
        .collect()
}

/// Strict integer parse matching JS regex ^-?[0-9]+$ and safe-integer range.
pub fn parse_strict_i64(text: &str) -> Option<i64> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let start = if bytes[0] == b'-' { 1 } else { 0 };
    if start == bytes.len() || !bytes[start..].iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed = trimmed.parse::<i64>().ok()?;
    const MAX_SAFE: i64 = 9_007_199_254_740_991;
    if !(-MAX_SAFE..=MAX_SAFE).contains(&parsed) {
        return None;
    }
    Some(parsed)
}

pub fn truncate_chars(value: &str, max: usize) -> String {
    value.chars().take(max).collect()
}
