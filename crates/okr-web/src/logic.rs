//! Pure dashboard rules shared by the pages, mirroring the TypeScript oracle.

use crate::format::format_compact;
use crate::types::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

pub const MAX_PAGE_SIZE: u32 = 500;
pub const DEFAULT_LOG_PAGE_SIZE: u32 = 25;
pub const LOG_OFFSET_MAX: u32 = 1_000_000;
pub const LOG_TIMESTAMP_MAX: f64 = 253_402_300_799_999.0;
pub const MAX_SAVED_VIEWS: usize = 10;
pub const MAX_LOG_SEARCH_LENGTH: usize = 200;

/* --------------------------------------------------------------- pagination */

pub fn normalize_log_page_size(value: Option<u32>) -> u32 {
    match value {
        Some(v) if (1..=MAX_PAGE_SIZE).contains(&v) => v,
        _ => DEFAULT_LOG_PAGE_SIZE,
    }
}
pub fn max_log_page(page_size: u32) -> u32 {
    (LOG_OFFSET_MAX / normalize_log_page_size(Some(page_size))) + 1
}
pub fn normalize_log_page(value: Option<u32>, page_size: u32) -> u32 {
    match value {
        Some(v) if v >= 1 && v <= max_log_page(page_size) => v,
        _ => 1,
    }
}
pub fn pagination_page_count(total: u64, page_size: u32, override_count: Option<u32>) -> u32 {
    if let Some(v) = override_count {
        return v.max(1);
    }
    if page_size == 0 {
        return 1;
    }
    total.div_ceil(page_size as u64).max(1) as u32
}
pub fn page_size_options(presets: &[u32], page_size: u32) -> Vec<u32> {
    let mut usable: Vec<u32> = presets
        .iter()
        .copied()
        .filter(|s| (1..=MAX_PAGE_SIZE).contains(s))
        .collect();
    if (1..=MAX_PAGE_SIZE).contains(&page_size) && !usable.contains(&page_size) {
        usable.push(page_size);
        usable.sort();
    }
    usable
}
pub fn client_page<T: Clone>(rows: &[T], page: u32, page_size: u32) -> Vec<T> {
    let page_count = (((rows.len() as f64) / page_size.max(1) as f64).ceil() as u32).max(1);
    let safe_page = page.min(page_count).max(1);
    let start = ((safe_page - 1) * page_size) as usize;
    rows.iter()
        .skip(start)
        .take(page_size as usize)
        .cloned()
        .collect()
}

/* -------------------------------------------------------------- log filters */

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LogFilters {
    pub surface: String,
    pub ok: String,
    pub stream: String,
    pub range: String,
    pub from: String,
    pub to: String,
    pub model: String,
    pub provider_id: String,
    pub key_id: String,
    pub search: String,
    pub page: u32,
    pub page_size: u32,
    pub live_tail: bool,
    pub time_mode: String,
}
impl Default for LogFilters {
    fn default() -> Self {
        Self {
            surface: "all".into(),
            ok: "all".into(),
            stream: "all".into(),
            range: "any".into(),
            from: String::new(),
            to: String::new(),
            model: String::new(),
            provider_id: String::new(),
            key_id: String::new(),
            search: String::new(),
            page: 1,
            page_size: DEFAULT_LOG_PAGE_SIZE,
            live_tail: false,
            time_mode: "relative".into(),
        }
    }
}

fn enc_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => {
                out.push(*b as char)
            }
            b' ' => out.push('+'),
            other => out.push_str(&format!("%{:02X}", other)),
        }
    }
    out
}

impl LogFilters {
    pub fn from_pairs(get: impl Fn(&str) -> Option<String>) -> Self {
        let mut f = Self::default();
        let text = |k: &str| get(k).unwrap_or_default();
        let pick = |v: Option<String>, allowed: &[&str], fallback: &str| {
            v.filter(|s| allowed.contains(&s.as_str()))
                .unwrap_or_else(|| fallback.to_string())
        };
        f.surface = pick(
            Some(text("surface")),
            &["all", "chat", "responses", "messages", "embeddings"],
            "all",
        );
        f.ok = pick(Some(text("ok")), &["all", "ok", "error"], "all");
        f.stream = pick(Some(text("stream")), &["all", "stream", "buffered"], "all");
        f.range = pick(
            Some(text("range")),
            &["any", "15m", "1h", "24h", "7d", "custom"],
            "any",
        );
        f.from = text("from");
        f.to = text("to");
        f.model = text("model");
        f.provider_id = text("provider");
        f.key_id = text("key");
        f.search = text("q");
        let page_size = normalize_log_page_size(get("size").and_then(|s| s.parse::<u32>().ok()));
        f.page = normalize_log_page(get("page").and_then(|s| s.parse::<u32>().ok()), page_size);
        f.page_size = page_size;
        f.live_tail = get("tail").map(|v| v == "1").unwrap_or(false);
        f.time_mode = pick(Some(text("time")), &["relative", "absolute"], "relative");
        f
    }
    pub fn from_query_string(query: &str) -> Self {
        let mut map: HashMap<String, String> = HashMap::new();
        for pair in query.trim_start_matches('?').split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            map.insert(decode_component(k), decode_component(v));
        }
        Self::from_pairs(|k| map.get(k).cloned())
    }
    pub fn to_query_string(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        let mut add =
            |k: &str, v: &str| parts.push(format!("{}={}", enc_component(k), enc_component(v)));
        if self.surface != "all" {
            add("surface", &self.surface);
        }
        if self.ok != "all" {
            add("ok", &self.ok);
        }
        if self.stream != "all" {
            add("stream", &self.stream);
        }
        if self.range != "any" {
            add("range", &self.range);
        }
        if !self.from.is_empty() {
            add("from", &self.from);
        }
        if !self.to.is_empty() {
            add("to", &self.to);
        }
        if !self.model.is_empty() {
            add("model", &self.model);
        }
        if !self.provider_id.is_empty() {
            add("provider", &self.provider_id);
        }
        if !self.key_id.is_empty() {
            add("key", &self.key_id);
        }
        if !self.search.is_empty() {
            add("q", &self.search);
        }
        if self.page > 1 {
            add("page", &self.page.to_string());
        }
        if self.page_size != DEFAULT_LOG_PAGE_SIZE {
            add("size", &self.page_size.to_string());
        }
        if self.live_tail {
            add("tail", "1");
        }
        if self.time_mode != "relative" {
            add("time", &self.time_mode);
        }
        parts.join("&")
    }
    pub fn href(&self) -> String {
        let q = self.to_query_string();
        if q.is_empty() {
            "/dashboard/logs".into()
        } else {
            format!("/dashboard/logs?{q}")
        }
    }
    pub fn normalized(mut self) -> Self {
        self.page_size = normalize_log_page_size(Some(self.page_size));
        self.page = normalize_log_page(Some(self.page), self.page_size);
        self
    }
}

