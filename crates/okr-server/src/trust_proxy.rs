use okr_core::config::TrustProxySetting;
use std::net::IpAddr;

pub fn is_trusted_proxy(peer: IpAddr, setting: &TrustProxySetting) -> bool {
    match setting {
        TrustProxySetting::Bool(value) => *value,
        TrustProxySetting::List(entries) => entries.iter().any(|entry| entry_matches(peer, entry)),
    }
}

fn entry_matches(peer: IpAddr, entry: &str) -> bool {
    let trimmed = entry.trim();
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return ip == peer;
    }
    if let Ok(net) = trimmed.parse::<ipnet::IpNet>() {
        return net.contains(&peer);
    }
    false
}

/// Picks the client address out of an X-Forwarded-For chain. Proxies append the peer they
/// saw, so the trustworthy end of the list is the right; the left can be client-supplied.
/// Entries are validated as IP literals and, in list mode, trusted proxy hops are skipped.
pub fn resolve_client_ip(
    peer: IpAddr,
    setting: &TrustProxySetting,
    forwarded_for: Option<&str>,
) -> String {
    if !is_trusted_proxy(peer, setting) {
        return peer.to_string();
    }
    let Some(header) = forwarded_for else {
        return peer.to_string();
    };
    for candidate in header.rsplit(',') {
        let Ok(ip) = candidate.trim().parse::<IpAddr>() else {
            continue;
        };
        match setting {
            TrustProxySetting::List(entries) => {
                if entries.iter().any(|entry| entry_matches(ip, entry)) {
                    continue;
                }
                return ip.to_string();
            }
            TrustProxySetting::Bool(_) => return ip.to_string(),
        }
    }
    peer.to_string()
}

/// Resolves the request protocol. X-Forwarded-Proto is only honoured from a trusted direct
/// peer and only when it names a known scheme; the rightmost valid hop wins.
pub fn resolve_protocol(
    peer: IpAddr,
    setting: &TrustProxySetting,
    forwarded_proto: Option<&str>,
) -> String {
    if !is_trusted_proxy(peer, setting) {
        return "http".to_string();
    }
    if let Some(header) = forwarded_proto {
        for candidate in header.rsplit(',') {
            let value = candidate.trim().to_ascii_lowercase();
            if value == "https" || value == "http" {
                return value;
            }
        }
    }
    "http".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(raw: &str) -> IpAddr {
        raw.parse().unwrap()
    }

    #[test]
    fn untrusted_peer_ignores_forwarded_headers() {
        let setting = TrustProxySetting::Bool(false);
        let peer = ip("10.0.0.5");
        assert_eq!(
            resolve_client_ip(peer, &setting, Some("203.0.113.9")),
            "10.0.0.5"
        );
        assert_eq!(resolve_protocol(peer, &setting, Some("https")), "http");
    }

    #[test]
    fn trusted_bool_takes_rightmost_valid_ip() {
        let setting = TrustProxySetting::Bool(true);
        let peer = ip("127.0.0.1");
        // Client prepends a spoofed address; the proxy appends the real peer on the right.
        assert_eq!(
            resolve_client_ip(peer, &setting, Some("1.2.3.4, 203.0.113.9")),
            "203.0.113.9"
        );
        assert_eq!(
            resolve_client_ip(peer, &setting, Some("203.0.113.9, not-an-ip")),
            "203.0.113.9"
        );
        assert_eq!(
            resolve_client_ip(peer, &setting, Some("not-an-ip")),
            "127.0.0.1"
        );
        assert_eq!(
            resolve_client_ip(peer, &setting, Some("2001:db8::1")),
            "2001:db8::1"
        );
        assert_eq!(resolve_client_ip(peer, &setting, None), "127.0.0.1");
    }

    #[test]
    fn trusted_protocol_uses_rightmost_valid_value() {
        let setting = TrustProxySetting::Bool(true);
        let peer = ip("127.0.0.1");
        assert_eq!(resolve_protocol(peer, &setting, Some("https")), "https");
        // The proxy appended the scheme it actually saw; the leftmost value is forgeable.
        assert_eq!(
            resolve_protocol(peer, &setting, Some("https, http")),
            "http"
        );
        assert_eq!(
            resolve_protocol(peer, &setting, Some("ftp, HTTPS")),
            "https"
        );
        assert_eq!(resolve_protocol(peer, &setting, Some("gopher")), "http");
        assert_eq!(resolve_protocol(peer, &setting, None), "http");
    }

    #[test]
    fn cidr_list_skips_trusted_hops_and_spoofed_prefix() {
        let setting =
            TrustProxySetting::List(vec!["10.0.0.0/8".to_string(), "127.0.0.1".to_string()]);
        assert!(is_trusted_proxy(ip("10.2.3.4"), &setting));
        assert!(is_trusted_proxy(ip("127.0.0.1"), &setting));
        assert!(!is_trusted_proxy(ip("192.168.1.1"), &setting));

        // Untrusted direct peer: forwarded headers ignored.
        assert_eq!(
            resolve_client_ip(ip("192.168.1.1"), &setting, Some("198.51.100.7")),
            "192.168.1.1"
        );
        // Rightmost untrusted hop wins, spoofed leftmost ignored.
        assert_eq!(
            resolve_client_ip(ip("10.2.3.4"), &setting, Some("1.2.3.4, 198.51.100.7")),
            "198.51.100.7"
        );
        // Trusted proxy hops are skipped while walking right to left.
        assert_eq!(
            resolve_client_ip(ip("10.2.3.4"), &setting, Some("198.51.100.7, 10.0.0.1")),
            "198.51.100.7"
        );
        assert_eq!(
            resolve_client_ip(
                ip("10.2.3.4"),
                &setting,
                Some("198.51.100.7, 10.0.0.1, 10.9.9.9")
            ),
            "198.51.100.7"
        );
        // Chain made only of trusted proxies / garbage falls back to the direct peer.
        assert_eq!(
            resolve_client_ip(ip("10.2.3.4"), &setting, Some("10.0.0.1, 10.0.0.2")),
            "10.2.3.4"
        );
        assert_eq!(
            resolve_client_ip(ip("10.2.3.4"), &setting, Some("garbage, 10.0.0.2")),
            "10.2.3.4"
        );
        // Invalid entries next to a valid candidate are skipped.
        assert_eq!(
            resolve_client_ip(
                ip("10.2.3.4"),
                &setting,
                Some("1.2.3.4, bogus, 198.51.100.7")
            ),
            "198.51.100.7"
        );
        // Direct peer list matching also applies to the rightmost hop itself when it is in a CIDR.
        let setting_v6 = TrustProxySetting::List(vec!["2001:db8::/32".to_string()]);
        assert_eq!(
            resolve_client_ip(
                ip("2001:db8::5"),
                &setting_v6,
                Some("198.51.100.7, 2001:db8::9")
            ),
            "198.51.100.7"
        );
        assert_eq!(
            resolve_protocol(ip("10.2.3.4"), &setting, Some("https, http")),
            "http"
        );
        assert_eq!(
            resolve_protocol(ip("192.168.1.1"), &setting, Some("https")),
            "http"
        );
    }
}
