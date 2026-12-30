//! Dashboard session cookies (ported from src/admin/session.ts).
//!
//! Cookie value: <sid>.<expiresAt>.<sig> where sig = hmacSign(secret, "<sid>.<expiresAt>").
//! A cookie is accepted only when the signature matches AND the sessions row exists
//! and has not expired.

use axum::http::{header, HeaderMap, HeaderValue};
use okr_core::config::{AppConfig, TrustProxySetting};
use okr_core::crypto::{hmac_sign, safe_equal, uuid};
use okr_core::types::{now_ms, SessionRow};
use okr_db::NewSession;

use crate::util::{bound_user_agent, user_agent_from_headers, RequestInfo};
use crate::{AdminState, DbExt};

pub const SESSION_COOKIE: &str = "okr_session";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionCookiePayload {
    pub sid: String,
    pub expires_at: i64,
    pub signature: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedSession {
    pub session: SessionRow,
    pub payload: SessionCookiePayload,
}

pub fn sign_session(secret: &str, sid: &str, expires_at: i64) -> String {
    hmac_sign(secret, &format!("{sid}.{expires_at}"))
}

pub fn build_session_cookie(secret: &str, sid: &str, expires_at: i64) -> String {
    format!(
        "{sid}.{expires_at}.{}",
        sign_session(secret, sid, expires_at)
    )
}

pub fn parse_session_cookie(value: Option<&str>) -> Option<SessionCookiePayload> {
    let value = value?;
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    let (sid, expires_raw, signature) = (parts[0], parts[1], parts[2]);
    if sid.is_empty() || signature.is_empty() {
        return None;
    }
    let parsed = expires_raw.trim().parse::<f64>().ok()?;
    if !parsed.is_finite() {
        return None;
    }
    Some(SessionCookiePayload {
        sid: sid.to_string(),
        expires_at: parsed as i64,
        signature: signature.to_string(),
    })
}

/** Extract the session cookie value from a Cookie header. */
pub fn session_cookie_from_headers(headers: &HeaderMap) -> Option<String> {
    let mut found: Option<String> = None;
    for value in headers.get_all(header::COOKIE).iter() {
        let Ok(raw) = value.to_str() else { continue };
        for pair in raw.split(';') {
            let Some((name, val)) = pair.trim().split_once('=') else {
                continue;
            };
            if name.trim() == SESSION_COOKIE {
                found = Some(val.trim().to_string());
            }
        }
    }
    found
}

pub fn trust_proxy_enabled(config: &AppConfig) -> bool {
    match &config.trust_proxy {
        TrustProxySetting::Bool(b) => *b,
        TrustProxySetting::List(list) => !list.is_empty(),
    }
}

/**
 * AD-09: X-Forwarded-Proto is attacker controlled unless TRUST_PROXY says a proxy sits
 * in front. The caller passes the request protocol already resolved by the server layer
 * (or the admin middleware fallback); PUBLIC_URL starting with https always sets Secure.
 */
pub fn is_secure_request(info: &RequestInfo, config: &AppConfig) -> bool {
    if info.protocol == "https" {
        return true;
    }
    match config.public_url.as_deref() {
        Some(url) => url::Url::parse(url)
            .map(|u| u.scheme() == "https")
            .unwrap_or(false),
        None => false,
    }
}

fn cookie_attributes(secure: bool, max_age: Option<i64>) -> String {
    let mut out = String::from("Path=/; HttpOnly; SameSite=Lax");
    if let Some(max_age) = max_age {
        out.push_str(&format!("; Max-Age={}", max_age.max(0)));
    }
    if secure {
        out.push_str("; Secure");
    }
    out
}

pub fn set_session_cookie_header(
    state: &AdminState,
    info: &RequestInfo,
    sid: &str,
    expires_at: i64,
) -> HeaderValue {
    let max_age = ((expires_at - now_ms()) / 1000).max(0);
    let secure = is_secure_request(info, &state.config);
    let value = format!(
        "{}={}; {}",
        SESSION_COOKIE,
        build_session_cookie(&state.repo.secret(), sid, expires_at),
        cookie_attributes(secure, Some(max_age))
    );
    HeaderValue::from_str(&value)
        .unwrap_or_else(|_| HeaderValue::from_static("okr_session=; Path=/; Max-Age=0"))
}

pub fn clear_session_cookie_header(state: &AdminState, info: &RequestInfo) -> HeaderValue {
    let secure = is_secure_request(info, &state.config);
    let value = format!(
        "{}=; {}",
        SESSION_COOKIE,
        cookie_attributes(secure, Some(0))
    );
    HeaderValue::from_str(&value)
        .unwrap_or_else(|_| HeaderValue::from_static("okr_session=; Path=/; Max-Age=0"))
}

pub fn create_session(
    state: &AdminState,
    info: &RequestInfo,
) -> Result<SessionRow, crate::util::HttpError> {
    let input = NewSession {
        id: uuid(),
        ttl_ms: state.config.session_ttl_ms,
        client_ip: info.ip.clone(),
        user_agent: bound_user_agent(info.user_agent.as_deref()),
    };
    state.repo.create_session(&input).or500()
}

/** Verifies signature + expiry + DB row. Returns None for anything invalid. */
pub fn resolve_session_with_cookie(
    state: &AdminState,
    raw_cookie: Option<&str>,
) -> Option<ResolvedSession> {
    let payload = parse_session_cookie(raw_cookie)?;
    let now = now_ms();
    if payload.expires_at <= now {
        return None;
    }
    let expected = sign_session(&state.repo.secret(), &payload.sid, payload.expires_at);
    if !safe_equal(&expected, &payload.signature) {
        return None;
    }
    let session = state.repo.get_session(&payload.sid).ok().flatten()?;
    if session.expires_at <= now {
        let _ = state.repo.delete_session(&session.id);
        return None;
    }
    Some(ResolvedSession { session, payload })
}

pub fn resolve_session_headers(state: &AdminState, headers: &HeaderMap) -> Option<ResolvedSession> {
    let cookie = session_cookie_from_headers(headers);
    resolve_session_with_cookie(state, cookie.as_deref())
}

/**
 * Public helper for okr-server's /dashboard gate: returns the resolved session row
 * for a Cookie header, or None. Never panics on a bad cookie.
 */
pub fn resolve_session(state: &AdminState, headers: &HeaderMap) -> Option<SessionRow> {
    resolve_session_headers(state, headers).map(|r| r.session)
}

pub fn request_info_from_headers(state: &AdminState, headers: &HeaderMap) -> RequestInfo {
    let ua = user_agent_from_headers(headers);
    // Fallback only; okr-server should inject a RequestInfo extension carrying the
    // peer address and protocol resolved with TRUST_PROXY semantics.
    let forwarded_proto = headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            s.split(',')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase()
        });
    let protocol =
        if trust_proxy_enabled(&state.config) && forwarded_proto.as_deref() == Some("https") {
            "https".to_string()
        } else {
            "http".to_string()
        };
    let ip = if trust_proxy_enabled(&state.config) {
        headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| {
                s.split(',')
                    .rev()
                    .map(str::trim)
                    .find(|part| !part.is_empty())
                    .map(str::to_string)
            })
    } else {
        None
    };
    RequestInfo {
        ip: Some(ip.unwrap_or_else(|| "127.0.0.1".to_string())),
        protocol,
        user_agent: ua,
        session: None,
    }
}