fn decode_component(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

pub const LOG_RANGE_MS: [(&str, f64); 4] = [
    ("15m", 900_000.0),
    ("1h", 3_600_000.0),
    ("24h", 86_400_000.0),
    ("7d", 604_800_000.0),
];

pub fn parse_epoch_ms(raw: &str) -> Option<f64> {
    let value = raw.trim();
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let parsed: f64 = value.parse().ok()?;
    if !parsed.is_finite() || parsed < 0.0 || parsed > LOG_TIMESTAMP_MAX {
        return None;
    }
    Some(parsed)
}

pub fn epoch_ms_to_local_input(ms: f64) -> String {
    if !ms.is_finite() || ms < 0.0 || ms > LOG_TIMESTAMP_MAX {
        return String::new();
    }
    let date = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(ms));
    let base = format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}",
        date.get_full_year(),
        date.get_month() + 1,
        date.get_date(),
        date.get_hours(),
        date.get_minutes()
    );
    if date.get_seconds() == 0 {
        base
    } else {
        format!("{base}:{:02}", date.get_seconds())
    }
}

pub fn local_input_to_epoch_ms(value: &str) -> Option<f64> {
    let trimmed = value.trim();
    let (date_part, time_part) = trimmed.split_once('T')?;
    let mut dp = date_part.split('-');
    let y: i32 = dp.next()?.parse().ok()?;
    let mo: u32 = dp.next()?.parse().ok()?;
    let d: u32 = dp.next()?.parse().ok()?;
    if dp.next().is_some() {
        return None;
    }
    let mut tp = time_part.split(':');
    let h: u32 = tp.next()?.parse().ok()?;
    let mi: u32 = tp.next()?.parse().ok()?;
    let s: u32 = match tp.next() {
        Some(v) => v.parse().ok()?,
        None => 0,
    };
    if tp.next().is_some() {
        return None;
    }
    let date = js_sys::Date::new_with_year_month_day_hr_min_sec_milli(
        y as u32,
        mo.saturating_sub(1) as i32,
        d as i32,
        h as i32,
        mi as i32,
        s as i32,
        0,
    );
    if date.get_full_year() != y as u32
        || date.get_month() != mo.saturating_sub(1)
        || date.get_date() != d
        || date.get_hours() != h
        || date.get_minutes() != mi
        || date.get_seconds() != s
    {
        return None;
    }
    let ms = date.get_time();
    if (0.0..=LOG_TIMESTAMP_MAX).contains(&ms) {
        Some(ms)
    } else {
        None
    }
}

pub fn validate_absolute_range(from: &str, to: &str) -> Result<(f64, f64), String> {
    if from.trim().is_empty() || to.trim().is_empty() {
        return Err("Choose both a start and an end time for the custom range.".into());
    }
    let since = parse_epoch_ms(from)
        .ok_or_else(|| "Start time is not a valid date and time.".to_string())?;
    let until =
        parse_epoch_ms(to).ok_or_else(|| "End time is not a valid date and time.".to_string())?;
    if since >= until {
        return Err("Start time must be before the end time.".into());
    }
    Ok((since, until))
}

pub fn log_filters_to_query(filters: &LogFilters, now: f64) -> Vec<(String, String)> {
    let limit = normalize_log_page_size(Some(filters.page_size));
    let offset = (normalize_log_page(Some(filters.page), limit) - 1) * limit;
    let mut q: Vec<(String, String)> = vec![
        ("limit".into(), limit.to_string()),
        ("offset".into(), offset.to_string()),
    ];
    if filters.surface != "all" {
        q.push(("surface".into(), filters.surface.clone()));
    }
    if filters.ok == "ok" {
        q.push(("ok".into(), "true".into()));
    }
    if filters.ok == "error" {
        q.push(("ok".into(), "false".into()));
    }
    if filters.stream != "all" {
        q.push(("stream".into(), (filters.stream == "stream").to_string()));
    }
    if !filters.model.trim().is_empty() {
        q.push(("model".into(), filters.model.trim().to_string()));
    }
    if !filters.provider_id.is_empty() {
        q.push(("providerId".into(), filters.provider_id.clone()));
    }
    if !filters.key_id.is_empty() {
        q.push(("keyId".into(), filters.key_id.clone()));
    }
    if !filters.search.trim().is_empty() {
        q.push(("search".into(), filters.search.trim().to_string()));
    }
    if filters.range == "custom" {
        if let Ok((s, u)) = validate_absolute_range(&filters.from, &filters.to) {
            q.push(("since".into(), s.to_string()));
            q.push(("until".into(), u.to_string()));
        }
    } else if filters.range != "any" {
        if let Some((_, ms)) = LOG_RANGE_MS.iter().find(|(k, _)| *k == filters.range) {
            q.push(("since".into(), (now - ms).to_string()));
        }
    }
    q
}

/* ---------------------------------------------------------------- log sort */

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LogSort {
    pub key: String,
    pub dir: String,
}
impl Default for LogSort {
    fn default() -> Self {
        Self {
            key: "ts".into(),
            dir: "desc".into(),
        }
    }
}
pub fn toggle_sort(current: &LogSort, key: &str) -> LogSort {
    if current.key == key {
        LogSort {
            key: key.into(),
            dir: if current.dir == "asc" {
                "desc".into()
            } else {
                "asc".into()
            },
        }
    } else {
        LogSort {
            key: key.into(),
            dir: "desc".into(),
        }
    }
}
pub fn aria_sort_for(sort: &LogSort, key: &str) -> &'static str {
    if sort.key != key {
        "none"
    } else if sort.dir == "asc" {
        "ascending"
    } else {
        "descending"
    }
}
fn sort_value(log: &RequestLog, key: &str) -> Option<f64> {
    match key {
        "ts" => Some(log.ts),
        "status" => Some(log.status as f64),
        "latencyMs" => log.latency_ms,
        "totalTokens" => Some(log.total_tokens as f64),
        _ => None,
    }
}
pub fn sort_logs(logs: &[RequestLog], sort: &LogSort) -> Vec<RequestLog> {
    if sort.key == "ts" && sort.dir == "desc" {
        return logs.to_vec();
    }
    let direction = if sort.dir == "asc" { 1.0 } else { -1.0 };
    let mut out = logs.to_vec();
    out.sort_by(|a, b| {
        let (a, b) = (sort_value(a, &sort.key), sort_value(b, &sort.key));
        match (a, b) {
            (None, None) => std::cmp::Ordering::Equal,
            (None, Some(_)) => std::cmp::Ordering::Greater,
            (Some(_), None) => std::cmp::Ordering::Less,
            (Some(a), Some(b)) => a
                .partial_cmp(&b)
                .map(|o| if direction < 0.0 { o.reverse() } else { o })
                .unwrap_or(std::cmp::Ordering::Equal),
        }
    });
    out
}

