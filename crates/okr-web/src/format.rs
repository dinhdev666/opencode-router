//! Compact number / time / token formatting helpers matching the dashboard copy.

pub fn now_ms() -> f64 {
    js_sys::Date::now()
}

fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|v| v.is_finite())
}

fn group_integer(int_part: &str) -> String {
    let (sign, digits) = if let Some(rest) = int_part.strip_prefix('-') {
        ("-", rest)
    } else {
        ("", int_part)
    };
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    let len = digits.len();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (len - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    format!("{sign}{out}")
}

fn format_decimal(value: f64, max_fraction: usize) -> String {
    if !value.is_finite() {
        return "0".into();
    }
    let rounded = format!("{:.*}", max_fraction, value);
    let trimmed = if rounded.contains('.') {
        rounded
            .trim_end_matches('0')
            .trim_end_matches('.')
            .to_string()
    } else {
        rounded
    };
    if let Some((int_part, frac)) = trimmed.split_once('.') {
        format!("{}.{}", group_integer(int_part), frac)
    } else {
        group_integer(&trimmed)
    }
}

pub fn format_number(value: Option<f64>) -> String {
    match finite(value) {
        None => "0".into(),
        Some(v) => format_decimal(v, 3),
    }
}

pub fn format_number_f(value: f64) -> String {
    format_number(Some(value))
}

pub fn format_compact(value: Option<f64>) -> String {
    let Some(value) = finite(value) else {
        return "0".into();
    };
    if value.abs() < 1000.0 {
        return format_number(Some(value));
    }
    const UNITS: [(&str, f64); 4] = [("T", 1e12), ("B", 1e9), ("M", 1e6), ("K", 1e3)];
    for (suffix, scale) in UNITS {
        if value.abs() >= scale {
            let scaled = value / scale;
            let mut text = format!("{scaled:.1}");
            if text.ends_with(".0") {
                text.truncate(text.len() - 2);
            }
            return format!("{text}{suffix}");
        }
    }
    format_number(Some(value))
}

pub fn format_tokens(value: Option<f64>) -> String {
    format_compact(value)
}

pub fn format_compact_f(value: f64) -> String {
    format_compact(Some(value))
}

pub fn format_percent(fraction: Option<f64>, digits: usize) -> String {
    let Some(v) = finite(fraction) else {
        return "—".into();
    };
    format!("{:.*}%", digits, v * 100.0)
}

pub fn format_percent_f(fraction: f64, digits: usize) -> String {
    format_percent(Some(fraction), digits)
}

pub fn format_duration(ms: Option<f64>) -> String {
    let Some(ms) = finite(ms) else {
        return "—".into();
    };
    if ms.abs() < 1.0 {
        return "0ms".into();
    }
    let rounded = ms.round();
    let magnitude = rounded.abs();
    if magnitude < 1000.0 {
        return format!("{}ms", rounded as i64);
    }
    if magnitude < 60_000.0 {
        let digits = if magnitude < 10_000.0 { 2 } else { 1 };
        return format!("{:.*}s", digits, ms / 1000.0);
    }
    let total_seconds = (ms / 1000.0).round() as i64;
    let days = total_seconds / 86_400;
    let hours = (total_seconds % 86_400) / 3600;
    let minutes = (total_seconds % 3600) / 60;
    let seconds = total_seconds % 60;
    if days > 0 {
        return format!("{days}d {hours}h");
    }
    if hours > 0 {
        return format!("{hours}h {minutes:02}m");
    }
    format!("{minutes}m {seconds:02}s")
}

pub fn format_duration_f(ms: f64) -> String {
    format_duration(Some(ms))
}

pub fn format_uptime(ms: Option<f64>) -> String {
    match finite(ms) {
        Some(v) if v > 0.0 => format_duration(Some(v)),
        _ => "—".into(),
    }
}

pub fn format_countdown(until: Option<f64>, now: f64) -> String {
    let Some(until) = until else {
        return "—".into();
    };
    let remaining = until - now;
    if remaining <= 0.0 {
        return "now".into();
    }
    format_duration(Some(remaining))
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

struct LocalParts {
    year: i32,
    month: usize,
    day: u32,
    hours: u32,
    minutes: u32,
    seconds: u32,
}

fn local_parts(ts: f64) -> LocalParts {
    let date = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(ts));
    LocalParts {
        year: date.get_full_year() as i32,
        month: date.get_month() as usize,
        day: date.get_date(),
        hours: date.get_hours(),
        minutes: date.get_minutes(),
        seconds: date.get_seconds(),
    }
}

pub fn format_date(ts: f64) -> String {
    let p = local_parts(ts);
    format!("{:02} {} {}", p.day, MONTHS[p.month.min(11)], p.year)
}

pub fn format_date_time_ts(ts: f64) -> String {
    let p = local_parts(ts);
    format!(
        "{:02} {} {}, {:02}:{:02}:{:02}",
        p.day,
        MONTHS[p.month.min(11)],
        p.year,
        p.hours,
        p.minutes,
        p.seconds
    )
}

pub fn format_date_time(ts: Option<f64>) -> String {
    match ts {
        Some(v) if v != 0.0 && v.is_finite() => format_date_time_ts(v),
        _ => "—".into(),
    }
}

pub fn format_relative(ts: Option<f64>, now: f64) -> String {
    let Some(ts) = ts.filter(|v| *v != 0.0 && v.is_finite()) else {
        return "—".into();
    };
    let diff = now - ts;
    if diff < 0.0 {
        return "in a moment".into();
    }
    if diff < 5_000.0 {
        return "just now".into();
    }
    if diff < 60_000.0 {
        return format!("{}s ago", (diff / 1000.0).floor() as i64);
    }
    if diff < 3_600_000.0 {
        return format!("{}m ago", (diff / 60_000.0).floor() as i64);
    }
    if diff < 86_400_000.0 {
        return format!("{}h ago", (diff / 3_600_000.0).floor() as i64);
    }
    if diff < 7.0 * 86_400_000.0 {
        return format!("{}d ago", (diff / 86_400_000.0).floor() as i64);
    }
    format_date(ts)
}

pub fn format_axis_time(ts: f64, span_ms: f64) -> String {
    let p = local_parts(ts);
    if span_ms <= 36.0 * 3_600_000.0 {
        format!("{:02}:{:02}", p.hours, p.minutes)
    } else {
        format!("{:02} {}", p.day, MONTHS[p.month.min(11)])
    }
}

pub fn title_case(value: &str) -> String {
    let replaced: String = value
        .chars()
        .map(|c| if c == '_' || c == '-' { ' ' } else { c })
        .collect();
    let mut out = String::new();
    let mut word_start = true;
    for ch in replaced.chars() {
        if ch.is_whitespace() {
            word_start = true;
            out.push(ch);
        } else if word_start {
            out.extend(ch.to_uppercase());
            word_start = false;
        } else {
            out.push(ch);
        }
    }
    out.trim().to_string()
}

pub fn surface_label(surface: Option<&str>) -> String {
    match surface {
        Some("chat") => "Chat".into(),
        Some("responses") => "Responses".into(),
        Some("messages") => "Messages".into(),
        Some("embeddings") => "Embeddings".into(),
        other => title_case(other.unwrap_or("unknown")),
    }
}

pub fn status_tone(status: Option<i64>) -> &'static str {
    match status {
        None => "neutral",
        Some(s) if (200..300).contains(&s) => "ok",
        Some(s) if (300..400).contains(&s) => "neutral",
        Some(429) => "warn",
        Some(s) if (400..500).contains(&s) => "warn",
        Some(s) if s >= 500 => "err",
        _ => "neutral",
    }
}

pub fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}
