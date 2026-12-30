use crate::settings::{GATEWAY_CORS_MAX_ORIGINS, SHIPPED_DEFAULT_DASHBOARD_PASSWORD};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use url::Url;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum TrustProxySetting {
    Bool(bool),
    List(Vec<String>),
}

impl Default for TrustProxySetting {
    fn default() -> Self {
        TrustProxySetting::Bool(false)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    pub host: String,
    pub port: u16,
    pub data_dir: String,
    pub db_path: String,
    pub log_level: String,
    pub body_limit: u64,
    pub default_dashboard_password: String,
    pub secret: String,
    pub session_ttl_ms: i64,
    pub web_dist_dir: String,
    pub public_url: Option<String>,
    pub trust_proxy: TrustProxySetting,
    pub provider_allow_private_hosts: bool,
    pub gateway_cors_origins: Vec<String>,
    pub metrics_token: Option<String>,
}

#[derive(Debug, Clone)]
pub struct DotEnvResult {
    pub loaded: bool,
    pub path: PathBuf,
    pub error: Option<String>,
}

fn parse_dotenv_line(line: &str) -> Option<(String, String)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let body = trimmed
        .strip_prefix("export ")
        .unwrap_or(trimmed)
        .trim_start();
    let (key, value) = body.split_once('=')?;
    let key = key.trim();
    if key.is_empty() {
        return None;
    }
    let raw = value.trim();
    let value = if let Some(rest) = raw.strip_prefix('"') {
        parse_quoted_dotenv(rest, '"').unwrap_or_else(|| raw.to_string())
    } else if let Some(rest) = raw.strip_prefix('\'') {
        parse_quoted_dotenv(rest, '\'').unwrap_or_else(|| raw.to_string())
    } else {
        strip_dotenv_comment(raw)
    };
    Some((key.to_string(), value))
}

fn strip_dotenv_comment(raw: &str) -> String {
    let bytes = raw.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'#' && (index == 0 || bytes[index - 1].is_ascii_whitespace()) {
            return raw[..index].trim_end().to_string();
        }
    }
    raw.trim().to_string()
}

fn parse_quoted_dotenv(rest: &str, quote: char) -> Option<String> {
    let mut out = String::new();
    let mut chars = rest.chars().peekable();
    let mut closed = false;
    while let Some(ch) = chars.next() {
        if ch == quote {
            closed = true;
            break;
        }
        if quote == '"' && ch == '\\' {
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('r') => out.push('\r'),
                Some('t') => out.push('\t'),
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some(other) => {
                    out.push('\\');
                    out.push(other);
                }
                None => return None,
            }
        } else {
            out.push(ch);
        }
    }
    if !closed {
        return None;
    }
    let trailing = chars.collect::<String>();
    let trailing = trailing.trim();
    if !trailing.is_empty() && !trailing.starts_with('#') {
        return None;
    }
    Some(out)
}

/// Parses <cwd>/.env without overriding variables already present in the process env.
pub fn load_dot_env(cwd: &Path) -> DotEnvResult {
    let path = cwd.join(".env");
    if !path.exists() {
        return DotEnvResult {
            loaded: false,
            path,
            error: None,
        };
    }
    match std::fs::read_to_string(&path) {
        Ok(contents) => {
            for line in contents.lines() {
                if let Some((key, value)) = parse_dotenv_line(line) {
                    if std::env::var_os(&key).is_none() {
                        std::env::set_var(key, value);
                    }
                }
            }
            DotEnvResult {
                loaded: true,
                path,
                error: None,
            }
        }
        Err(err) => DotEnvResult {
            loaded: false,
            path,
            error: Some(err.to_string()),
        },
    }
}

fn env_nonempty(name: &str) -> Option<String> {
    match std::env::var(name) {
        Ok(v) if !v.trim().is_empty() => Some(v),
        _ => None,
    }
}

fn env_bool(name: &str, fallback: bool) -> bool {
    match std::env::var(name) {
        Ok(raw) if !raw.trim().is_empty() => {
            matches!(
                raw.trim().to_ascii_lowercase().as_str(),
                "true" | "1" | "yes" | "on"
            )
        }
        _ => fallback,
    }
}

