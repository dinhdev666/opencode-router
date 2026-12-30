//! Environment knobs and validation shared by the harness and the standalone mock.
//!
//! Mirrors scripts/lib/e2e-http.ts + scripts/lib/harness.ts:
//! - E2E_PORT (20197), E2E_MOCK_A_PORT (20196), E2E_MOCK_B_PORT (20195), E2E_ALT_PORT (free)
//! - E2E_REQUEST_TIMEOUT_MS (30000)
//! - MOCK_PORT (20196), MOCK_NAME (mock), MOCK_KEY (sk-dummy-123)

use std::collections::BTreeMap;

pub const DEFAULT_E2E_PORT: u16 = 20197;
pub const DEFAULT_MOCK_A_PORT: u16 = 20196;
pub const DEFAULT_MOCK_B_PORT: u16 = 20195;
pub const DEFAULT_MOCK_PORT: u16 = 20196;
pub const DEFAULT_MOCK_NAME: &str = "mock";
pub const DEFAULT_MOCK_KEY: &str = "sk-dummy-123";
pub const DEFAULT_E2E_REQUEST_TIMEOUT_MS: u64 = 30_000;

/// Every env key the server reads (src/config.ts + NODE_ENV in src/server.ts).
/// A harness child gets these stripped from its inherited environment before the pinned
/// values and deliberate overrides are applied, so a developer shell export cannot alter
/// a run.
pub const DOCUMENTED_SERVER_ENV_KEYS: [&str; 15] = [
    "BODY_LIMIT",
    "DASHBOARD_PASSWORD",
    "DATA_DIR",
    "GATEWAY_CORS_ORIGINS",
    "HOST",
    "LOG_LEVEL",
    "METRICS_TOKEN",
    "NODE_ENV",
    "PORT",
    "PROVIDER_ALLOW_PRIVATE_HOSTS",
    "PUBLIC_URL",
    "ROUTER_SECRET",
    "SESSION_TTL_MS",
    "TRUST_PROXY",
    "WEB_DIST_DIR",
];

/// Hermetic values every harness child gets: documented default password, no proxy
/// trust, and an empty ROUTER_SECRET so rotate-secret does not answer 409.
pub const PINNED_ENV: [(&str, &str); 3] = [
    ("DASHBOARD_PASSWORD", "123456"),
    ("TRUST_PROXY", "false"),
    ("ROUTER_SECRET", ""),
];

/// Parses a TCP port from a raw override. Digits only: 1e3/0x10 are rejected with the
/// knob name instead of silently selecting an unexpected port.
pub fn parse_port(name: &str, raw: Option<&str>, fallback: u16) -> Result<u16, String> {
    let Some(raw) = raw else { return Ok(fallback) };
    let text = raw.trim();
    if text.is_empty() {
        return Ok(fallback);
    }
    let digits_only = !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    let parsed: u32 = if digits_only {
        text.parse().unwrap_or(u32::MAX)
    } else {
        u32::MAX
    };
    if !digits_only || !(1..=65_535).contains(&parsed) {
        return Err(format!("{name} must be a port number, got \"{raw}\""));
    }
    Ok(parsed as u16)
}

pub fn port_from_env(name: &str, fallback: u16) -> Result<u16, String> {
    parse_port(name, std::env::var(name).ok().as_deref(), fallback)
}

pub fn optional_port_from_env(name: &str) -> Result<Option<u16>, String> {
    match std::env::var(name) {
        Ok(raw) if !raw.trim().is_empty() => parse_port(name, Some(&raw), 0).map(Some),
        _ => Ok(None),
    }
}

/// Deadline in milliseconds. A non-numeric or non-positive override falls back to the
/// default instead of producing a zero-sized deadline.
pub fn resolve_timeout_ms(raw: Option<&str>) -> u64 {
    let Some(raw) = raw else {
        return DEFAULT_E2E_REQUEST_TIMEOUT_MS;
    };
    match raw.trim().parse::<f64>() {
        Ok(value) if value.is_finite() && value > 0.0 => value.max(1.0) as u64,
        _ => DEFAULT_E2E_REQUEST_TIMEOUT_MS,
    }
}

pub fn request_timeout_ms() -> u64 {
    resolve_timeout_ms(std::env::var("E2E_REQUEST_TIMEOUT_MS").ok().as_deref())
}

