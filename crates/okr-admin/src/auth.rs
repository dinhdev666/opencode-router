//! Dashboard authentication: public login/logout/session endpoints, session guard,
//! brute-force limiter and CSRF checks (ported from src/admin/auth.ts).

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Extension;
use okr_core::types::now_ms;
use serde_json::{json, Value};
use std::collections::HashMap;

use crate::session::{
    clear_session_cookie_header, create_session, resolve_session_headers, set_session_cookie_header,
};
use crate::util::{
    as_string, assert_password_length, audit, fail, json_response, read_json_body, RequestInfo,
    ADMIN_CREDENTIAL_BODY_LIMIT, ADMIN_LOGOUT_BODY_LIMIT, ADMIN_VERSION,
};
use crate::AdminState;

pub const LOGIN_WINDOW_MS: i64 = 5 * 60 * 1000;
pub const LOGIN_MAX_ATTEMPTS: i64 = 10;
pub const LOGIN_GLOBAL_MAX_ATTEMPTS: i64 = 500;
pub const SESSION_TOUCH_INTERVAL_MS: i64 = 30_000;

const MUTATING_METHODS: &[Method] = &[Method::POST, Method::PATCH, Method::PUT, Method::DELETE];

#[derive(Debug, Clone, Copy, Default)]
pub struct AttemptRecord {
    pub count: i64,
    pub first_at: i64,
}