/* ------------------------------------------------------------- saved views */

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct SavedView {
    pub name: String,
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort: Option<LogSort>,
}
const VIEWS_KEY: &str = "opencode-router.logs.saved-views";
fn local_storage() -> Option<web_sys::Storage> {
    web_sys::window()?.local_storage().ok().flatten()
}
pub fn read_saved_views() -> Vec<SavedView> {
    let Some(storage) = local_storage() else {
        return Vec::new();
    };
    let Some(raw) = storage.get_item(VIEWS_KEY).ok().flatten() else {
        return Vec::new();
    };
    let Ok(Value::Array(arr)) = serde_json::from_str::<Value>(&raw) else {
        return Vec::new();
    };
    arr.into_iter()
        .filter_map(|v| serde_json::from_value::<SavedView>(v).ok())
        .take(MAX_SAVED_VIEWS)
        .collect()
}
pub fn write_saved_views(views: &[SavedView]) {
    if let Some(storage) = local_storage() {
        if let Ok(raw) = serde_json::to_string(views) {
            let _ = storage.set_item(VIEWS_KEY, &raw);
        }
    }
}
pub fn parse_saved_views(raw: &str) -> Option<Vec<SavedView>> {
    let Value::Array(arr) = serde_json::from_str::<Value>(raw).ok()? else {
        return None;
    };
    let mut out = Vec::new();
    for v in arr {
        let view: SavedView = serde_json::from_value(v).ok()?;
        let sort_ok = view
            .sort
            .as_ref()
            .map(|s| {
                ["ts", "status", "latencyMs", "totalTokens"].contains(&s.key.as_str())
                    && ["asc", "desc"].contains(&s.dir.as_str())
            })
            .unwrap_or(true);
        if !sort_ok {
            return None;
        }
        out.push(view);
    }
    out.truncate(MAX_SAVED_VIEWS);
    Some(out)
}
pub fn serialize_saved_views(views: &[SavedView]) -> String {
    serde_json::to_string_pretty(
        &views
            .iter()
            .take(MAX_SAVED_VIEWS)
            .cloned()
            .collect::<Vec<_>>(),
    )
    .unwrap_or_else(|_| "[]".into())
}
pub fn matching_saved_view(views: &[SavedView], filters: &LogFilters) -> String {
    let current = filters.clone().normalized().to_query_string();
    views
        .iter()
        .find(|v| {
            LogFilters::from_query_string(&v.query)
                .normalized()
                .to_query_string()
                == current
        })
        .map(|v| v.name.clone())
        .unwrap_or_default()
}
pub fn rename_saved_view(views: &[SavedView], old: &str, next: &str) -> Vec<SavedView> {
    let name = next.trim();
    if name.is_empty() || views.iter().any(|v| v.name == name && v.name != old) {
        return views.to_vec();
    }
    views
        .iter()
        .map(|v| {
            if v.name == old {
                SavedView {
                    name: name.into(),
                    ..v.clone()
                }
            } else {
                v.clone()
            }
        })
        .collect()
}

/* ------------------------------------------------------- key/provider forms */

pub fn models_to_text(models: &[String]) -> String {
    models.join("\n")
}
pub fn models_from_text(value: &str) -> Vec<String> {
    value
        .split('\n')
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect()
}
pub const KEY_SURFACES: [&str; 5] = ["chat", "responses", "messages", "embeddings", "models"];

/// Comma- or newline-separated list input used by key restriction fields.
pub fn list_from_text(value: &str) -> Vec<String> {
    value
        .split([',', '\n', '\r'])
        .map(|part| part.trim())
        .filter(|part| !part.is_empty())
        .map(|part| part.to_string())
        .collect()
}
pub fn restrictions_to_text(items: &[String]) -> String {
    items.join("\n")
}
fn valid_cidr(raw: &str) -> bool {
    let (ip, prefix) = match raw.split_once('/') {
        Some((ip, prefix)) => (ip, Some(prefix)),
        None => (raw, None),
    };
    let Ok(addr) = ip.parse::<std::net::IpAddr>() else {
        return false;
    };
    let Some(prefix) = prefix else {
        return true;
    };
    if prefix.is_empty() || !prefix.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let Ok(prefix) = prefix.parse::<u8>() else {
        return false;
    };
    prefix
        <= match addr {
            std::net::IpAddr::V4(_) => 32,
            std::net::IpAddr::V6(_) => 128,
        }
}
pub type KeyFieldErrors = (Option<String>, Option<String>);
pub fn key_access_from_fields(
    cidrs_text: &str,
    surfaces_text: &str,
) -> Result<(Vec<String>, Vec<String>), KeyFieldErrors> {
    let mut cidr_error = None;
    let mut surface_error = None;
    let mut cidrs: Vec<String> = Vec::new();
    for cidr in list_from_text(cidrs_text) {
        if cidrs.len() >= 64 {
            cidr_error = Some("List at most 64 CIDR ranges.".to_string());
            break;
        }
        if cidr.chars().count() > 64 {
            cidr_error = Some("Every CIDR range must be at most 64 characters.".to_string());
        } else if !valid_cidr(&cidr) {
            cidr_error =
                Some("Enter CIDR ranges like 203.0.113.0/24 or 2001:db8::/32.".to_string());
        } else if !cidrs.contains(&cidr) {
            cidrs.push(cidr);
        }
    }
    let mut surfaces: Vec<String> = Vec::new();
    for surface in list_from_text(surfaces_text) {
        let surface = surface.to_ascii_lowercase();
        if surfaces.len() >= 8 {
            surface_error = Some("List at most 8 surfaces.".to_string());
            break;
        }
        if !KEY_SURFACES.contains(&surface.as_str()) {
            surface_error = Some(format!("Allowed surfaces: {}.", KEY_SURFACES.join(", ")));
        } else if !surfaces.contains(&surface) {
            surfaces.push(surface);
        }
    }
    if cidr_error.is_some() || surface_error.is_some() {
        Err((cidr_error, surface_error))
    } else {
        Ok((cidrs, surfaces))
    }
}
pub fn date_time_local_value(ts: Option<f64>) -> String {
    let Some(ms) = ts.filter(|v| v.is_finite()) else {
        return String::new();
    };
    let v = epoch_ms_to_local_input(ms);
    if v.len() >= 16 {
        v[..16].to_string()
    } else {
        v
    }
}
pub fn key_status(key: &ApiKey, now: f64) -> &'static str {
    if key.revoked_at.is_some() {
        return "revoked";
    }
    if let Some(exp) = key.expires_at {
        if exp <= now {
            return "expired";
        }
    }
    if key.enabled {
        "active"
    } else {
        "disabled"
    }
}
pub fn limits_from_fields(
    rate_limit: &str,
    models_text: &str,
) -> Result<(u64, Vec<String>), KeyFieldErrors> {
    let raw = rate_limit.trim();
    let mut err_rate = None;
    let mut rate = 0u64;
    if !raw.is_empty() {
        if !raw.bytes().all(|b| b.is_ascii_digit()) {
            err_rate = Some("Requests per minute must be a whole number (0 = unlimited).".into());
        } else {
            rate = raw.parse().unwrap_or(u64::MAX);
            if rate > 100_000 {
                err_rate = Some("Requests per minute must be between 0 and 100000.".into());
            }
        }
    }
    let models = models_from_text(models_text);
    let mut err_models = None;
    if models.len() > 200 {
        err_models = Some("List at most 200 model ids.".into());
    } else if models.iter().any(|m| m.chars().count() > 200) {
        err_models = Some("Every model id must be at most 200 characters.".into());
    }
    if err_rate.is_some() || err_models.is_some() {
        Err((err_rate, err_models))
    } else {
        Ok((rate, models))
    }
}
pub fn expiry_from_input(value: &str, now: f64) -> Result<Option<f64>, String> {
    let raw = value.trim();
    if raw.is_empty() {
        return Ok(None);
    }
    let Some(ms) = local_input_to_epoch_ms(raw) else {
        return Err("Enter a valid expiry date and time.".into());
    };
    if ms <= now {
        return Err("Expiry must be in the future.".into());
    }
    Ok(Some(ms))
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyEditPatch {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limit_rpm: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_models: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_cidrs: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_surfaces: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<Option<f64>>,
}
#[derive(Default)]
pub struct KeyEditErrors {
    pub name: Option<String>,
    pub rate_limit: Option<String>,
    pub models: Option<String>,
    pub expires_at: Option<String>,
    pub cidrs: Option<String>,
    pub surfaces: Option<String>,
}
pub struct KeyEditForm<'a> {
    pub name: &'a str,
    pub rate_limit: &'a str,
    pub models: &'a str,
    pub cidrs: &'a str,
    pub surfaces: &'a str,
    pub expires_at: &'a str,
}
pub fn key_edit_patch(
    key: &ApiKey,
    form: KeyEditForm<'_>,
    now: f64,
) -> Result<KeyEditPatch, Box<KeyEditErrors>> {
    let mut en = None;
    let mut er = None;
    let mut em = None;
    let mut ee = None;
    let mut ec = None;
    let mut es = None;
    let name = form.name.trim();
    if name.is_empty() {
        en = Some("Give the key a name so you can identify it later.".into());
    }
    let raw_rate = form.rate_limit.trim();
    let mut rate_limit_rpm = 0u64;
    if !raw_rate.is_empty() {
        let parsed = if raw_rate.bytes().all(|b| b.is_ascii_digit()) {
            raw_rate.parse::<u64>().ok()
        } else {
            None
        };
        match parsed {
            Some(v) if v <= 100_000 => rate_limit_rpm = v,
            _ => {
                er = Some("Requests per minute must be a whole number between 0 and 100000.".into())
            }
        }
    }
    let allowed = models_from_text(form.models);
    if allowed.len() > 200 {
        em = Some("List at most 200 model ids.".into());
    } else if allowed.iter().any(|m| m.chars().count() > 200) {
        em = Some("Every model id must be at most 200 characters.".into());
    }
    let (allowed_cidrs, allowed_surfaces) = match key_access_from_fields(form.cidrs, form.surfaces)
    {
        Ok(values) => values,
        Err((cidr_error, surface_error)) => {
            ec = cidr_error;
            es = surface_error;
            (Vec::new(), Vec::new())
        }
    };
    let current_local = date_time_local_value(key.expires_at);
    let mut expiry_patch: Option<Option<f64>> = None;
    if form.expires_at.trim() != current_local {
        if form.expires_at.trim().is_empty() {
            if key.expires_at.is_some() {
                expiry_patch = Some(None);
            }
        } else {
            match local_input_to_epoch_ms(form.expires_at.trim()) {
                None => ee = Some("Enter a valid expiry date and time.".into()),
                Some(ms) if ms <= now => ee = Some("Expiry must be in the future.".into()),
                Some(ms) => expiry_patch = Some(Some(ms)),
            }
        }
    }
    if en.is_some() || er.is_some() || em.is_some() || ee.is_some() || ec.is_some() || es.is_some()
    {
        return Err(Box::new(KeyEditErrors {
            name: en,
            rate_limit: er,
            models: em,
            expires_at: ee,
            cidrs: ec,
            surfaces: es,
        }));
    }
    Ok(KeyEditPatch {
        name: name.into(),
        rate_limit_rpm: if rate_limit_rpm != key.rate_limit_rpm {
            Some(rate_limit_rpm)
        } else {
            None
        },
        allowed_models: if allowed != key.allowed_models {
            Some(allowed)
        } else {
            None
        },
        allowed_cidrs: if allowed_cidrs != key.allowed_cidrs {
            Some(allowed_cidrs)
        } else {
            None
        },
        allowed_surfaces: if allowed_surfaces != key.allowed_surfaces {
            Some(allowed_surfaces)
        } else {
            None
        },
        expires_at: expiry_patch,
    })
}

