//! Upstream HTTP client: pass-through requests, raw streaming bodies, byte caps,
//! timeout/abort wiring and credential redaction.

use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue};
use okr_core::errors::{sanitize_error_message, scrub_secrets, ApiError, ErrorType};
use regex::Regex;
use serde_json::Value;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::Instant;

pub const ERROR_BODY_MAX_BYTES: usize = 256 * 1024;
pub const MAX_RETRY_AFTER_MS: i64 = 3_600_000;
pub const MAX_UPSTREAM_RESPONSE_BYTES: i64 = 1_073_741_824;
const MIN_UPSTREAM_RESPONSE_BYTES: i64 = 1_024;

/// Joins a provider base URL with an upstream path, keeping a base query string (A-08).
pub fn join_url(base_url: &str, path: &str) -> String {
    let suffix = if path.starts_with('/') {
        path.to_string()
    } else {
        format!("/{path}")
    };
    let without_hash = match base_url.find('#') {
        Some(i) => &base_url[..i],
        None => base_url,
    };
    let (base_path, base_query) = match without_hash.find('?') {
        Some(i) => (&without_hash[..i], &without_hash[i + 1..]),
        None => (without_hash, ""),
    };
    let base = base_path.trim_end_matches('/');
    let joined = format!("{base}{suffix}");
    if base_query.is_empty() {
        joined
    } else if joined.contains('?') {
        format!("{joined}&{base_query}")
    } else {
        format!("{joined}?{base_query}")
    }
}

/// A-10: strips CR/LF/NUL before the key is used as a header value.
pub fn sanitize_credential(value: &str) -> String {
    value
        .chars()
        .filter(|c| !matches!(c, '\r' | '\n' | '\0'))
        .collect()
}

/// Header values Node accepts: tab plus 0x20-0x7E and Latin-1 0x80-0xFF.
pub fn is_valid_header_value(value: &str) -> bool {
    value
        .chars()
        .all(|c| c == '\t' || ((' '..='~').contains(&c)) || (('\u{80}'..='\u{ff}').contains(&c)))
}

fn header_value_ok(value: &str) -> bool {
    is_valid_header_value(value) && HeaderValue::from_bytes(value.as_bytes()).is_ok()
}

/// Removes provider-id/name disallowed header characters (GW-10).
pub fn sanitize_header_value(value: &str) -> String {
    value
        .chars()
        .filter(|c| *c == '\t' || ((' '..='~').contains(c)) || (('\u{80}'..='\u{ff}').contains(c)))
        .collect()
}

/// Removes userinfo and query from a URL before it reaches error messages.
pub fn redact_url(raw: &str) -> String {
    match url::Url::parse(raw) {
        Ok(mut url) => {
            let _ = url.set_username("");
            let _ = url.set_password(None);
            url.set_query(None);
            url.set_fragment(None);
            url.to_string()
        }
        Err(_) => raw.to_string(),
    }
}

fn redact_message(message: &str, url: &str) -> String {
    let mut out = message.replace(url, &redact_url(url));
    let userinfo = Regex::new(r"(//)[^/@\s]+@").unwrap();
    out = userinfo.replace_all(&out, "${1}").into_owned();
    let query_secret =
        Regex::new(r"(?i)([?&](?:api[_-]?key|key|token|access[_-]?token|password)=)[^&\s]*")
            .unwrap();
    out = query_secret.replace_all(&out, "${1}REDACTED").into_owned();
    out
}

#[derive(Clone)]
pub struct AbortHandle {
    tx: watch::Sender<bool>,
    reason: Arc<Mutex<Option<String>>>,
}

impl AbortHandle {
    pub fn new() -> (Self, watch::Receiver<bool>) {
        let (tx, rx) = watch::channel(false);
        (
            Self {
                tx,
                reason: Arc::new(Mutex::new(None)),
            },
            rx,
        )
    }

    pub fn abort(&self, reason: &str) {
        {
            let mut guard = self.reason.lock().unwrap_or_else(|e| e.into_inner());
            if guard.is_none() {
                *guard = Some(reason.to_string());
            }
        }
        let _ = self.tx.send(true);
    }

