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

/// Resolves the effective client IP. Forwarded headers are ignored unless the direct
/// peer is a trusted proxy.
pub fn resolve_client_ip(
    peer: IpAddr,
    setting: &TrustProxySetting,
    forwarded_for: Option<&str>,
) -> String {
    if !is_trusted_proxy(peer, setting) {
        return peer.to_string();
    }
    if let Some(header) = forwarded_for {
        for candidate in header.split(',') {
            let candidate = candidate.trim();
            if !candidate.is_empty() {
                return candidate.to_string();
            }
        }
    }
    peer.to_string()
}

pub fn resolve_protocol(
    peer: IpAddr,
    setting: &TrustProxySetting,
    forwarded_proto: Option<&str>,
) -> String {
    if !is_trusted_proxy(peer, setting) {
        return "http".to_string();
    }
    if let Some(header) = forwarded_proto {
        if let Some(first) = header.split(',').next() {
            let value = first.trim().to_ascii_lowercase();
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

    #[test]
    fn untrusted_peer_ignores_forwarded_headers() {
        let setting = TrustProxySetting::Bool(false);
        let peer: IpAddr = "10.0.0.5".parse().unwrap();
        assert_eq!(
            resolve_client_ip(peer, &setting, Some("203.0.113.9")),
            "10.0.0.5"
        );
        assert_eq!(resolve_protocol(peer, &setting, Some("https")), "http");
    }

    #[test]
    fn trusted_bool_uses_first_forwarded_values() {
        let setting = TrustProxySetting::Bool(true);
        let peer: IpAddr = "127.0.0.1".parse().unwrap();
        assert_eq!(
            resolve_client_ip(peer, &setting, Some("203.0.113.9, 10.0.0.1")),
            "203.0.113.9"
        );
        assert_eq!(
            resolve_protocol(peer, &setting, Some("https, http")),
            "https"
        );
    }

    #[test]
    fn cidr_list_only_trusts_matching_peers() {
        let setting =
            TrustProxySetting::List(vec!["10.0.0.0/8".to_string(), "127.0.0.1".to_string()]);
        assert!(is_trusted_proxy("10.2.3.4".parse().unwrap(), &setting));
        assert!(is_trusted_proxy("127.0.0.1".parse().unwrap(), &setting));
        assert!(!is_trusted_proxy("192.168.1.1".parse().unwrap(), &setting));
        assert_eq!(
            resolve_client_ip("10.2.3.4".parse().unwrap(), &setting, Some("198.51.100.7")),
            "198.51.100.7"
        );
        assert_eq!(
            resolve_client_ip(
                "192.168.1.1".parse().unwrap(),
                &setting,
                Some("198.51.100.7")
            ),
            "192.168.1.1"
        );
    }
}