#[derive(Clone, Debug)]
pub struct ProviderForm {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub priority: String,
    pub enabled: bool,
    pub headers_text: String,
    pub model_aliases_text: String,
    pub max_concurrency: String,
    pub weight: String,
}
impl Default for ProviderForm {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            base_url: String::new(),
            api_key: String::new(),
            priority: "0".into(),
            enabled: true,
            headers_text: String::new(),
            model_aliases_text: "{}".into(),
            max_concurrency: "0".into(),
            weight: "1".into(),
        }
    }
}
pub fn provider_to_form(p: &Provider) -> ProviderForm {
    ProviderForm {
        id: p.id.clone(),
        name: p.name.clone(),
        base_url: p.base_url.clone(),
        api_key: String::new(),
        priority: p.priority.to_string(),
        enabled: p.enabled,
        headers_text: String::new(),
        model_aliases_text: serde_json::to_string_pretty(&p.model_aliases)
            .unwrap_or_else(|_| "{}".into()),
        max_concurrency: p.max_concurrency.to_string(),
        weight: p.weight.to_string(),
    }
}
pub fn validate_provider(draft: &ProviderForm, editing: bool) -> HashMap<&'static str, String> {
    let mut next = HashMap::new();
    let name = draft.name.trim();
    if name.is_empty() {
        next.insert("name", "Name is required.".into());
    }
    let base = draft.base_url.trim();
    if base.is_empty() {
        next.insert("baseUrl", "Base URL is required.".into());
    } else if !(base.to_ascii_lowercase().starts_with("http://")
        || base.to_ascii_lowercase().starts_with("https://"))
    {
        next.insert(
            "baseUrl",
            "Base URL must start with http:// or https://".into(),
        );
    }
    if !editing && draft.api_key.trim().is_empty() {
        next.insert("apiKey", "API key is required.".into());
    }
    if !draft.priority.trim().is_empty() {
        match draft.priority.parse::<i64>() {
            Ok(v) if (0..=10_000).contains(&v) => {}
            _ => {
                next.insert(
                    "priority",
                    "Priority must be a whole number between 0 and 10000.".into(),
                );
            }
        }
    }
    let is_object = |text: &str| -> bool {
        if text.trim().is_empty() {
            return true;
        }
        matches!(serde_json::from_str::<Value>(text), Ok(Value::Object(_)))
    };
    if !is_object(&draft.headers_text) {
        next.insert(
            "headersText",
            "Enter a JSON object of header names to values.".into(),
        );
    }
    if !is_object(&draft.model_aliases_text) {
        next.insert(
            "modelAliasesText",
            "Enter a JSON object of model aliases.".into(),
        );
    }
    let concurrency: i64 = if draft.max_concurrency.is_empty() {
        0
    } else {
        draft.max_concurrency.parse().unwrap_or(-1)
    };
    if !(0..=1000).contains(&concurrency) {
        next.insert(
            "maxConcurrency",
            "Concurrency must be a whole number between 0 and 1000.".into(),
        );
    }
    let weight: i64 = if draft.weight.is_empty() {
        1
    } else {
        draft.weight.parse().unwrap_or(-1)
    };
    if !(1..=100).contains(&weight) {
        next.insert(
            "weight",
            "Weight must be a whole number between 1 and 100.".into(),
        );
    }
    next
}