fn env_int(name: &str, fallback: i64) -> Result<i64, String> {
    let raw = std::env::var(name).unwrap_or_default();
    if raw.trim().is_empty() {
        return Ok(fallback);
    }
    let text = raw.trim();
    let bytes = text.as_bytes();
    let start = if bytes.first() == Some(&b'-') { 1 } else { 0 };
    if start == bytes.len() || !bytes[start..].iter().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            "{name} must be a plain integer (bytes or milliseconds, no unit suffix), got \"{text}\"."
        ));
    }
    let parsed = text
        .parse::<i64>()
        .map_err(|_| format!("{name} is outside the safe integer range: \"{text}\""))?;
    const MAX_SAFE: i64 = 9_007_199_254_740_991;
    if !(-MAX_SAFE..=MAX_SAFE).contains(&parsed) {
        return Err(format!(
            "{name} is outside the safe integer range: \"{text}\""
        ));
    }
    Ok(parsed)
}

fn env_dashboard_password() -> String {
    let raw = std::env::var("DASHBOARD_PASSWORD")
        .unwrap_or_else(|_| SHIPPED_DEFAULT_DASHBOARD_PASSWORD.to_string());
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        SHIPPED_DEFAULT_DASHBOARD_PASSWORD.to_string()
    } else {
        trimmed.to_string()
    }
}

fn env_public_url() -> Result<Option<String>, String> {
    let raw = std::env::var("PUBLIC_URL").unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| "PUBLIC_URL must be an absolute http(s) URL".to_string())?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err("PUBLIC_URL must be an absolute http(s) URL".to_string());
    }
    Ok(Some(trimmed.to_string()))
}

fn is_trusted_proxy_entry(entry: &str) -> bool {
    let mut parts = entry.split('/');
    let Some(address) = parts.next() else {
        return false;
    };
    let prefix = parts.next();
    if parts.next().is_some() {
        return false;
    }
    if address.is_empty() {
        return false;
    }
    let Ok(ip) = address.parse::<IpAddr>() else {
        return false;
    };
    match prefix {
        None => true,
        Some(prefix) => {
            if prefix.is_empty() || !prefix.bytes().all(|b| b.is_ascii_digit()) {
                return false;
            }
            let Ok(bits) = prefix.parse::<u32>() else {
                return false;
            };
            match ip {
                IpAddr::V4(_) => bits <= 32,
                IpAddr::V6(_) => bits <= 128,
            }
        }
    }
}

fn env_trust_proxy() -> Result<TrustProxySetting, String> {
    let raw = std::env::var("TRUST_PROXY").unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(TrustProxySetting::default());
    }
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            "TRUST_PROXY does not accept numeric hop counts (got \"{trimmed}\"); use true, false, or a comma-separated list of trusted proxy IPs/CIDRs"
        ));
    }
    if matches!(lower.as_str(), "false" | "no" | "off") {
        return Ok(TrustProxySetting::Bool(false));
    }
    if matches!(lower.as_str(), "true" | "yes" | "on") {
        return Ok(TrustProxySetting::Bool(true));
    }
    let list: Vec<String> = trimmed
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if list.is_empty() {
        return Ok(TrustProxySetting::default());
    }
    for (index, entry) in list.iter().enumerate() {
        if !is_trusted_proxy_entry(entry) {
            return Err(format!(
                "TRUST_PROXY entry {} must be an IP address or CIDR range",
                index + 1
            ));
        }
    }
    Ok(TrustProxySetting::List(list))
}