    pub fn reason(&self) -> Option<String> {
        self.reason
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    pub fn aborted(&self) -> bool {
        *self.tx.borrow()
    }

    pub fn subscribe(&self) -> watch::Receiver<bool> {
        self.tx.subscribe()
    }
}

fn is_timeout_reason(reason: Option<&str>) -> bool {
    match reason {
        Some(r) => {
            r == "upstream timeout" || r.contains("idle timeout") || r == "error_body_timeout"
        }
        None => false,
    }
}

pub fn timeout_reason(reason: Option<&str>) -> bool {
    is_timeout_reason(reason)
}

async fn wait_aborted(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    loop {
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
        if *rx.borrow() {
            return;
        }
    }
}

pub enum UpstreamBody {
    Empty,
    Raw(Vec<u8>),
    Json(Value),
}

pub struct UpstreamRequest {
    pub base_url: String,
    pub api_key: String,
    pub path: String,
    pub method: String,
    pub body: UpstreamBody,
    pub headers: Vec<(String, String)>,
    pub timeout_ms: Option<i64>,
    pub abort: AbortHandle,
    pub user_agent: Option<String>,
    pub stream: bool,
    pub anthropic: bool,
}

pub struct UpstreamResponse {
    pub status: u16,
    pub headers: HeaderMap,
    pub response: reqwest::Response,
    pub abort: AbortHandle,
    pub deadline: Option<Instant>,
    pub safe_url: String,
}

#[derive(Debug)]
pub enum BodyReadError {
    TooLarge(usize),
    Aborted(String),
    Read(String),
}

impl UpstreamResponse {
    pub fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub fn header_str(&self, name: &str) -> Option<String> {
        self.headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string())
    }

    pub fn upstream_request_id(&self) -> Option<String> {
        self.header_str("x-request-id")
            .or_else(|| self.header_str("request-id"))
    }

    async fn next_chunk(
        &mut self,
        abort_rx: &mut watch::Receiver<bool>,
    ) -> Result<Option<Bytes>, BodyReadError> {
        let deadline = self.deadline;
        let abort = self.abort.clone();
        if abort.aborted() {
            return Err(BodyReadError::Aborted(
                abort.reason().unwrap_or_else(|| "aborted".to_string()),
            ));
        }
        let fut = self.response.chunk();
        tokio::pin!(fut);
        let result = match deadline {
            Some(deadline) => {
                tokio::select! {
                    biased;
                    _ = wait_aborted(abort_rx) => {
                        return Err(BodyReadError::Aborted(abort.reason().unwrap_or_else(|| "aborted".to_string())));
                    }
                    _ = tokio::time::sleep_until(deadline) => {
                        abort.abort("upstream timeout");
                        return Err(BodyReadError::Aborted("upstream timeout".to_string()));
                    }
                    res = &mut fut => res,
                }
            }
            None => {
                tokio::select! {
                    biased;
                    _ = wait_aborted(abort_rx) => {
                        return Err(BodyReadError::Aborted(abort.reason().unwrap_or_else(|| "aborted".to_string())));
                    }
                    res = &mut fut => res,
                }
            }
        };
        match result {
            Ok(chunk) => Ok(chunk),
            Err(error) => {
                if abort.aborted() {
                    return Err(BodyReadError::Aborted(
                        abort.reason().unwrap_or_else(|| "aborted".to_string()),
                    ));
                }
                if let Some(deadline) = deadline {
                    if Instant::now() >= deadline {
                        abort.abort("upstream timeout");
                        return Err(BodyReadError::Aborted("upstream timeout".to_string()));
                    }
                }
                Err(BodyReadError::Read(error.to_string()))
            }
        }
    }