#[derive(Clone, Debug, PartialEq)]
pub struct ModelForm {
    pub id: String,
    pub name: String,
    pub context_length: String,
    pub max_output_tokens: String,
    pub tools: bool,
    pub temperature: bool,
    pub input: Vec<String>,
    pub output: Vec<String>,
    pub reasoning_supported: bool,
    pub efforts: Vec<String>,
    pub default_effort: String,
    pub enabled: bool,
}
impl Default for ModelForm {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            context_length: String::new(),
            max_output_tokens: String::new(),
            tools: true,
            temperature: true,
            input: vec!["text".into()],
            output: vec!["text".into()],
            reasoning_supported: false,
            efforts: Vec::new(),
            default_effort: String::new(),
            enabled: true,
        }
    }
}
pub fn model_form_from(m: &ModelRow) -> ModelForm {
    ModelForm {
        id: m.id.clone(),
        name: m.name.clone(),
        context_length: m
            .context_length
            .map(|v| format!("{}", v as i64))
            .unwrap_or_default(),
        max_output_tokens: m
            .max_output_tokens
            .map(|v| format!("{}", v as i64))
            .unwrap_or_default(),
        tools: m.capabilities.tools,
        temperature: m.capabilities.temperature,
        input: m.capabilities.input.clone(),
        output: m.capabilities.output.clone(),
        reasoning_supported: m.reasoning.supported,
        efforts: m.reasoning.efforts.clone(),
        default_effort: m.reasoning.default_effort.clone().unwrap_or_default(),
        enabled: m.enabled,
    }
}
pub fn toggle_value(list: &[String], value: &str) -> Vec<String> {
    if list.iter().any(|v| v == value) {
        list.iter()
            .filter(|v| v.as_str() != value)
            .cloned()
            .collect()
    } else {
        let mut out = list.to_vec();
        out.push(value.into());
        out
    }
}
pub fn options_including_stored(base: &[&str], stored: &[String]) -> Vec<String> {
    let mut out: Vec<String> = base.iter().map(|s| s.to_string()).collect();
    for s in stored {
        if !out.contains(s) {
            out.push(s.clone());
        }
    }
    out
}
pub fn with_efforts(mut form: ModelForm, efforts: Vec<String>) -> ModelForm {
    if !form.default_effort.is_empty() && !efforts.contains(&form.default_effort) {
        form.default_effort.clear();
    }
    form.efforts = efforts;
    form
}
fn numeric_field_error(raw: &str) -> Option<&'static str> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    if !value.bytes().all(|b| b.is_ascii_digit()) {
        return Some("Must be a non-negative whole number.");
    }
    if value.parse::<u64>().is_err() {
        return Some("Must be a non-negative whole number.");
    }
    None
}
pub fn validate_model_draft(draft: &ModelForm, editing: bool) -> HashMap<&'static str, String> {
    let mut next = HashMap::new();
    if !editing && draft.id.trim().is_empty() {
        next.insert(
            "id",
            "Model id is required, e.g. opencode/flint-40b-free".into(),
        );
    }
    if let Some(e) = numeric_field_error(&draft.context_length) {
        next.insert("contextLength", e.into());
    }
    if let Some(e) = numeric_field_error(&draft.max_output_tokens) {
        next.insert("maxOutputTokens", e.into());
    }
    if draft.reasoning_supported && draft.efforts.is_empty() {
        next.insert(
            "efforts",
            "Pick at least one reasoning effort or disable reasoning.".into(),
        );
    }
    if draft.reasoning_supported
        && !draft.default_effort.is_empty()
        && !draft.efforts.contains(&draft.default_effort)
    {
        next.insert(
            "defaultEffort",
            "Pick a default effort from the supported list, or leave it on the provider default."
                .into(),
        );
    }
    next
}
pub fn build_model_payload(draft: &ModelForm) -> Value {
    let input = if draft.input.is_empty() {
        vec!["text".to_string()]
    } else {
        draft.input.clone()
    };
    let output = if draft.output.is_empty() {
        vec!["text".to_string()]
    } else {
        draft.output.clone()
    };
    let default_effort = if draft.reasoning_supported
        && !draft.default_effort.is_empty()
        && draft.efforts.contains(&draft.default_effort)
    {
        Value::String(draft.default_effort.clone())
    } else {
        Value::Null
    };
    serde_json::json!({
        "name": if draft.name.trim().is_empty() { draft.id.trim() } else { draft.name.trim() },
        "contextLength": draft.context_length.trim().parse::<u64>().ok(),
        "maxOutputTokens": draft.max_output_tokens.trim().parse::<u64>().ok(),
        "capabilities": { "tools": draft.tools, "temperature": draft.temperature, "input": input, "output": output },
        "reasoning": { "supported": draft.reasoning_supported, "efforts": if draft.reasoning_supported { draft.efforts.clone() } else { Vec::new() }, "defaultEffort": default_effort },
        "enabled": draft.enabled
    })
}

/* --------------------------------------------------------------- settings */

