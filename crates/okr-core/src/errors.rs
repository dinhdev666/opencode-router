use crate::types::Surface;
use crate::validation::{MAX_ERROR_CODE_LENGTH, MAX_ERROR_MESSAGE_LENGTH};
use regex::Regex;
use serde_json::{json, Value};
use std::fmt;
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorType {
    InvalidRequestError,
    AuthenticationError,
    PermissionError,
    NotFoundError,
    RateLimitError,
    OverloadedError,
    ApiError,
    TimeoutError,
    ConnectionError,
    UpstreamError,
}

impl ErrorType {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorType::InvalidRequestError => "invalid_request_error",
            ErrorType::AuthenticationError => "authentication_error",
            ErrorType::PermissionError => "permission_error",
            ErrorType::NotFoundError => "not_found_error",
            ErrorType::RateLimitError => "rate_limit_error",
            ErrorType::OverloadedError => "overloaded_error",
            ErrorType::ApiError => "api_error",
            ErrorType::TimeoutError => "timeout_error",
            ErrorType::ConnectionError => "connection_error",
            ErrorType::UpstreamError => "upstream_error",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "invalid_request_error" => Some(ErrorType::InvalidRequestError),
            "authentication_error" => Some(ErrorType::AuthenticationError),
            "permission_error" => Some(ErrorType::PermissionError),
            "not_found_error" => Some(ErrorType::NotFoundError),
            "rate_limit_error" => Some(ErrorType::RateLimitError),
            "overloaded_error" => Some(ErrorType::OverloadedError),
            "api_error" => Some(ErrorType::ApiError),
            "timeout_error" => Some(ErrorType::TimeoutError),
            "connection_error" => Some(ErrorType::ConnectionError),
            "upstream_error" => Some(ErrorType::UpstreamError),
            _ => None,
        }
    }

    pub fn status(self) -> u16 {
        match self {
            ErrorType::InvalidRequestError => 400,
            ErrorType::AuthenticationError => 401,
            ErrorType::PermissionError => 403,
            ErrorType::NotFoundError => 404,
            ErrorType::RateLimitError => 429,
            ErrorType::OverloadedError => 529,
            ErrorType::ApiError => 500,
            ErrorType::TimeoutError => 504,
            ErrorType::ConnectionError => 502,
            ErrorType::UpstreamError => 502,
        }
    }
}

impl fmt::Display for ErrorType {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: u16,
    pub error_type: ErrorType,
    pub message: String,
    pub code: Option<String>,
    pub param: Option<String>,
}

impl ApiError {
    pub fn new(
        error_type: ErrorType,
        message: impl Into<String>,
        code: Option<String>,
        param: Option<String>,
        status: Option<u16>,
    ) -> Self {
        Self {
            status: status.unwrap_or_else(|| error_type.status()),
            error_type,
            message: message.into(),
            code,
            param,
        }
    }

    pub fn invalid_request(message: impl Into<String>, code: Option<String>) -> Self {
        Self::new(ErrorType::InvalidRequestError, message, code, None, None)
    }

    pub fn authentication(message: impl Into<String>, code: Option<String>) -> Self {
        Self::new(ErrorType::AuthenticationError, message, code, None, None)
    }

    pub fn permission(message: impl Into<String>, code: Option<String>) -> Self {
        Self::new(ErrorType::PermissionError, message, code, None, None)
    }

    pub fn not_found(message: impl Into<String>, code: Option<String>) -> Self {
        Self::new(ErrorType::NotFoundError, message, code, None, None)
    }

    pub fn rate_limit(message: impl Into<String>, code: Option<String>) -> Self {
        Self::new(ErrorType::RateLimitError, message, code, None, None)
    }

    pub fn internal(message: impl Into<String>, code: Option<String>) -> Self {
        Self::new(ErrorType::ApiError, message, code, None, Some(500))
    }

    pub fn with_status(mut self, status: u16) -> Self {
        self.status = status;
        self
    }

    pub fn to_json(&self, surface: Surface) -> Value {
        if surface == Surface::Messages {
            let mut obj = serde_json::Map::new();
            obj.insert("type".into(), json!("error"));
            obj.insert(
                "error".into(),
                json!({ "type": self.error_type.as_str(), "message": self.message }),
            );
            if let Some(code) = &self.code {
                obj.insert("code".into(), json!(code));
            }
            if let Some(param) = &self.param {
                obj.insert("param".into(), json!(param));
            }
            return Value::Object(obj);
        }
        let wire_type = if self.error_type == ErrorType::NotFoundError {
            ErrorType::InvalidRequestError.as_str()
        } else {
            self.error_type.as_str()
        };
        json!({
            "error": {
                "message": self.message,
                "type": wire_type,
                "param": self.param,
                "code": self.code
            }
        })
    }