/// Sanitized child environment: strip every documented server key from the inherited
/// base, apply the pinned values, then the harness overrides (which always win).
pub fn build_child_env(
    base: &[(String, String)],
    overrides: &[(String, String)],
) -> Vec<(String, String)> {
    let mut env: BTreeMap<String, String> = base.iter().cloned().collect();
    for key in DOCUMENTED_SERVER_ENV_KEYS {
        env.remove(key);
    }
    for (key, value) in PINNED_ENV {
        env.insert(key.to_string(), value.to_string());
    }
    for (key, value) in overrides {
        env.insert(key.clone(), value.clone());
    }
    env.into_iter().collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_port_defaults_and_accepts_digits() {
        assert_eq!(parse_port("P", None, 20197).unwrap(), 20197);
        assert_eq!(parse_port("P", Some(""), 20197).unwrap(), 20197);
        assert_eq!(parse_port("P", Some("   "), 20197).unwrap(), 20197);
        assert_eq!(parse_port("P", Some(" 2345 "), 20197).unwrap(), 2345);
        assert_eq!(parse_port("P", Some("1"), 20197).unwrap(), 1);
        assert_eq!(parse_port("P", Some("65535"), 20197).unwrap(), 65535);
    }

    #[test]
    fn parse_port_rejects_non_digits_and_out_of_range() {
        for bad in ["abc", "1e3", "0x10", "0", "65536", "-1", "12.5", "1 2"] {
            let err = parse_port("E2E_PORT", Some(bad), 20197).unwrap_err();
            assert_eq!(
                err,
                format!("E2E_PORT must be a port number, got \"{bad}\"")
            );
        }
    }

    #[test]
    fn timeout_parsing_and_fallbacks() {
        assert_eq!(resolve_timeout_ms(None), 30_000);
        assert_eq!(resolve_timeout_ms(Some("1500")), 1500);
        assert_eq!(resolve_timeout_ms(Some(" 250.9 ")), 250);
        for bad in ["abc", "0", "-5", "NaN", "Infinity", ""] {
            assert_eq!(
                resolve_timeout_ms(Some(bad)),
                DEFAULT_E2E_REQUEST_TIMEOUT_MS,
                "{bad}"
            );
        }
    }

    #[test]
    fn child_env_strips_pins_and_overrides() {
        let base = vec![
            ("PATH".to_string(), "/bin".to_string()),
            ("DASHBOARD_PASSWORD".to_string(), "hunter2".to_string()),
            ("TRUST_PROXY".to_string(), "true".to_string()),
            ("ROUTER_SECRET".to_string(), "leak".to_string()),
            ("PUBLIC_URL".to_string(), "https://leak.example".to_string()),
            (
                "GATEWAY_CORS_ORIGINS".to_string(),
                "https://leak.example".to_string(),
            ),
            ("NODE_ENV".to_string(), "production".to_string()),
        ];
        let overrides = vec![
            ("PORT".to_string(), "20197".to_string()),
            ("TRUST_PROXY".to_string(), "false".to_string()),
        ];
        let env: BTreeMap<String, String> =
            build_child_env(&base, &overrides).into_iter().collect();
        assert_eq!(env.get("PATH").map(String::as_str), Some("/bin"));
        assert_eq!(
            env.get("DASHBOARD_PASSWORD").map(String::as_str),
            Some("123456")
        );
        assert_eq!(env.get("TRUST_PROXY").map(String::as_str), Some("false"));
        assert_eq!(env.get("ROUTER_SECRET").map(String::as_str), Some(""));
        assert_eq!(env.get("PORT").map(String::as_str), Some("20197"));
        assert!(!env.contains_key("PUBLIC_URL"));
        assert!(!env.contains_key("GATEWAY_CORS_ORIGINS"));
        assert!(!env.contains_key("NODE_ENV"));
    }

    #[test]
    fn overrides_win_over_pins() {
        let overrides = vec![
            ("DASHBOARD_PASSWORD".to_string(), "custom".to_string()),
            ("ROUTER_SECRET".to_string(), "env-secret".to_string()),
        ];
        let env: BTreeMap<String, String> = build_child_env(&[], &overrides).into_iter().collect();
        assert_eq!(
            env.get("DASHBOARD_PASSWORD").map(String::as_str),
            Some("custom")
        );
        assert_eq!(
            env.get("ROUTER_SECRET").map(String::as_str),
            Some("env-secret")
        );
    }
}