#[derive(Default)]
pub struct LoginState {
    pub attempts: HashMap<String, AttemptRecord>,
    pub global: AttemptRecord,
    pub in_flight_by_ip: HashMap<String, i64>,
    pub in_flight_global: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RateLimitHit {
    pub retry_after_ms: i64,
    /// "ip" or "global"
    pub scope: &'static str,
}

pub fn reset_login_attempts(state: &AdminState) {
    let mut login = state.login.lock().unwrap_or_else(|e| e.into_inner());
    *login = LoginState::default();
}

fn window_hit(record: Option<AttemptRecord>, now: i64, max: i64) -> Option<i64> {
    let record = record?;
    if record.count < max {
        return None;
    }
    let elapsed = now - record.first_at;
    if elapsed > LOGIN_WINDOW_MS {
        return None;
    }
    Some(LOGIN_WINDOW_MS - elapsed)
}

fn prune_attempts(login: &mut LoginState, now: i64) {
    login
        .attempts
        .retain(|_, record| now - record.first_at <= LOGIN_WINDOW_MS);
    if login.global.count > 0 && now - login.global.first_at > LOGIN_WINDOW_MS {
        login.global = AttemptRecord::default();
    }
}

fn check_locked(login: &LoginState, ip: &str, now: i64) -> Option<RateLimitHit> {
    let record = login.attempts.get(ip).copied();
    let record_active = match record {
        Some(r) if now - r.first_at > LOGIN_WINDOW_MS => None,
        other => other,
    };
    let pending = login.in_flight_by_ip.get(ip).copied().unwrap_or(0);
    let effective = match record_active {
        Some(r) => Some(AttemptRecord {
            count: r.count + pending,
            first_at: r.first_at,
        }),
        None if pending > 0 => Some(AttemptRecord {
            count: pending,
            first_at: now,
        }),
        None => None,
    };
    if let Some(retry_after_ms) = window_hit(effective, now, LOGIN_MAX_ATTEMPTS) {
        return Some(RateLimitHit {
            retry_after_ms,
            scope: "ip",
        });
    }
    let global_record = if login.global.count > 0 || login.in_flight_global > 0 {
        Some(AttemptRecord {
            count: login.global.count + login.in_flight_global,
            first_at: if login.global.count > 0 {
                login.global.first_at
            } else {
                now
            },
        })
    } else {
        None
    };
    if let Some(retry_after_ms) = window_hit(global_record, now, LOGIN_GLOBAL_MAX_ATTEMPTS) {
        return Some(RateLimitHit {
            retry_after_ms,
            scope: "global",
        });
    }
    None
}

/** Per-IP guard first, then the process-wide cap (distributed bots). */
pub fn check_login_rate_limit(state: &AdminState, ip: &str) -> Option<RateLimitHit> {
    let now = now_ms();
    let mut login = state.login.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(record) = login.attempts.get(ip).copied() {
        if now - record.first_at > LOGIN_WINDOW_MS {
            login.attempts.remove(ip);
        }
    }
    check_locked(&login, ip, now)
}

/** Atomically checks both limits and reserves one in-flight slot before awaiting scrypt. */
pub fn reserve_login_attempt(state: &AdminState, ip: &str) -> Option<RateLimitHit> {
    let now = now_ms();
    let mut login = state.login.lock().unwrap_or_else(|e| e.into_inner());
    prune_attempts(&mut login, now);
    if let Some(hit) = check_locked(&login, ip, now) {
        return Some(hit);
    }
    *login.in_flight_by_ip.entry(ip.to_string()).or_insert(0) += 1;
    login.in_flight_global += 1;
    None
}

/** Releases a reservation; failed verifications are then recorded as normal failures. */
pub fn finish_login_attempt(state: &AdminState, ip: &str, failed: bool) {
    {
        let mut login = state.login.lock().unwrap_or_else(|e| e.into_inner());
        let pending = login.in_flight_by_ip.get(ip).copied().unwrap_or(0);
        if pending <= 1 {
            login.in_flight_by_ip.remove(ip);
        } else {
            login.in_flight_by_ip.insert(ip.to_string(), pending - 1);
        }
        login.in_flight_global = (login.in_flight_global - 1).max(0);
    }
    if failed {
        record_login_failure(state, ip);
    }
}

pub fn record_login_failure(state: &AdminState, ip: &str) {
    let now = now_ms();
    let mut login = state.login.lock().unwrap_or_else(|e| e.into_inner());
    let existing = login.attempts.get(ip).copied();
    match existing {
        Some(record) if now - record.first_at <= LOGIN_WINDOW_MS => {
            login.attempts.insert(
                ip.to_string(),
                AttemptRecord {
                    count: record.count + 1,
                    first_at: record.first_at,
                },
            );
        }
        _ => {
            login.attempts.insert(
                ip.to_string(),
                AttemptRecord {
                    count: 1,
                    first_at: now,
                },
            );
        }
    }
    if now - login.global.first_at > LOGIN_WINDOW_MS {
        login.global = AttemptRecord {
            count: 1,
            first_at: now,
        };
    } else {
        login.global.count += 1;
    }
}

/* ---------------------------------------------------------------- session touch throttle */

pub fn touch_session_throttled(state: &AdminState, session_id: &str) {
    let now = now_ms();
    {
        let mut touches = state
            .session_touch
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(previous) = touches.get(session_id) {
            if now - previous < SESSION_TOUCH_INTERVAL_MS {
                return;
            }
        }
        if touches.len() > 512 {
            touches.retain(|_, at| now - *at < SESSION_TOUCH_INTERVAL_MS);
        }
        // Reserve the sentinel before the DB write so concurrent requests for one session
        // cannot all pass the window check; rolled back below if the write fails.
        touches.insert(session_id.to_string(), now);
    }
    if let Err(error) = state.repo.touch_session(session_id) {
        tracing::warn!(error = %error, session_id, "failed to refresh the session last_seen_at");
        let mut touches = state
            .session_touch
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if touches.get(session_id) == Some(&now) {
            touches.remove(session_id);
        }
    }
}

pub fn reset_session_touch_throttle(state: &AdminState) {
    state
        .session_touch
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clear();
}

/* ---------------------------------------------------------------- CSRF */

pub fn normalize_admin_path(url: &str) -> String {
    let without_query = url.split('?').next().unwrap_or(url);
    let without_hash = without_query.split('#').next().unwrap_or(without_query);
    if without_hash.len() > 1 && without_hash.ends_with('/') {
        without_hash.trim_end_matches('/').to_string()
    } else {
        without_hash.to_string()
    }
}

pub fn is_public_admin_route(method: &Method, url: &str) -> bool {
    let normalized = normalize_admin_path(url);
    // Inside a nested Axum router the URI may already be stripped of /admin/api.
    let relative = normalized.strip_prefix("/admin/api").unwrap_or(&normalized);
    matches!(
        (method, relative),
        (&Method::POST, "/login") | (&Method::POST, "/logout") | (&Method::GET, "/session")
    )
}

fn header_first<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|v| v.to_str().ok())
}

