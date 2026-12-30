//! SSRF guard for provider base URLs: literal private hosts and resolved addresses.

use okr_core::errors::ApiError;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use url::{Host, Url};

pub const SSRF_LITERAL_MESSAGE: &str = "baseUrl must not point at a loopback, link-local or private network address (set PROVIDER_ALLOW_PRIVATE_HOSTS=true to allow)";
pub const SSRF_RESOLVED_MESSAGE: &str = "baseUrl must not resolve to a loopback, link-local or private network address (set PROVIDER_ALLOW_PRIVATE_HOSTS=true to allow)";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SsrfError {
    InvalidUrl,
    PrivateHost,
    PrivateResolved,
}

impl SsrfError {
    pub fn message(self) -> &'static str {
        match self {
            SsrfError::InvalidUrl => "baseUrl must be a valid URL",
            SsrfError::PrivateHost => SSRF_LITERAL_MESSAGE,
            SsrfError::PrivateResolved => SSRF_RESOLVED_MESSAGE,
        }
    }

    /// Admin-facing 400 invalid_request error envelope.
    pub fn to_api_error(self) -> ApiError {
        ApiError::invalid_request(self.message(), Some("invalid_request".to_string()))
    }
}

fn blocked_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let in_range = |base: [u8; 4], bits: u32| -> bool {
        let value = u32::from_be_bytes(o);
        let base = u32::from_be_bytes(base);
        if bits == 0 {
            return true;
        }
        let mask = u32::MAX.checked_shl(32 - bits).unwrap_or(0);
        value & mask == base & mask
    };
    in_range([0, 0, 0, 0], 8)
        || in_range([127, 0, 0, 0], 8)
        || in_range([169, 254, 0, 0], 16)
        || in_range([10, 0, 0, 0], 8)
        || in_range([172, 16, 0, 0], 12)
        || in_range([192, 168, 0, 0], 16)
        || in_range([100, 64, 0, 0], 10)
        || in_range([192, 0, 0, 0], 24)
        || in_range([198, 18, 0, 0], 15)
}

fn blocked_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        if blocked_v4(v4) {
            return true;
        }
    }
    if let Some(v4) = ip.to_ipv4() {
        // IPv4-compatible (::a.b.c.d) and mapped addresses are judged by the embedded v4.
        if blocked_v4(v4) {
            return true;
        }
    }
    let segments = ip.segments();
    let first = segments[0];
    let is_prefix = |prefix: u16, bits: u32| -> bool {
        let value = u128::from(ip);
        let base = (prefix as u128) << 112;
        let mask = if bits == 0 {
            0
        } else {
            u128::MAX.checked_shl(128 - bits).unwrap_or(0)
        };
        value & mask == base & mask
    };
    // ::, ::1, fc00::/7, fe80::/10, 64:ff9b::/96, 2002::/16
    ip.is_unspecified()
        || ip.is_loopback()
        || (first & 0xfe00) == 0xfc00
        || (first & 0xffc0) == 0xfe80
        || (segments[0] == 0x0064 && segments[1] == 0xff9b && segments[2..6] == [0, 0, 0, 0])
        || (segments[0] == 0x2002)
        || is_prefix(0, 0)
}

/// True when the literal IP is loopback/link-local/private/blocked.
pub fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => blocked_v4(v4),
        IpAddr::V6(v6) => blocked_v6(v6),
    }
}

fn private_hostname(host: &str) -> bool {
    let normalized = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let normalized = normalized.trim_end_matches('.');
    matches!(
        normalized,
        "localhost" | "localhost.localdomain" | "ip6-localhost" | "ip6-loopback"
    ) || normalized.ends_with(".localhost")
}

/// Rejects provider URLs whose literal host is loopback/link-local/private.
pub fn assert_public_provider_url(raw_url: &str, allow_private: bool) -> Result<(), SsrfError> {
    let parsed = Url::parse(raw_url).map_err(|_| SsrfError::InvalidUrl)?;
    if allow_private {
        return Ok(());
    }
    let host = parsed.host().ok_or(SsrfError::InvalidUrl)?;
    match host {
        Host::Ipv4(v4) => {
            if blocked_v4(v4) {
                return Err(SsrfError::PrivateHost);
            }
        }
        Host::Ipv6(v6) => {
            if blocked_v6(v6) {
                return Err(SsrfError::PrivateHost);
            }
        }
        Host::Domain(domain) => {
            if private_hostname(domain) {
                return Err(SsrfError::PrivateHost);
            }
        }
    }
    Ok(())
}

/// DNS-aware companion: resolves non-IP hostnames and rejects if any address is blocked.
pub async fn assert_public_provider_url_resolved(
    raw_url: &str,
    allow_private: bool,
) -> Result<(), SsrfError> {
    assert_public_provider_url(raw_url, allow_private)?;
    if allow_private {
        return Ok(());
    }
    let parsed = Url::parse(raw_url).map_err(|_| SsrfError::InvalidUrl)?;
    let Some(host) = parsed.host() else {
        return Ok(());
    };
    if matches!(host, Host::Ipv4(_) | Host::Ipv6(_)) {
        return Ok(());
    }
    let host_str = parsed.host_str().unwrap_or("").to_string();
    let lookup = tokio::net::lookup_host((host_str.as_str(), 0)).await;
    let Ok(addresses) = lookup else {
        // An unresolvable hostname may be saved for a temporary DNS outage; the literal
        // guard still applies and the actual request will fail with a connection error.
        return Ok(());
    };
    check_resolved_addresses(addresses.map(|addr| addr.ip()).collect(), allow_private)
}

/// Pure helper for tests and custom resolvers: rejects when any resolved IP is blocked.
pub fn check_resolved_addresses(
    addresses: Vec<IpAddr>,
    allow_private: bool,
) -> Result<(), SsrfError> {
    if allow_private {
        return Ok(());
    }
    if addresses.is_empty() {
        return Ok(());
    }
    if addresses.into_iter().any(is_blocked_ip) {
        return Err(SsrfError::PrivateResolved);
    }
    Ok(())
}