pub fn settings_values(view: &HashMap<String, Value>) -> SettingsValues {
    view.iter()
        .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
        .collect()
}
pub fn settings_defaults() -> SettingsValues {
    [
        ("rotation_strategy", "round-robin"),
        ("max_retries", "3"),
        ("provider_cooldown_ms", "60"),
        ("request_timeout_ms", "600"),
        ("request_total_timeout_ms", "900"),
        ("auto_sync_models", "false"),
        ("model_sync_interval_ms", "10800"),
        ("log_retention_days", "3"),
        ("log_max_rows", "0"),
        ("rollup_retention_days", "90"),
        ("audit_retention_days", "90"),
        ("model_allow_unknown", "false"),
        ("upstream_user_agent", "opencode-router/1.0"),
        ("stream_idle_timeout_ms", "120"),
        ("upstream_response_max_bytes", "0"),
        ("alert_event_quota", "true"),
        ("alert_event_rate_limit", "true"),
        ("alert_error_rate_threshold_percent", "0"),
        ("alert_webhook_url", ""),
        ("alert_min_severity", "warn"),
        ("response_cache_enabled", "false"),
        ("response_cache_ttl_ms", "60"),
        ("response_cache_max_entries", "256"),
        ("auto_backup_enabled", "false"),
        ("backup_interval_ms", "86400"),
        ("backup_keep", "14"),
    ]
    .iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect()
}
pub const SECOND_SETTINGS: [&str; 6] = [
    "provider_cooldown_ms",
    "request_timeout_ms",
    "model_sync_interval_ms",
    "stream_idle_timeout_ms",
    "response_cache_ttl_ms",
    "backup_interval_ms",
];
fn ms_to_seconds(value: &str) -> String {
    value
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .map(|v| format!("{}", (v / 1000.0).round() as i64))
        .unwrap_or_default()
}
fn seconds_to_ms(value: &str) -> String {
    value
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .map(|v| format!("{}", (v * 1000.0).round() as i64))
        .unwrap_or_default()
}
pub fn to_display_settings(values: &SettingsValues) -> SettingsValues {
    values
        .iter()
        .map(|(k, v)| {
            (
                k.clone(),
                if SECOND_SETTINGS.contains(&k.as_str()) {
                    ms_to_seconds(v)
                } else {
                    v.clone()
                },
            )
        })
        .collect()
}
pub fn to_server_settings(values: &SettingsValues) -> SettingsValues {
    values
        .iter()
        .map(|(k, v)| {
            (
                k.clone(),
                if SECOND_SETTINGS.contains(&k.as_str()) {
                    seconds_to_ms(v)
                } else {
                    v.clone()
                },
            )
        })
        .collect()
}
pub fn same_values(a: &SettingsValues, b: &SettingsValues) -> bool {
    let mut keys: Vec<&String> = a.keys().chain(b.keys()).collect();
    keys.sort();
    keys.dedup();
    keys.iter().all(|k| a.get(*k) == b.get(*k))
}
pub fn compute_dirty_keys(
    draft: Option<&SettingsValues>,
    baseline: Option<&SettingsValues>,
) -> Vec<String> {
    let (Some(draft), Some(base)) = (draft, baseline) else {
        return Vec::new();
    };
    let mut keys: Vec<String> = draft
        .keys()
        .filter(|k| draft.get(*k) != base.get(*k))
        .cloned()
        .collect();
    keys.sort();
    keys
}
pub fn numeric_specs() -> Vec<(&'static str, i64, i64, Option<i64>, &'static str)> {
    vec![
        (
            "max_retries",
            1,
            10,
            None,
            "Providers tried per request, including the first.",
        ),
        (
            "provider_cooldown_ms",
            0,
            3600,
            None,
            "Seconds a failing provider is skipped (0–3600).",
        ),
        (
            "request_timeout_ms",
            1,
            3600,
            None,
            "Seconds before an upstream call is aborted (1–3600).",
        ),
        (
            "request_total_timeout_ms",
            0,
            86400,
            None,
            "Whole-request deadline in seconds (0 = unlimited).",
        ),
        (
            "model_sync_interval_ms",
            30,
            86400,
            None,
            "Seconds between automatic catalog syncs (default 3 hours; 30–86400).",
        ),
        (
            "log_retention_days",
            1,
            3650,
            None,
            "Request logs are kept 3 days by default (1–3650).",
        ),
        (
            "log_max_rows",
            0,
            100_000_000,
            None,
            "Keep at most this many request logs (0 = no row cap).",
        ),
        (
            "rollup_retention_days",
            1,
            3650,
            None,
            "Days of archived log rollups kept for long-window stats.",
        ),
        (
            "audit_retention_days",
            1,
            3650,
            None,
            "Days of audit entries kept, independently of log retention (1–3650).",
        ),
        (
            "stream_idle_timeout_ms",
            1,
            3600,
            None,
            "Seconds of upstream silence before a streaming response is aborted (1–3600).",
        ),
        (
            "upstream_response_max_bytes",
            0,
            1_073_741_824,
            Some(1024),
            "Bytes buffered from one upstream response (0 = unlimited, otherwise 1 KiB–1 GiB).",
        ),
        (
            "alert_error_rate_threshold_percent",
            0,
            100,
            None,
            "Alert when the request error rate exceeds this percent (0 = disabled).",
        ),
        (
            "response_cache_ttl_ms",
            1,
            86_400,
            None,
            "Seconds a cached response stays fresh (default 60).",
        ),
        (
            "response_cache_max_entries",
            1,
            10_000,
            None,
            "Maximum number of cached responses (default 256).",
        ),
        (
            "backup_interval_ms",
            60,
            2_592_000,
            None,
            "Seconds between automatic backups (default 86400 = one day).",
        ),
        (
            "backup_keep",
            1,
            100,
            None,
            "Number of automatic backups kept (default 14).",
        ),
    ]
}
pub fn validate_settings(draft: &SettingsValues) -> HashMap<String, String> {
    let mut errors = HashMap::new();
    for (key, min, max, zero_or_min, _) in numeric_specs() {
        let raw = draft.get(key).map(|s| s.trim()).unwrap_or("");
        if raw.is_empty() {
            errors.insert(key.to_string(), "A value is required.".into());
            continue;
        }
        if !raw.bytes().all(|b| b.is_ascii_digit()) {
            errors.insert(key.to_string(), "Enter a whole number.".into());
            continue;
        }
        let Ok(numeric) = raw.parse::<i64>() else {
            errors.insert(key.to_string(), "Enter a whole number.".into());
            continue;
        };
        if let Some(z) = zero_or_min {
            if numeric != 0 && numeric < z {
                errors.insert(
                    key.to_string(),
                    format!("Enter 0 for unlimited, or a value between {z} and {max}."),
                );
                continue;
            }
        }
        if numeric < min || numeric > max {
            errors.insert(
                key.to_string(),
                format!("Enter a value between {min} and {max}."),
            );
        }
    }
    let user_agent = draft
        .get("upstream_user_agent")
        .map(|s| s.trim())
        .unwrap_or("");
    if user_agent.is_empty() {
        errors.insert("upstream_user_agent".into(), "A value is required.".into());
    } else if user_agent.chars().count() > 200 {
        errors.insert(
            "upstream_user_agent".into(),
            "At most 200 characters.".into(),
        );
    } else if user_agent.contains(['\r', '\n']) {
        errors.insert(
            "upstream_user_agent".into(),
            "Must not contain line breaks.".into(),
        );
    }
    errors
}

/* ------------------------------------------------------- settings transfer */