    pub fn admin_json(&self) -> Value {
        json!({ "error": { "message": self.message, "code": self.code } })
    }
}

impl fmt::Display for ApiError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for ApiError {}

pub fn error_type_for_status(status: u16) -> ErrorType {
    match status {
        400 | 422 => ErrorType::InvalidRequestError,
        401 => ErrorType::AuthenticationError,
        403 => ErrorType::PermissionError,
        404 => ErrorType::NotFoundError,
        408 => ErrorType::TimeoutError,
        429 => ErrorType::RateLimitError,
        529 => ErrorType::OverloadedError,
        s if s >= 500 => ErrorType::UpstreamError,
        _ => ErrorType::ApiError,
    }
}

pub fn is_error_type(value: &str) -> bool {
    ErrorType::parse(value).is_some()
}

pub fn is_retryable_status(status: u16) -> bool {
    matches!(status, 408 | 409 | 425 | 429) || (500..=599).contains(&status)
}

fn bearer_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{4,}").unwrap())
}

fn sk_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\bsk-[A-Za-z0-9._-]{4,}").unwrap())
}

fn named_secret_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)\b(authorization|x-api-key|api[_-]?key)("?\s*[:=]\s*"?)[^"'\s,;}]+"#)
            .unwrap()
    })
}

pub fn scrub_secrets(text: &str, secrets: &[String]) -> String {
    let mut out = text.to_string();
    for secret in secrets {
        if !secret.is_empty() {
            out = out.replace(secret, "[redacted]");
        }
    }
    out = bearer_re()
        .replace_all(&out, "Bearer [redacted]")
        .into_owned();
    out = sk_re().replace_all(&out, "[redacted]").into_owned();
    let named = named_secret_re();
    out = named
        .replace_all(&out, |caps: &regex::Captures| {
            format!("{}{}[redacted]", &caps[1], &caps[2])
        })
        .into_owned();
    out
}

pub fn sanitize_error_message(text: &str, secrets: &[String]) -> String {
    let printable: String = text
        .chars()
        .filter(|c| !((*c as u32) <= 0x1f || (*c as u32) == 0x7f))
        .collect();
    let scrubbed = scrub_secrets(&printable, secrets);
    scrubbed.chars().take(MAX_ERROR_MESSAGE_LENGTH).collect()
}

pub fn sanitize_error_code(code: Option<&str>, secrets: &[String]) -> Option<String> {
    let code = code?;
    let printable: String = code
        .chars()
        .filter(|c| !((*c as u32) <= 0x1f || (*c as u32) == 0x7f))
        .collect::<String>()
        .trim()
        .to_string();
    if printable.is_empty() {
        return None;
    }
    let scrubbed = scrub_secrets(&printable, secrets);
    Some(scrubbed.chars().take(MAX_ERROR_CODE_LENGTH).collect())
}

pub fn unknown_endpoint_message(method: &str, url: &str) -> String {
    let path = match url.find('?') {
        Some(i) => &url[..i],
        None => url,
    };
    sanitize_error_message(&format!("Unknown endpoint: {method} {path}"), &[])
}

pub fn upstream_error_from(
    status: u16,
    body: &str,
    provider: &str,
    secrets: &[String],
) -> ApiError {
    let mut message = format!("Upstream provider \"{provider}\" returned HTTP {status}");
    let mut error_type = error_type_for_status(status);
    let mut code: Option<String> = None;
    if let Ok(parsed) = serde_json::from_str::<Value>(body) {
        if let Some(obj) = parsed.as_object() {
            let nested = obj.get("error").and_then(|v| v.as_object()).unwrap_or(obj);
            if let Some(m) = nested.get("message").and_then(|v| v.as_str()) {
                message = m.to_string();
            }
            if obj.get("type").and_then(|v| v.as_str()) == Some("error") {
                if let Some(inner) = obj.get("error").and_then(|v| v.as_object()) {
                    if let Some(t) = inner.get("type").and_then(|v| v.as_str()) {
                        error_type = ErrorType::parse(t).unwrap_or(ErrorType::ApiError);
                    }
                    if let Some(m) = inner.get("message").and_then(|v| v.as_str()) {
                        message = m.to_string();
                    }
                }
            }
            if let Some(c) = nested.get("code") {
                let raw = match c {
                    Value::String(s) => Some(s.clone()),
                    Value::Number(n) => Some(n.to_string()),
                    _ => None,
                };
                if let Some(raw) = raw {
                    code = sanitize_error_code(Some(&raw), secrets);
                }
            }
        }
    } else if !body.trim().is_empty() {
        message = body.trim().to_string();
    }
    ApiError::new(
        error_type,
        sanitize_error_message(&message, secrets),
        code,
        None,
        Some(status),
    )
}