fn expected_origin(state: &AdminState, headers: &HeaderMap, info: &RequestInfo) -> String {
    if let Some(public_url) = state.config.public_url.as_deref() {
        if let Ok(url) = url::Url::parse(public_url) {
            let origin = url.origin().ascii_serialization().to_ascii_lowercase();
            if origin != "null" {
                return origin;
            }
        }
    }
    let Some(host) = header_first(headers, "host") else {
        return String::new();
    };
    if host.is_empty() {
        return String::new();
    }
    format!("{}://{}", info.protocol, host.to_ascii_lowercase())
}

pub fn is_cross_site_request(state: &AdminState, headers: &HeaderMap, info: &RequestInfo) -> bool {
    if let Some(site) = header_first(headers, "sec-fetch-site") {
        if site.trim().eq_ignore_ascii_case("cross-site") {
            return true;
        }
    }
    let Some(origin_value) = header_first(headers, "origin") else {
        return false;
    };
    if origin_value.is_empty() {
        return false;
    }
    let Ok(parsed) = url::Url::parse(origin_value) else {
        return true;
    };
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return true;
    }
    parsed.origin().ascii_serialization().to_ascii_lowercase()
        != expected_origin(state, headers, info)
}

/* ---------------------------------------------------------------- middleware */

/** Auth/CSRF/touch guard applied to every matched /admin/api route. */
pub async fn admin_auth_middleware(
    State(state): State<AdminState>,
    mut req: Request,
    next: Next,
) -> Response {
    let method = req.method().clone();
    let url = req
        .extensions()
        .get::<axum::extract::OriginalUri>()
        .map(|o| o.0.path().to_string())
        .unwrap_or_else(|| req.uri().path().to_string());
    let headers = req.headers().clone();
    let fallback = crate::session::request_info_from_headers(&state, &headers);
    let mut info = req
        .extensions()
        .get::<RequestInfo>()
        .cloned()
        .unwrap_or_else(|| fallback.clone());
    if info.protocol.is_empty() {
        info.protocol = fallback.protocol.clone();
    }
    if info.ip.is_none() {
        info.ip = fallback.ip.clone();
    }
    if info.user_agent.is_none() {
        info.user_agent = fallback.user_agent.clone();
    }

    if method == Method::OPTIONS || is_public_admin_route(&method, &url) {
        info.session = None;
        req.extensions_mut().insert(info);
        return next.run(req).await;
    }

    let resolved = resolve_session_headers(&state, &headers);
    let Some(resolved) = resolved else {
        return crate::util::HttpError::new(401, "unauthorized", "Authentication required")
            .into_response();
    };
    info.session = Some(resolved.session.clone());
    if MUTATING_METHODS.contains(&method) && is_cross_site_request(&state, &headers, &info) {
        audit(
            &state,
            "auth.csrf.rejected",
            None,
            Some(&format!(
                "{} {}",
                method.as_str(),
                normalize_admin_path(&url)
            )),
            Some(&info),
            None,
        );
        return crate::util::HttpError::new(
            403,
            "cross_site_request",
            "Cross-site request rejected",
        )
        .into_response();
    }
    touch_session_throttled(&state, &resolved.session.id);
    req.extensions_mut().insert(info);
    next.run(req).await
}

/* ---------------------------------------------------------------- public auth handlers */

fn rate_limited_error(retry_after_ms: i64) -> crate::util::HttpError {
    let seconds = ((retry_after_ms + 999) / 1000).max(1);
    crate::util::HttpError::new(
        429,
        "too_many_attempts",
        format!("Too many failed login attempts. Try again in {seconds}s."),
    )
    .with_retry_after(seconds)
}

