//! Shared SSRF guard for provider and webhook base URLs.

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
}

fn blocked_v4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let value = u32::from_be_bytes(o);
    let in_range = |base: [u8; 4], bits: u32| -> bool {
        let base = u32::from_be_bytes(base);
        if bits == 0 {
            return false;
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
        || in_range([224, 0, 0, 0], 4)
        || in_range([240, 0, 0, 0], 4)
}

fn blocked_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        if blocked_v4(v4) {
            return true;
        }
    }
    if let Some(v4) = ip.to_ipv4() {
        if blocked_v4(v4) {
            return true;
        }
    }
    let segments = ip.segments();
    let first = segments[0];
    let is_prefix = |prefix: [u16; 8], bits: u32| -> bool {
        if bits == 0 {
            return false;
        }
        let value = u128::from(ip);
        let base = u128::from(Ipv6Addr::from(prefix));
        let mask = u128::MAX.checked_shl(128 - bits).unwrap_or(0);
        value & mask == base & mask
    };
    ip.is_unspecified()
        || ip.is_loopback()
        || ip.is_multicast()
        || (first & 0xfe00) == 0xfc00
        || (first & 0xffc0) == 0xfe80
        || (segments[0] == 0x0064 && segments[1] == 0xff9b && segments[2..6] == [0, 0, 0, 0])
        || (segments[0] == 0x2002)
        || (segments[0] == 0x2001 && segments[1] == 0x0db8)
        || is_prefix([0; 8], 96)
}

/// True when the literal IP is loopback/link-local/private/reserved/blocked.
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

/// True when a literal host string (with optional brackets/port) is blocked.
pub fn is_blocked_host(host: &str) -> bool {
    let address = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if private_hostname(&address) {
        return true;
    }
    if let Ok(ip) = address.parse::<IpAddr>() {
        return is_blocked_ip(ip);
    }
    if let Some((_, tail)) = address.rsplit_once(':') {
        if let Ok(v4) = tail.parse::<Ipv4Addr>() {
            return blocked_v4(v4);
        }
    }
    false
}

/// Rejects URLs whose literal host is loopback/link-local/private/blocked.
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

/// Pure resolver check: rejects when any resolved address is blocked.
pub fn check_resolved_addresses(
    addresses: Vec<IpAddr>,
    allow_private: bool,
) -> Result<(), SsrfError> {
    if allow_private || addresses.is_empty() {
        return Ok(());
    }
    if addresses.into_iter().any(is_blocked_ip) {
        return Err(SsrfError::PrivateResolved);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_public_ipv6_and_blocks_private_ranges() {
        assert!(assert_public_provider_url("https://[2606:4700:4700::1111]/v1", false).is_ok());
        assert!(assert_public_provider_url("http://[::1]/v1", false).is_err());
        assert!(assert_public_provider_url("http://[fe80::1]/v1", false).is_err());
        assert!(assert_public_provider_url("http://[fc00::1]/v1", false).is_err());
        assert!(assert_public_provider_url("http://[ff02::1]/v1", false).is_err());
        assert!(assert_public_provider_url("http://224.0.0.1/v1", false).is_err());
        assert!(assert_public_provider_url("http://255.255.255.255/v1", false).is_err());
        assert!(assert_public_provider_url("https://8.8.8.8/v1", false).is_ok());
    }
}
