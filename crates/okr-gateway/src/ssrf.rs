//! SSRF guard for provider base URLs (shared core implementation).

pub use okr_core::ssrf::{
    assert_public_provider_url, check_resolved_addresses, is_blocked_host, is_blocked_ip,
    SsrfError, SSRF_LITERAL_MESSAGE, SSRF_RESOLVED_MESSAGE,
};
use url::{Host, Url};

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
    let Ok(addresses) = tokio::net::lookup_host((host_str.as_str(), 0)).await else {
        return Ok(());
    };
    check_resolved_addresses(addresses.map(|addr| addr.ip()).collect(), allow_private)
}