    async fn read_body_bytes(
        &mut self,
        max_bytes: i64,
        prefix_mode: bool,
        on_first_byte: Option<&mut (dyn FnMut() + Send)>,
    ) -> Result<(Vec<u8>, bool), BodyReadError> {
        let cap = if max_bytes > 0 { max_bytes as usize } else { 0 };
        let declared = self.header_str("content-length").and_then(|raw| {
            let trimmed = raw.trim();
            if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
                trimmed.parse::<usize>().ok()
            } else {
                None
            }
        });
        if cap > 0 && !prefix_mode {
            if let Some(declared) = declared {
                if declared > cap {
                    return Err(BodyReadError::TooLarge(cap));
                }
            }
        }
        let mut abort_rx = self.abort.subscribe();
        let mut chunks: Vec<u8> = Vec::new();
        let mut total: usize = 0;
        let mut exceeded = false;
        let mut saw_first_byte = false;
        let mut on_first = on_first_byte;
        loop {
            let chunk = self.next_chunk(&mut abort_rx).await?;
            let Some(value) = chunk else { break };
            if value.is_empty() {
                continue;
            }
            if !saw_first_byte {
                saw_first_byte = true;
                if let Some(cb) = on_first.as_mut() {
                    cb();
                }
            }
            if cap == 0 {
                total += value.len();
                chunks.extend_from_slice(&value);
                continue;
            }
            let remaining = cap.saturating_sub(total);
            if value.len() > remaining {
                if remaining > 0 {
                    chunks.extend_from_slice(&value[..remaining]);
                }
                exceeded = true;
                break;
            }
            chunks.extend_from_slice(&value);
            total += value.len();
        }
        Ok((chunks, exceeded))
    }

    pub async fn read_capped_body(
        &mut self,
        max_bytes: i64,
        on_first_byte: Option<&mut (dyn FnMut() + Send)>,
    ) -> Result<Vec<u8>, BodyReadError> {
        let cap = if max_bytes > 0 { max_bytes } else { 0 };
        let (body, exceeded) = self.read_body_bytes(cap, false, on_first_byte).await?;
        if exceeded {
            return Err(BodyReadError::TooLarge(cap as usize));
        }
        Ok(body)
    }

    /// Prefix-mode read for upstream error bodies: ignores a lying content-length and
    /// stops at the cap, cancelling the upstream as soon as the prefix is collected.
    pub async fn read_truncated_text(&mut self, max_bytes: i64) -> Result<String, BodyReadError> {
        let (body, _) = self.read_body_bytes(max_bytes.max(1), true, None).await?;
        Ok(String::from_utf8_lossy(&body).into_owned())
    }

    /// Streaming read with an idle gap timer: a silent upstream is aborted with
    /// `idle timeout` while the total deadline still aborts with `upstream timeout`.
    pub async fn next_chunk_with_idle(
        &mut self,
        abort_rx: &mut watch::Receiver<bool>,
        idle_ms: Option<i64>,
    ) -> Result<Option<Bytes>, BodyReadError> {
        let deadline = self.deadline;
        let abort = self.abort.clone();
        if abort.aborted() {
            return Err(BodyReadError::Aborted(
                abort.reason().unwrap_or_else(|| "aborted".to_string()),
            ));
        }
        let fut = self.response.chunk();
        tokio::pin!(fut);
        let idle = idle_ms.map(|ms| Duration::from_millis(ms.max(1) as u64));
        let result = tokio::select! {
            biased;
            _ = wait_aborted(abort_rx) => {
                return Err(BodyReadError::Aborted(abort.reason().unwrap_or_else(|| "aborted".to_string())));
            }
            _ = async {
                match deadline {
                    Some(deadline) => tokio::time::sleep_until(deadline).await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                abort.abort("upstream timeout");
                return Err(BodyReadError::Aborted("upstream timeout".to_string()));
            }
            _ = async {
                match idle {
                    Some(idle) => tokio::time::sleep(idle).await,
                    None => std::future::pending::<()>().await,
                }
            } => {
                abort.abort("idle timeout");
                return Err(BodyReadError::Aborted("idle timeout".to_string()));
            }
            res = &mut fut => res,
        };
        match result {
            Ok(chunk) => Ok(chunk),
            Err(error) => {
                if abort.aborted() {
                    return Err(BodyReadError::Aborted(
                        abort.reason().unwrap_or_else(|| "aborted".to_string()),
                    ));
                }
                if let Some(deadline) = deadline {
                    if Instant::now() >= deadline {
                        abort.abort("upstream timeout");
                        return Err(BodyReadError::Aborted("upstream timeout".to_string()));
                    }
                }
                Err(BodyReadError::Read(error.to_string()))
            }
        }
    }
}