pub const SNAPSHOT_KIND: &str = "opencode-router.settings";
pub const ENCRYPTED_SNAPSHOT_KIND: &str = "opencode-router.settings.encrypted";
pub const MAX_SNAPSHOT_BYTES: f64 = 16.0 * 1024.0 * 1024.0;
pub enum BackupParse {
    Plain(Value),
    Encrypted(Value),
}
fn as_record(value: &Value) -> Option<&serde_json::Map<String, Value>> {
    value.as_object()
}
pub fn parse_snapshot(value: &Value) -> Result<Value, String> {
    let root = as_record(value).ok_or("The file does not contain a settings snapshot object.")?;
    if root.get("kind").and_then(|v| v.as_str()) != Some(SNAPSHOT_KIND)
        || root.get("version").and_then(|v| v.as_i64()) != Some(1)
    {
        return Err("The file is not an OpenCode Router settings snapshot (or a version this dashboard cannot read).".into());
    }
    if as_record(root.get("settings").unwrap_or(&Value::Null)).is_none() {
        return Err("The snapshot is malformed: “settings” must be an object.".into());
    }
    for field in ["providers", "models", "apiKeys"] {
        if !root.get(field).map(|v| v.is_array()).unwrap_or(false) {
            return Err(format!(
                "The snapshot is malformed: “{field}” must be an array."
            ));
        }
    }
    if !root
        .get("exportedAt")
        .map(|v| v.as_f64().map(|n| n.is_finite()).unwrap_or(false))
        .unwrap_or(false)
    {
        return Err("The snapshot is malformed: “exportedAt” must be a valid timestamp.".into());
    }
    Ok(value.clone())
}
pub fn parse_backup(value: &Value) -> Result<BackupParse, String> {
    if as_record(value)
        .and_then(|r| r.get("kind"))
        .and_then(|v| v.as_str())
        == Some(ENCRYPTED_SNAPSHOT_KIND)
    {
        return Ok(BackupParse::Encrypted(value.clone()));
    }
    parse_snapshot(value).map(BackupParse::Plain)
}
pub fn snapshot_filename(exported_at: f64) -> String {
    let ms = if exported_at.is_finite() {
        exported_at
    } else {
        0.0
    };
    let date = js_sys::Date::new(&wasm_bindgen::JsValue::from_f64(ms));
    format!(
        "opencode-router-settings-{:04}{:02}{:02}-{:02}{:02}{:02}.json",
        date.get_full_year(),
        date.get_month() + 1,
        date.get_date(),
        date.get_hours(),
        date.get_minutes(),
        date.get_seconds()
    )
}
pub fn snapshot_download_filename(header: Option<&str>, snapshot: &Value, now: f64) -> String {
    if let Some(h) = header.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        return h.to_string();
    }
    let exported = as_record(snapshot)
        .and_then(|r| r.get("exportedAt"))
        .and_then(|v| v.as_f64());
    snapshot_filename(exported.filter(|v| v.is_finite()).unwrap_or(now))
}

/* ------------------------------------------------------------ chart helpers */

pub fn summarize_bars(data: &[(String, f64)], format: fn(f64) -> String) -> String {
    if data.is_empty() {
        return "no data".into();
    }
    data.iter()
        .map(|(l, v)| format!("{l}: {}", format(*v)))
        .collect::<Vec<_>>()
        .join("; ")
}
pub fn describe_bar(label: &str, value: f64, format: fn(f64) -> String) -> String {
    format!("{label}: {}", format(value))
}
pub fn summarize_series(
    points: &[(f64, f64, Option<f64>)],
    primary: &str,
    secondary: &str,
) -> String {
    if points.is_empty() {
        return format!("{primary} over time: no data in this window.");
    }
    let total: f64 = points.iter().map(|p| p.1).sum();
    let peak = points.iter().map(|p| p.1).fold(0.0, f64::max);
    let mut secondary_total = 0.0;
    let mut has_secondary = false;
    for p in points {
        if let Some(s) = p.2 {
            has_secondary = true;
            secondary_total += s;
        }
    }
    let latest = points.last().unwrap();
    let mut text = format!(
        "{primary} over time: {} total, {} peak, latest {} at {}.",
        format_compact(Some(total)),
        format_compact(Some(peak)),
        format_compact(Some(latest.1)),
        crate::format::format_axis_time(latest.0, 0.0)
    );
    if has_secondary {
        text.push_str(&format!(
            " {secondary} total {}, latest {}.",
            format_compact(Some(secondary_total)),
            format_compact(Some(latest.2.unwrap_or(0.0)))
        ));
    }
    text
}

/* --------------------------------------------------------------- misc copy */

pub fn sync_summary(result: &SyncResult) -> (&'static str, String, String) {
    let counts = format!(
        "{} added · {} updated · {} removed",
        result.added, result.updated, result.removed
    );
    if let Some(outcomes) = &result.providers {
        if !outcomes.is_empty() {
            let failed: Vec<_> = outcomes.iter().filter(|o| !o.ok).collect();
            if !failed.is_empty() {
                let all = failed.len() == outcomes.len();
                return (
                    if all { "error" } else { "warning" },
                    if all {
                        "Model sync failed"
                    } else {
                        "Model sync partially failed"
                    }
                    .into(),
                    format!(
                        "{} of {} {} failed · {counts}",
                        failed.len(),
                        outcomes.len(),
                        if outcomes.len() == 1 {
                            "provider"
                        } else {
                            "providers"
                        }
                    ),
                );
            }
            let warned: Vec<_> = outcomes
                .iter()
                .filter(|o| o.ok && o.warning.as_deref().map(|w| !w.is_empty()).unwrap_or(false))
                .collect();
            if !warned.is_empty() {
                return (
                    "warning",
                    "Model sync completed with warnings".into(),
                    format!(
                        "{} {} returned no recognizable model list · {counts}",
                        warned.len(),
                        if warned.len() == 1 {
                            "provider"
                        } else {
                            "providers"
                        }
                    ),
                );
            }
            return ("success", "Model catalog synced".into(), counts);
        }
    }
    if let Some(warning) = result.warning.as_deref().filter(|w| !w.is_empty()) {
        return (
            "warning",
            "Model sync completed with warnings".into(),
            warning.into(),
        );
    }
    ("success", "Model catalog synced".into(), counts)
}

pub fn is_invalid_password(code: Option<&str>) -> bool {
    code == Some("invalid_password")
}
pub fn success_rate_value(totals: Option<&StatsTotals>, loading: bool) -> Option<f64> {
    if loading {
        return None;
    }
    let totals = totals?;
    if totals.requests == 0 || !totals.success_rate.is_finite() {
        return None;
    }
    Some(totals.success_rate.clamp(0.0, 1.0))
}
pub fn success_rate_of(success_count: u64, failure_count: u64) -> f64 {
    let total = success_count + failure_count;
    if total > 0 {
        success_count as f64 / total as f64
    } else {
        1.0
    }
}