fn response_with_cookie(value: Value, cookie: HeaderValue) -> Response {
    let mut response = json_response(value);
    response.headers_mut().append(header::SET_COOKIE, cookie);
    response
}

pub async fn login(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    body: Body,
) -> Result<Response, crate::util::HttpError> {
    let body = read_json_body(body, ADMIN_CREDENTIAL_BODY_LIMIT).await?;
    let ip = info
        .ip
        .clone()
        .filter(|ip| !ip.is_empty())
        .unwrap_or_else(|| "unknown".to_string());

    {
        let now = now_ms();
        let mut login = state.login.lock().unwrap_or_else(|e| e.into_inner());
        prune_attempts(&mut login, now);
    }
    if let Some(limited) = check_login_rate_limit(&state, &ip) {
        return Err(rate_limited_error(limited.retry_after_ms));
    }

    let password = match as_string(body.get("password")) {
        Some(password) => password,
        None => return fail(400, "invalid_request", "password is required"),
    };
    assert_password_length(&password, "password")?;

    if let Some(reservation) = reserve_login_attempt(&state, &ip) {
        return Err(rate_limited_error(reservation.retry_after_ms));
    }
    let verified = crate::seed::verify_dashboard_password_async(&state, &password).await;
    if !verified {
        finish_login_attempt(&state, &ip, true);
        let user_agent = info.user_agent.clone().unwrap_or_else(|| "-".to_string());
        audit(
            &state,
            "auth.login.failed",
            Some(&ip),
            Some(&format!("userAgent={user_agent}")),
            Some(&info),
            None,
        );
        return fail(401, "invalid_password", "Invalid password");
    }
    finish_login_attempt(&state, &ip, false);
    {
        let mut login = state.login.lock().unwrap_or_else(|e| e.into_inner());
        login.attempts.remove(&ip);
    }
    let session = create_session(&state, &info)?;
    let cookie = set_session_cookie_header(&state, &info, &session.id, session.expires_at);
    audit(
        &state,
        "auth.login",
        Some(&session.id),
        None,
        Some(&info),
        Some(&format!("session:{}", session.id)),
    );
    Ok(response_with_cookie(
        json!({ "ok": true, "expiresAt": session.expires_at, "sessionId": session.id }),
        cookie,
    ))
}

pub async fn logout(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, crate::util::HttpError> {
    // Public route with a tiny body cap: oversized anonymous logout is 413.
    let _ = read_json_body(body, ADMIN_LOGOUT_BODY_LIMIT).await?;
    if let Some(resolved) = resolve_session_headers(&state, &headers) {
        let _ = state.repo.delete_session(&resolved.session.id);
        audit(
            &state,
            "auth.logout",
            Some(&resolved.session.id),
            None,
            Some(&info),
            Some(&format!("session:{}", resolved.session.id)),
        );
    }
    let cookie = clear_session_cookie_header(&state, &info);
    Ok(response_with_cookie(json!({ "ok": true }), cookie))
}

pub async fn session_info(
    State(state): State<AdminState>,
    Extension(info): Extension<RequestInfo>,
    headers: HeaderMap,
) -> Result<Response, crate::util::HttpError> {
    let resolved = resolve_session_headers(&state, &headers);
    let base = json!({
        "version": ADMIN_VERSION,
        "uptimeMs": now_ms() - state.started_at,
        "startedAt": state.started_at,
    });
    let mut obj = serde_json::Map::new();
    let _ = &info;
    match resolved {
        None => {
            obj.insert("authenticated".into(), json!(false));
            for (k, v) in base.as_object().cloned().unwrap_or_default() {
                obj.insert(k, v);
            }
        }
        Some(resolved) => {
            touch_session_throttled(&state, &resolved.session.id);
            obj.insert("authenticated".into(), json!(true));
            obj.insert("expiresAt".into(), json!(resolved.session.expires_at));
            obj.insert("sessionId".into(), json!(resolved.session.id));
            for (k, v) in base.as_object().cloned().unwrap_or_default() {
                obj.insert(k, v);
            }
        }
    }
    Ok(json_response(Value::Object(obj)))
}