/// Performs a request against a provider endpoint. Redirects are never followed.
pub async fn upstream_fetch(
    client: &reqwest::Client,
    req: UpstreamRequest,
) -> Result<UpstreamResponse, ApiError> {
    let url = join_url(&req.base_url, &req.path);
    let api_key = sanitize_credential(&req.api_key);
    let authorization = format!("Bearer {api_key}");
    if !header_value_ok(&authorization) || !header_value_ok(&api_key) {
        return Err(ApiError::new(
            ErrorType::ApiError,
            "Provider credentials are invalid",
            Some("invalid_provider_credentials".to_string()),
            None,
            Some(502),
        ));
    }
    let user_agent = match req.user_agent.as_deref() {
        Some(ua) if header_value_ok(ua) => ua.to_string(),
        _ => "opencode-router/1.0".to_string(),
    };
    let deadline = req
        .timeout_ms
        .map(|ms| Instant::now() + Duration::from_millis(ms.max(1) as u64));

    let mut headers: Vec<(String, String)> = vec![
        ("content-type".into(), "application/json".into()),
        (
            "accept".into(),
            if req.stream {
                "text/event-stream"
            } else {
                "application/json"
            }
            .into(),
        ),
        ("authorization".into(), authorization.clone()),
        ("x-api-key".into(), api_key.clone()),
        ("user-agent".into(), user_agent),
    ];
    if req.anthropic {
        headers.push(("anthropic-version".into(), "2023-06-01".into()));
    }
    const RESERVED: &[&str] = &[
        "authorization",
        "x-api-key",
        "host",
        "content-length",
        "connection",
        "transfer-encoding",
        "proxy-authorization",
        "proxy-connection",
        "te",
        "trailer",
        "upgrade",
        "keep-alive",
    ];
    let mut merged: Vec<(String, String)> = Vec::new();
    let mut put = |name: String, value: String| {
        if let Some(existing) = merged.iter_mut().find(|(n, _)| n == &name) {
            existing.1 = value;
        } else {
            merged.push((name, value));
        }
    };
    // Defaults first; caller/provider headers win over them (TS folds req.headers over
    // the defaults), then router credentials are forced last.
    for (name, value) in headers {
        put(name, value);
    }
    for (name, value) in req.headers {
        let lower = name.to_ascii_lowercase();
        if RESERVED.contains(&lower.as_str()) {
            continue;
        }
        put(lower, value);
    }
    put("authorization".into(), authorization);
    put("x-api-key".into(), api_key.clone());

    let mut header_map = HeaderMap::new();
    for (name, value) in merged {
        let Ok(name) = HeaderName::from_bytes(name.as_bytes()) else {
            continue;
        };
        let Ok(value) = HeaderValue::from_bytes(value.as_bytes()) else {
            continue;
        };
        header_map.insert(name, value);
    }

    let method = req
        .method
        .parse::<http::Method>()
        .unwrap_or(http::Method::POST);
    let body: Option<Vec<u8>> = match req.body {
        UpstreamBody::Empty => None,
        UpstreamBody::Raw(bytes) => Some(bytes),
        UpstreamBody::Json(value) => {
            Some(serde_json::to_vec(&value).unwrap_or_else(|_| b"{}".to_vec()))
        }
    };
    let mut abort_rx = req.abort.subscribe();
    if req.abort.aborted() {
        let reason = req.abort.reason().unwrap_or_else(|| "aborted".to_string());
        return Err(map_fetch_error(&reason, "", &url, &req.api_key));
    }
    let mut builder = client.request(method, &url).headers(header_map);
    if let Some(body) = body {
        builder = builder.body(body);
    }
    let send = builder.send();
    tokio::pin!(send);
    let result = match deadline {
        Some(deadline) => {
            tokio::select! {
                biased;
                _ = wait_aborted(&mut abort_rx) => {
                    let reason = req.abort.reason().unwrap_or_else(|| "aborted".to_string());
                    Err(FetchFailure::Aborted(reason))
                }
                _ = tokio::time::sleep_until(deadline) => {
                    req.abort.abort("upstream timeout");
                    Err(FetchFailure::Aborted("upstream timeout".to_string()))
                }
                res = &mut send => match res {
                    Ok(response) => Ok(response),
                    Err(error) => Err(FetchFailure::Error(error.to_string())),
                },
            }
        }
        None => {
            tokio::select! {
                biased;
                _ = wait_aborted(&mut abort_rx) => {
                    let reason = req.abort.reason().unwrap_or_else(|| "aborted".to_string());
                    Err(FetchFailure::Aborted(reason))
                }
                res = &mut send => match res {
                    Ok(response) => Ok(response),
                    Err(error) => Err(FetchFailure::Error(error.to_string())),
                },
            }
        }
    };
    match result {
        Ok(response) => {
            let status = response.status().as_u16();
            let headers = response.headers().clone();
            Ok(UpstreamResponse {
                status,
                headers,
                response,
                abort: req.abort,
                deadline,
                safe_url: redact_url(&url),
            })
        }
        Err(FetchFailure::Aborted(reason)) => Err(map_fetch_error(&reason, "", &url, &req.api_key)),
        Err(FetchFailure::Error(message)) => Err(map_fetch_error("", &message, &url, &req.api_key)),
    }
}

enum FetchFailure {
    Aborted(String),
    Error(String),
}