fn is_bare_http_origin(entry: &str) -> bool {
    if entry.chars().count() > 512 {
        return false;
    }
    if entry.contains('*') {
        return false;
    }
    let Ok(url) = Url::parse(entry) else {
        return false;
    };
    if url.scheme() != "http" && url.scheme() != "https" {
        return false;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    url.origin().ascii_serialization() == entry
}

pub fn parse_cors_origins(raw: Option<&str>) -> Result<Vec<String>, String> {
    let value = raw.unwrap_or("").trim();
    if value.is_empty() {
        return Ok(Vec::new());
    }
    let mut origins: Vec<String> = Vec::new();
    for (index, entry) in value.split(',').enumerate() {
        let candidate = entry.trim();
        if candidate.is_empty() {
            continue;
        }
        if !is_bare_http_origin(candidate) {
            return Err(format!(
                "GATEWAY_CORS_ORIGINS entry {} is not a bare http(s) origin. Expected exactly the serialized origin a browser sends, e.g. https://app.example.com (no \"*\", path, query, fragment, trailing slash, userinfo or whitespace).",
                index + 1
            ));
        }
        if !origins.iter().any(|o| o == candidate) {
            origins.push(candidate.to_string());
        }
    }
    if origins.len() > GATEWAY_CORS_MAX_ORIGINS {
        return Err(format!(
            "GATEWAY_CORS_ORIGINS lists more than {GATEWAY_CORS_MAX_ORIGINS} distinct origins; split the allowlist across deployments instead of shipping one huge header check."
        ));
    }
    Ok(origins)
}

fn resolve_from_cwd(path: &str) -> String {
    let p = Path::new(path);
    if p.is_absolute() {
        p.to_string_lossy().to_string()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
            .to_string_lossy()
            .to_string()
    }
}

pub fn load_config() -> Result<AppConfig, String> {
    let data_dir =
        resolve_from_cwd(&std::env::var("DATA_DIR").unwrap_or_else(|_| "./data".to_string()));
    std::fs::create_dir_all(&data_dir).map_err(|e| format!("cannot create DATA_DIR: {e}"))?;
    let db_path = Path::new(&data_dir)
        .join("opencode-router.db")
        .to_string_lossy()
        .to_string();
    let metrics_raw = std::env::var("METRICS_TOKEN").unwrap_or_default();
    let metrics_trimmed = metrics_raw.trim();
    if !metrics_trimmed.is_empty() && metrics_trimmed.chars().count() < 16 {
        return Err("METRICS_TOKEN must be at least 16 characters when set".to_string());
    }
    let port = env_int("PORT", 20125)?;
    if !(0..=65535).contains(&port) {
        return Err(format!("PORT must be between 0 and 65535, got {port}"));
    }
    let body_limit = env_int("BODY_LIMIT", 128 * 1024 * 1024)?;
    if body_limit <= 0 {
        return Err(format!(
            "BODY_LIMIT must be a positive integer, got {body_limit}"
        ));
    }
    let session_ttl_ms = env_int("SESSION_TTL_MS", 7 * 24 * 60 * 60 * 1000)?;
    let web_dist_dir = match env_nonempty("WEB_DIST_DIR") {
        Some(v) => resolve_from_cwd(v.trim()),
        None => resolve_from_cwd("web/dist"),
    };
    let cors = parse_cors_origins(std::env::var("GATEWAY_CORS_ORIGINS").ok().as_deref())?;
    Ok(AppConfig {
        host: std::env::var("HOST").unwrap_or_else(|_| "0.0.0.0".to_string()),
        port: port as u16,
        data_dir,
        db_path,
        log_level: std::env::var("LOG_LEVEL").unwrap_or_else(|_| "info".to_string()),
        body_limit: body_limit as u64,
        default_dashboard_password: env_dashboard_password(),
        secret: std::env::var("ROUTER_SECRET")
            .unwrap_or_default()
            .trim()
            .to_string(),
        session_ttl_ms,
        web_dist_dir,
        public_url: env_public_url()?,
        trust_proxy: env_trust_proxy()?,
        provider_allow_private_hosts: env_bool("PROVIDER_ALLOW_PRIVATE_HOSTS", false),
        gateway_cors_origins: cors,
        metrics_token: if metrics_trimmed.is_empty() {
            None
        } else {
            Some(metrics_trimmed.to_string())
        },
    })
}

#[allow(dead_code)]
pub fn env_map() -> HashMap<String, String> {
    std::env::vars().collect()
}

#[cfg(test)]
mod tests {
    use super::parse_dotenv_line;

    #[test]
    fn parses_values_with_inline_comments_and_quotes() {
        assert_eq!(
            parse_dotenv_line("PORT=20125 # dev"),
            Some(("PORT".into(), "20125".into()))
        );
        assert_eq!(
            parse_dotenv_line("export A=\"x # y\" # note"),
            Some(("A".into(), "x # y".into()))
        );
        assert_eq!(
            parse_dotenv_line("B='raw # text' # note"),
            Some(("B".into(), "raw # text".into()))
        );
        assert_eq!(parse_dotenv_line("C=a#b"), Some(("C".into(), "a#b".into())));
        assert_eq!(
            parse_dotenv_line("D=\"a\\n\\\"b\""),
            Some(("D".into(), "a\n\"b".into()))
        );
        assert_eq!(parse_dotenv_line("# comment"), None);
    }
}