pub fn is_live_at(at: Option<f64>, now: f64) -> bool {
    at.map(|v| v.is_finite() && (now - v).abs() < 20_000.0)
        .unwrap_or(false)
}
pub fn next_retry_delay(attempt: u32, random: f64) -> f64 {
    let base = (15_000.0 * 2f64.powi(attempt as i32)).min(60_000.0);
    let jitter = if random.is_finite() {
        random.clamp(0.0, 0.999_999)
    } else {
        0.0
    };
    (base * (1.0 + jitter * 0.25)).round()
}
pub fn format_bytes(bytes: Option<f64>) -> String {
    let Some(bytes) = bytes.filter(|v| v.is_finite()) else {
        return "—".into();
    };
    if bytes < 1024.0 {
        return format!("{} B", bytes.round() as i64);
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut value = bytes / 1024.0;
    let mut unit = 0;
    while value >= 1024.0 && unit < units.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    format!(
        "{:.*} {}",
        if value >= 100.0 { 0 } else { 1 },
        value,
        units[unit]
    )
}
pub fn field_hint(key: &str) -> &'static str {
    numeric_specs()
        .iter()
        .find(|(k, _, _, _, _)| *k == key)
        .map(|(_, _, _, _, h)| *h)
        .unwrap_or("")
}
pub fn plural_s(n: usize) -> &'static str {
    if n == 1 {
        ""
    } else {
        "s"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_filter_roundtrip_and_bounds() {
        let f = LogFilters::from_query_string("surface=chat&ok=error&range=custom&from=100&to=200&model=opencode%2Ffoo&provider=p1&key=k1&q=boom&page=3&size=1000&tail=1&time=absolute");
        assert_eq!(f.page_size, DEFAULT_LOG_PAGE_SIZE);
        assert_eq!(f.page, 3);
        assert_eq!(f.surface, "chat");
        assert_eq!(f.ok, "error");
        assert_eq!(f.range, "custom");
        assert_eq!(f.model, "opencode/foo");
        assert!(f.live_tail);
        let q = f.clone().normalized();
        let back = LogFilters::from_query_string(&q.to_query_string());
        assert_eq!(q, back);
        assert!(q.href().starts_with("/dashboard/logs?"));
    }

    #[test]
    fn absolute_range_validation_and_query() {
        let mut f = LogFilters {
            range: "custom".into(),
            from: "100".into(),
            to: "200".into(),
            ..Default::default()
        };
        let q = log_filters_to_query(&f, 1_000.0);
        assert!(q.contains(&("since".into(), "100".into())));
        assert!(q.contains(&("until".into(), "200".into())));
        f.to = "100".into();
        assert!(!log_filters_to_query(&f, 1_000.0)
            .iter()
            .any(|(k, _)| k == "since"));
        let rel = LogFilters {
            range: "1h".into(),
            ..Default::default()
        };
        let q = log_filters_to_query(&rel, 10_000_000.0);
        assert!(q.contains(&("since".into(), "6400000".into())));
    }

    #[test]
    fn sort_logs_nulls_last_and_stable() {
        let mk = |id: &str, latency: Option<f64>, tokens: u64| RequestLog {
            id: id.into(),
            latency_ms: latency,
            total_tokens: tokens,
            status: 200,
            ts: 1.0,
            ..Default::default()
        };
        let rows = vec![
            mk("a", Some(20.0), 1),
            mk("b", None, 2),
            mk("c", Some(10.0), 3),
        ];
        let asc = sort_logs(
            &rows,
            &LogSort {
                key: "latencyMs".into(),
                dir: "asc".into(),
            },
        );
        assert_eq!(
            asc.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["c", "a", "b"]
        );
        let desc = sort_logs(
            &rows,
            &LogSort {
                key: "latencyMs".into(),
                dir: "desc".into(),
            },
        );
        assert_eq!(
            desc.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(),
            vec!["a", "c", "b"]
        );
        assert_eq!(toggle_sort(&LogSort::default(), "status").dir, "desc");
    }

    #[test]
    fn pagination_and_settings_units() {
        assert_eq!(normalize_log_page_size(Some(1000)), DEFAULT_LOG_PAGE_SIZE);
        assert_eq!(normalize_log_page_size(Some(50)), 50);
        assert_eq!(page_size_options(&[10, 25, 50], 20), vec![10, 20, 25, 50]);
        assert_eq!(pagination_page_count(101, 25, None), 5);
        assert_eq!(pagination_page_count(101, 25, Some(2)), 2);
        let mut vals: SettingsValues = HashMap::new();
        vals.insert("request_timeout_ms".into(), "600000".into());
        let display = to_display_settings(&vals);
        assert_eq!(display.get("request_timeout_ms").unwrap(), "600");
        assert_eq!(
            to_server_settings(&display)
                .get("request_timeout_ms")
                .unwrap(),
            "600000"
        );
        assert_eq!(
            compute_dirty_keys(Some(&display), Some(&vals)),
            vec!["request_timeout_ms".to_string()]
        );
        let defaults = settings_defaults();
        for key in [
            "response_cache_enabled",
            "response_cache_ttl_ms",
            "response_cache_max_entries",
            "auto_backup_enabled",
            "backup_interval_ms",
            "backup_keep",
            "alert_event_quota",
            "alert_event_rate_limit",
            "alert_error_rate_threshold_percent",
        ] {
            assert!(defaults.contains_key(key), "missing default for {key}");
        }
        let mut new_vals: SettingsValues = HashMap::new();
        new_vals.insert("response_cache_ttl_ms".into(), "60".into());
        new_vals.insert("backup_interval_ms".into(), "86400".into());
        let server = to_server_settings(&new_vals);
        assert_eq!(server.get("response_cache_ttl_ms").unwrap(), "60000");
        assert_eq!(server.get("backup_interval_ms").unwrap(), "86400000");
    }

    #[test]
    fn form_validation_matches_server_copy() {
        assert_eq!(
            key_status(
                &ApiKey {
                    enabled: true,
                    revoked_at: Some(1.0),
                    ..Default::default()
                },
                10.0
            ),
            "revoked"
        );
        assert_eq!(
            key_status(
                &ApiKey {
                    enabled: true,
                    expires_at: Some(5.0),
                    ..Default::default()
                },
                10.0
            ),
            "expired"
        );
        let (rate_error, _) = limits_from_fields("abc", "").unwrap_err();
        assert!(rate_error.unwrap().contains("whole number"));
        let (cidrs, surfaces) = key_access_from_fields(
            "203.0.113.0/24, 2001:db8::/32\n198.51.100.7",
            "chat, embeddings",
        )
        .unwrap();
        assert_eq!(cidrs.len(), 3);
        assert_eq!(surfaces, vec!["chat", "embeddings"]);
        assert!(key_access_from_fields("", "models").is_ok());
        let (cidr_error, _) = key_access_from_fields("not-a-cidr", "").unwrap_err();
        assert!(cidr_error.unwrap().contains("CIDR"));
        let (_, surface_error) = key_access_from_fields("", "chat, admin").unwrap_err();
        assert!(surface_error.unwrap().contains("Allowed surfaces"));
        assert_eq!(
            restrictions_to_text(&["chat".into(), "responses".into()]),
            "chat\nresponses"
        );
        let draft = ProviderForm {
            name: "P".into(),
            base_url: "ftp://x".into(),
            api_key: "k".into(),
            ..Default::default()
        };
        let errs = validate_provider(&draft, false);
        assert_eq!(
            errs.get("baseUrl").unwrap(),
            "Base URL must start with http:// or https://"
        );
        let mut model = ModelForm {
            id: "m".into(),
            context_length: "-1".into(),
            reasoning_supported: true,
            ..Default::default()
        };
        model.efforts.clear();
        let errors = validate_model_draft(&model, false);
        assert!(errors.contains_key("contextLength"));
        assert!(errors.contains_key("efforts"));
    }

    #[test]
    fn settings_validation_and_retry_policy() {
        let mut draft = settings_defaults();
        assert!(validate_settings(&draft).is_empty());
        draft.insert("max_retries".into(), "99".into());
        draft.insert("upstream_user_agent".into(), "bad\nvalue".into());
        let errors = validate_settings(&draft);
        assert!(errors.contains_key("max_retries"));
        assert_eq!(
            errors.get("upstream_user_agent").unwrap(),
            "Must not contain line breaks."
        );
        assert_eq!(next_retry_delay(0, 0.0), 15_000.0);
        assert_eq!(next_retry_delay(10, 0.999_999), 75_000.0);
    }
}