fn map_fetch_error(reason: &str, raw_message: &str, url: &str, api_key: &str) -> ApiError {
    let message_source = if raw_message.is_empty() {
        "request failed"
    } else {
        raw_message
    };
    let redacted = redact_message(message_source, url);
    let secrets = [api_key.to_string()];
    let message = sanitize_error_message(&scrub_secrets(&redacted, &secrets), &[]);
    let safe_url = redact_url(url);
    if reason == "client aborted" {
        return ApiError::new(
            ErrorType::ConnectionError,
            "Client aborted the request.",
            Some("client_aborted".to_string()),
            None,
            None,
        );
    }
    if !reason.is_empty() {
        return ApiError::new(
            ErrorType::TimeoutError,
            sanitize_error_message(
                &format!("Upstream request to {safe_url} timed out: {message}"),
                &[],
            ),
            Some("upstream_timeout".to_string()),
            None,
            None,
        );
    }
    ApiError::new(
        ErrorType::ConnectionError,
        sanitize_error_message(
            &format!("Cannot reach upstream provider at {safe_url}: {message}"),
            &[],
        ),
        Some("upstream_unreachable".to_string()),
        None,
        None,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRetryAfter {
    pub ms: i64,
    pub capped: bool,
    pub raw: String,
}

/// Decodes `retry-after` (delta seconds or HTTP-date) and clamps to one hour.
pub fn parse_retry_after(value: Option<&str>, now: i64) -> Option<ParsedRetryAfter> {
    let raw = value?.trim();
    if raw.is_empty() {
        return None;
    }
    let mut ms: Option<i64> = None;
    if raw.bytes().all(|b| b.is_ascii_digit()) {
        ms = raw
            .parse::<i64>()
            .ok()
            .map(|seconds| seconds.saturating_mul(1000));
    } else if let Some(date) = parse_http_date(raw) {
        ms = Some((date - now).max(0));
    }
    let ms = ms?;
    if ms > MAX_RETRY_AFTER_MS {
        Some(ParsedRetryAfter {
            ms: MAX_RETRY_AFTER_MS,
            capped: true,
            raw: raw.to_string(),
        })
    } else {
        Some(ParsedRetryAfter {
            ms,
            capped: false,
            raw: raw.to_string(),
        })
    }
}

fn parse_http_date(raw: &str) -> Option<i64> {
    use chrono::{DateTime, Utc};
    if let Ok(dt) = DateTime::parse_from_rfc2822(raw) {
        return Some(dt.timestamp_millis());
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(raw) {
        return Some(dt.timestamp_millis());
    }
    let formats = [
        "%a, %d %b %Y %H:%M:%S GMT",
        "%A, %d-%b-%y %H:%M:%S GMT",
        "%a %b %e %H:%M:%S %Y",
    ];
    for format in formats {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(raw, format) {
            return Some(DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc).timestamp_millis());
        }
    }
    None
}

pub fn parse_upstream_response_max_bytes(value: Option<&str>) -> i64 {
    let Some(value) = value else { return 0 };
    let trimmed = value.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return 0;
    }
    let Ok(parsed) = trimmed.parse::<i64>() else {
        return 0;
    };
    if parsed == 0 {
        return 0;
    }
    if !(MIN_UPSTREAM_RESPONSE_BYTES..=MAX_UPSTREAM_RESPONSE_BYTES).contains(&parsed) {
        return 0;
    }
    parsed
}

const RESPONSE_HEADER_ALLOWLIST: &[&str] = &[
    "retry-after",
    "request-id",
    "x-request-id",
    "openai-processing-ms",
    "openai-version",
    "anthropic-version",
];
const RESPONSE_HEADER_PREFIXES: &[&str] = &["x-ratelimit-", "anthropic-ratelimit-", "x-stainless-"];

/// Picks upstream response headers worth forwarding; `overrides` always win.
pub fn forwarded_response_headers(
    upstream: &HeaderMap,
    overrides: Vec<(String, String)>,
) -> HeaderMap {
    let mut out = HeaderMap::new();
    let mut allowed_entries: Vec<(String, HeaderValue)> = Vec::new();
    for (name, value) in upstream.iter() {
        let lower = name.as_str().to_ascii_lowercase();
        let allowed = RESPONSE_HEADER_ALLOWLIST.contains(&lower.as_str())
            || RESPONSE_HEADER_PREFIXES
                .iter()
                .any(|prefix| lower.starts_with(prefix));
        if allowed && !value.is_empty() {
            allowed_entries.push((lower, value.clone()));
        }
    }
    for (name, value) in allowed_entries {
        if let Ok(header_name) = HeaderName::from_bytes(name.as_bytes()) {
            out.insert(header_name, value);
        }
    }
    for (name, value) in overrides {
        if let (Ok(header_name), Ok(header_value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            out.insert(header_name, header_value);
        }
    }
    out
}
