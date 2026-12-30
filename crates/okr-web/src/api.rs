//! Admin API client: fetch with credentials, JSON/error envelopes, 401 handling,
//! export downloads and the typed endpoint helpers used by the pages.

use crate::format::format_duration;
use crate::logic::{snapshot_download_filename, BackupParse};
use crate::types::*;
use js_sys::Reflect;
use leptos::prelude::{RwSignal, Set};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;
use web_sys::*;

pub const ADMIN_BASE: &str = "/admin/api";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApiError {
    pub message: String,
    pub status: u16,
    pub code: Option<String>,
}
impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}
impl std::error::Error for ApiError {}
impl ApiError {
    pub fn is_invalid_password(&self) -> bool {
        self.code.as_deref() == Some("invalid_password")
    }
    pub fn status_zero_or_5xx(&self) -> bool {
        self.status == 0 || self.status >= 500
    }
}

thread_local! {
    static UNAUTHORIZED: RefCell<Option<Rc<dyn Fn()>>> = const { RefCell::new(None) };
    static SUSPENDED: Cell<bool> = const { Cell::new(false) };
    static SUSPENDED_SIGNAL: RefCell<Option<RwSignal<bool>>> = const { RefCell::new(None) };
}

pub fn set_unauthorized_handler(handler: Option<Rc<dyn Fn()>>) {
    UNAUTHORIZED.with(|h| *h.borrow_mut() = handler);
}
pub fn suspended_signal() -> RwSignal<bool> {
    SUSPENDED_SIGNAL.with(|cell| {
        if let Some(signal) = *cell.borrow() {
            return signal;
        }
        let signal = RwSignal::new(SUSPENDED.with(|s| s.get()));
        *cell.borrow_mut() = Some(signal);
        signal
    })
}
pub fn set_unauthorized_redirects_suspended(suspended: bool) {
    if SUSPENDED.with(|s| s.get()) == suspended {
        return;
    }
    SUSPENDED.with(|s| s.set(suspended));
    let signal = suspended_signal();
    signal.set(suspended);
}
pub fn is_unauthorized_redirects_suspended() -> bool {
    SUSPENDED.with(|s| s.get())
}
fn redirect_unauthorized() {
    if SUSPENDED.with(|s| s.get()) {
        return;
    }
    UNAUTHORIZED.with(|h| {
        if let Some(handler) = h.borrow().clone() {
            handler();
        }
    });
}

fn payload_error_code(payload: &Value) -> Option<&str> {
    if let Some(inner) = payload
        .get("error")
        .and_then(|e| e.get("code"))
        .and_then(|c| c.as_str())
    {
        return Some(inner);
    }
    payload.get("code").and_then(|c| c.as_str())
}
fn should_redirect_on_unauthorized(status: u16, payload: &Value) -> bool {
    status == 401 && payload_error_code(payload) == Some("unauthorized")
}

fn error_from(payload: &Value, status: u16) -> ApiError {
    if let Some(err) = payload.get("error") {
        if let Some(obj) = err.as_object() {
            let message = obj
                .get("message")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("Request failed ({status})"));
            return ApiError {
                message,
                status,
                code: obj
                    .get("code")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string()),
            };
        }
        if let Some(message) = err.as_str() {
            return ApiError {
                message: message.into(),
                status,
                code: None,
            };
        }
    }
    if let Some(message) = payload.as_str().filter(|s| !s.is_empty()) {
        return ApiError {
            message: message.into(),
            status,
            code: None,
        };
    }
    ApiError {
        message: format!("Request failed with status {status}"),
        status,
        code: None,
    }
}

fn network_error(cause: &JsValue) -> ApiError {
    let message = cause
        .as_string()
        .or_else(|| {
            Reflect::get(cause, &JsValue::from_str("message"))
                .ok()
                .and_then(|v| v.as_string())
        })
        .unwrap_or_else(|| "Network error reaching the gateway".into());
    let message = if message == "Network error reaching the gateway" {
        message
    } else {
        format!("Network error: {message}")
    };
    ApiError {
        message,
        status: 0,
        code: Some("network_error".into()),
    }
}

pub fn extract_error_message(error: &ApiError) -> String {
    error.message.clone()
}

fn encode_query(query: &[(String, String)]) -> String {
    if query.is_empty() {
        return String::new();
    }
    let mut out = String::from("?");
    for (i, (k, v)) in query.iter().enumerate() {
        if i > 0 {
            out.push('&');
        }
        out.push_str(
            &js_sys::encode_uri_component(k)
                .as_string()
                .unwrap_or_default(),
        );
        out.push('=');
        out.push_str(
            &js_sys::encode_uri_component(v)
                .as_string()
                .unwrap_or_default(),
        );
    }
    out
}

pub fn encode_path_id(id: &str) -> String {
    js_sys::encode_uri_component(id)
        .as_string()
        .unwrap_or_else(|| id.to_string())
}

async fn request_value(
    method: &str,
    path: &str,
    body: Option<Value>,
    query: &[(String, String)],
    signal: Option<AbortSignal>,
    redirect_on_401: bool,
    timeout_ms: Option<f64>,
) -> Result<Value, ApiError> {
    let window = web_sys::window().ok_or_else(|| ApiError {
        message: "Network error reaching the gateway".into(),
        status: 0,
        code: Some("network_error".into()),
    })?;
    let url = format!("{ADMIN_BASE}{path}{}", encode_query(query));
    let init = RequestInit::new();
    init.set_method(method);
    init.set_credentials(RequestCredentials::Include);
    let headers = Headers::new().map_err(|e| network_error(&e))?;
    if body.is_none() {
        let _ = headers.set("accept", "application/json");
    } else {
        let _ = headers.set("content-type", "application/json");
    }
    init.set_headers(&headers);
    if let Some(ref b) = body {
        init.set_body(&JsValue::from_str(&b.to_string()));
    }
    let controller = AbortController::new().ok();
    let mut timeout_handle: Option<i32> = None;
    if let Some(ref ctrl) = controller {
        if signal.is_some() {
            init.set_signal(signal.as_ref());
        } else {
            init.set_signal(Some(&ctrl.signal()));
            if let Some(ms) = timeout_ms {
                let c = ctrl.clone();
                let cb = Closure::once_into_js(move || {
                    c.abort();
                });
                if let Ok(func) = cb.dyn_into::<js_sys::Function>() {
                    timeout_handle = window
                        .set_timeout_with_callback_and_timeout_and_arguments_0(&func, ms as i32)
                        .ok();
                }
            }
        }
    }
    let req = Request::new_with_str_and_init(&url, &init).map_err(|e| network_error(&e))?;
    let result = JsFuture::from(window.fetch_with_request(&req)).await;
    if let Some(handle) = timeout_handle {
        window.clear_timeout_with_handle(handle);
    }
    let response: Response = match result {
        Ok(v) => v.dyn_into::<Response>().map_err(|e| network_error(&e))?,
        Err(e) => return Err(network_error(&e)),
    };
    let status = response.status();
    let text = JsFuture::from(response.text().map_err(|e| network_error(&e))?)
        .await
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_default();
    let payload: Value = if text.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text.clone()))
    };
    if status == 401 && redirect_on_401 && should_redirect_on_unauthorized(status, &payload) {
        redirect_unauthorized();
    }
    if !(200..300).contains(&status) {
        return Err(error_from(&payload, status));
    }
    Ok(payload)
}

async fn get_json<T: DeserializeOwned>(
    path: &str,
    query: &[(String, String)],
    signal: Option<AbortSignal>,
) -> Result<T, ApiError> {
    let v = request_value("GET", path, None, query, signal, true, None).await?;
    serde_json::from_value(v).map_err(|e| ApiError {
        message: format!("Unexpected response from gateway: {e}"),
        status: 0,
        code: None,
    })
}
async fn send_json<T: DeserializeOwned>(
    method: &str,
    path: &str,
    body: Option<Value>,
    query: &[(String, String)],
) -> Result<T, ApiError> {
    let v = request_value(method, path, body, query, None, true, None).await?;
    serde_json::from_value(v).map_err(|e| ApiError {
        message: format!("Unexpected response from gateway: {e}"),
        status: 0,
        code: None,
    })
}
async fn post_json<T: DeserializeOwned>(path: &str, body: Value) -> Result<T, ApiError> {
    send_json("POST", path, Some(body), &[]).await
}

fn qs(pairs: &[(&str, String)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.clone()))
        .collect()
}

/* -------------------------------------------------------------------- auth */

pub async fn login(password: &str) -> Result<LoginResponse, ApiError> {
    let v = request_value(
        "POST",
        "/login",
        Some(serde_json::json!({ "password": password })),
        &[],
        None,
        false,
        None,
    )
    .await?;
    serde_json::from_value(v).map_err(|e| ApiError {
        message: format!("Unexpected response from gateway: {e}"),
        status: 0,
        code: None,
    })
}
pub async fn logout() -> Result<Value, ApiError> {
    request_value("POST", "/logout", None, &[], None, false, Some(8_000.0)).await
}
pub async fn session() -> Result<SessionResponse, ApiError> {
    let v = request_value("GET", "/session", None, &[], None, false, Some(8_000.0)).await?;
    serde_json::from_value(v).map_err(|e| ApiError {
        message: format!("Unexpected response from gateway: {e}"),
        status: 0,
        code: None,
    })
}
// Resource-backed reads accept an AbortSignal from the resource loader.
pub async fn session_signal(signal: Option<AbortSignal>) -> Result<SessionResponse, ApiError> {
    let v = request_value("GET", "/session", None, &[], signal, false, None).await?;
    serde_json::from_value(v).map_err(|e| ApiError {
        message: format!("Unexpected response from gateway: {e}"),
        status: 0,
        code: None,
    })
}
pub async fn bootstrap(signal: Option<AbortSignal>) -> Result<Bootstrap, ApiError> {
    get_json("/bootstrap", &[], signal).await
}
pub async fn stats(window: &str, signal: Option<AbortSignal>) -> Result<StatsResponse, ApiError> {
    get_json("/stats", &qs(&[("window", window.to_string())]), signal).await
}
pub async fn activity(limit: u32, signal: Option<AbortSignal>) -> Result<Value, ApiError> {
    request_value(
        "GET",
        "/activity",
        None,
        &qs(&[("limit", limit.to_string())]),
        signal,
        true,
        None,
    )
    .await
}
pub async fn diagnostics(
    signal: Option<AbortSignal>,
) -> Result<Option<DiagnosticsResponse>, ApiError> {
    let v = match request_value("GET", "/diagnostics", None, &[], signal, true, None).await {
        Ok(v) => v,
        Err(e) if e.status == 404 => return Ok(None),
        Err(e) => return Err(e),
    };
    Ok(parse_diagnostics(&v))
}
fn parse_diagnostics(payload: &Value) -> Option<DiagnosticsResponse> {
    let root = payload.as_object()?;
    let scheduler = root.get("scheduler")?.as_object()?;
    let storage = root.get("storage")?.as_object()?;
    let raw_checks = root.get("checks")?.as_array()?;
    let num = |m: &serde_json::Map<String, Value>, k: &str| {
        m.get(k).and_then(|v| v.as_f64()).filter(|v| v.is_finite())
    };
    let mut checks = Vec::new();
    for entry in raw_checks {
        let Some(c) = entry.as_object() else {
            continue;
        };
        let Some(id) = c.get("id").and_then(|v| v.as_str()) else {
            continue;
        };
        let Some(detail) = c.get("detail").and_then(|v| v.as_str()) else {
            continue;
        };
        let status = match c.get("status").and_then(|v| v.as_str()) {
            Some("ok") => "ok",
            Some("fail") => "fail",
            _ => "warn",
        };
        checks.push(DiagnosticCheck {
            id: id.into(),
            status: status.into(),
            detail: detail.into(),
        });
    }
    Some(DiagnosticsResponse {
        scheduler: DiagnosticsScheduler {
            running: scheduler
                .get("running")
                .and_then(|v| v.as_bool())
                .unwrap_or(false),
            last_sync_at: num(scheduler, "lastSyncAt"),
            last_sync_error: scheduler
                .get("lastSyncError")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            next_sync_in_ms: num(scheduler, "nextSyncInMs"),
            last_recovery_at: num(scheduler, "lastRecoveryAt"),
            last_backup_at: num(scheduler, "lastBackupAt"),
            last_backup_error: scheduler
                .get("lastBackupError")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
        },
        storage: DiagnosticsStorage {
            db_path: storage
                .get("dbPath")
                .and_then(|v| v.as_str())
                .unwrap_or("—")
                .to_string(),
            wal_size_bytes: num(storage, "walSizeBytes"),
            db_size_bytes: num(storage, "dbSizeBytes"),
            busy_timeout_ms: num(storage, "busyTimeoutMs"),
            log_rows: num(storage, "logRows"),
            attempt_rows: num(storage, "attemptRows"),
            session_rows: num(storage, "sessionRows"),
            oldest_log_ts: num(storage, "oldestLogTs"),
        },
        checks,
    })
}

/* --------------------------------------------------------------- providers */

pub async fn providers_list(signal: Option<AbortSignal>) -> Result<Value, ApiError> {
    request_value("GET", "/providers", None, &[], signal, true, None).await
}
pub async fn provider_create(input: Value) -> Result<Value, ApiError> {
    post_json("/providers", input).await
}
pub async fn provider_update(id: &str, patch: Value) -> Result<Value, ApiError> {
    send_json(
        "PATCH",
        &format!("/providers/{}", encode_path_id(id)),
        Some(patch),
        &[],
    )
    .await
}
pub async fn provider_remove(id: &str) -> Result<Value, ApiError> {
    send_json(
        "DELETE",
        &format!("/providers/{}", encode_path_id(id)),
        None,
        &[],
    )
    .await
}
pub async fn provider_test(id: &str) -> Result<TestResult, ApiError> {
    send_json(
        "POST",
        &format!("/providers/{}/test", encode_path_id(id)),
        None,
        &[],
    )
    .await
}
pub async fn provider_test_model(id: &str, model: &str) -> Result<Value, ApiError> {
    post_json(
        &format!("/providers/{}/test-model", encode_path_id(id)),
        serde_json::json!({ "model": model }),
    )
    .await
}
pub async fn provider_test_draft(input: Value) -> Result<TestResult, ApiError> {
    post_json("/providers/test", input).await
}
pub async fn provider_sync_models(id: &str) -> Result<SyncResult, ApiError> {
    send_json(
        "POST",
        &format!("/providers/{}/sync-models", encode_path_id(id)),
        None,
        &[],
    )
    .await
}

/* ------------------------------------------------------------------ models */

pub async fn models_list(signal: Option<AbortSignal>) -> Result<Value, ApiError> {
    request_value("GET", "/models", None, &[], signal, true, None).await
}
pub async fn model_create(input: Value) -> Result<Value, ApiError> {
    post_json("/models", input).await
}
pub async fn model_update(id: &str, patch: Value) -> Result<Value, ApiError> {
    send_json(
        "PATCH",
        &format!("/models/{}", encode_path_id(id)),
        Some(patch),
        &[],
    )
    .await
}
pub async fn model_remove(id: &str) -> Result<Value, ApiError> {
    send_json(
        "DELETE",
        &format!("/models/{}", encode_path_id(id)),
        None,
        &[],
    )
    .await
}
pub async fn models_bulk(action: &str, ids: Vec<String>) -> Result<Value, ApiError> {
    post_json(
        "/models/bulk",
        serde_json::json!({ "action": action, "ids": ids }),
    )
    .await
}
pub async fn models_sync(provider_id: Option<&str>) -> Result<SyncResult, ApiError> {
    let body = match provider_id {
        Some(id) if !id.is_empty() => serde_json::json!({ "providerId": id }),
        _ => serde_json::json!({}),
    };
    post_json("/models/sync", body).await
}

/* -------------------------------------------------------------------- keys */

pub async fn keys_list(signal: Option<AbortSignal>) -> Result<Value, ApiError> {
    request_value("GET", "/keys", None, &[], signal, true, None).await
}
pub async fn key_create(body: Value) -> Result<Value, ApiError> {
    post_json("/keys", body).await
}
pub async fn key_update(id: &str, patch: Value) -> Result<Value, ApiError> {
    send_json(
        "PATCH",
        &format!("/keys/{}", encode_path_id(id)),
        Some(patch),
        &[],
    )
    .await
}
pub async fn key_revoke(id: &str) -> Result<Value, ApiError> {
    send_json(
        "POST",
        &format!("/keys/{}/revoke", encode_path_id(id)),
        None,
        &[],
    )
    .await
}
pub async fn key_rotate(id: &str) -> Result<Value, ApiError> {
    send_json(
        "POST",
        &format!("/keys/{}/rotate", encode_path_id(id)),
        None,
        &[],
    )
    .await
}
pub async fn key_remove(id: &str) -> Result<Value, ApiError> {
    send_json(
        "DELETE",
        &format!("/keys/{}", encode_path_id(id)),
        None,
        &[],
    )
    .await
}

/* -------------------------------------------------------------------- logs */

pub async fn logs_list(
    query: &[(String, String)],
    signal: Option<AbortSignal>,
) -> Result<LogListResponse, ApiError> {
    get_json("/logs", query, signal).await
}
pub async fn log_get(id: &str, signal: Option<AbortSignal>) -> Result<LogDetailResponse, ApiError> {
    get_json(&format!("/logs/{}", encode_path_id(id)), &[], signal).await
}
pub async fn logs_clear() -> Result<Value, ApiError> {
    send_json("DELETE", "/logs", None, &[]).await
}
pub async fn logs_prune(days: u32) -> Result<Value, ApiError> {
    post_json("/logs/prune", serde_json::json!({ "days": days })).await
}

pub fn event_stream_url() -> String {
    format!("{ADMIN_BASE}/events")
}

async fn fetch_export(path: &str, init: RequestInit) -> Result<Response, ApiError> {
    let window = web_sys::window().ok_or_else(|| ApiError {
        message: "Network error reaching the gateway".into(),
        status: 0,
        code: Some("network_error".into()),
    })?;
    let url = format!("{ADMIN_BASE}{path}");
    let req = Request::new_with_str_and_init(&url, &init).map_err(|e| network_error(&e))?;
    let response: Response = JsFuture::from(window.fetch_with_request(&req))
        .await
        .map_err(|e| network_error(&e))?
        .dyn_into::<Response>()
        .map_err(|e| network_error(&e))?;
    if response.status() == 401 {
        let mut payload = Value::Null;
        {
            if let Ok(clone) = Response::clone(&response) {
                if let Ok(json) = JsFuture::from(clone.json().map_err(|e| network_error(&e))?).await
                {
                    if let Some(text) = js_sys::JSON::stringify(&json)
                        .ok()
                        .and_then(|v| v.as_string())
                    {
                        payload = serde_json::from_str(&text).unwrap_or(Value::Null);
                    }
                }
            }
        }
        if should_redirect_on_unauthorized(401, &payload) {
            redirect_unauthorized();
        }
    }
    Ok(response)
}

fn export_init(method: &str, accept: &str, body: Option<&str>) -> RequestInit {
    let init = RequestInit::new();
    init.set_method(method);
    init.set_credentials(RequestCredentials::Include);
    let headers = Headers::new().ok();
    if let Some(h) = headers {
        let _ = h.set("accept", accept);
        if body.is_some() {
            let _ = h.set("content-type", "application/json");
        }
        init.set_headers(&h);
    }
    if let Some(body) = body {
        init.set_body(&JsValue::from_str(body));
    }
    init
}

fn response_header(response: &Response, name: &str) -> Option<String> {
    response.headers().get(name).ok().flatten()
}

pub fn filename_from_disposition(header: Option<&str>, fallback: &str) -> String {
    if let Some(header) = header {
        if let Ok(re) = regex::Regex::new(r#"(?i)filename\*?=(?:UTF-8'')?"?([^";]+)"?"#) {
            if let Some(caps) = re.captures(header) {
                if let Some(candidate) = caps.get(1) {
                    let candidate = candidate.as_str().trim();
                    if !candidate.is_empty() {
                        return js_sys::decode_uri_component(candidate)
                            .ok()
                            .and_then(|v| v.as_string())
                            .unwrap_or_else(|| candidate.to_string());
                    }
                }
            }
        }
    }
    fallback.to_string()
}

pub async fn logs_export(
    format: &str,
    query: &[(String, String)],
) -> Result<(bool, String), ApiError> {
    let mut q = query.to_vec();
    q.push(("format".into(), format.into()));
    let accept = if format == "csv" {
        "text/csv"
    } else {
        "application/json"
    };
    let init = export_init("GET", accept, None);
    let response = fetch_export(&format!("/logs/export{}", encode_query(&q)), init).await?;
    if !response.ok() {
        let text = JsFuture::from(response.text().map_err(|e| network_error(&e))?)
            .await
            .ok()
            .and_then(|v| v.as_string())
            .unwrap_or_default();
        let payload = serde_json::from_str(&text).unwrap_or(Value::String(text));
        return Err(error_from(&payload, response.status()));
    }
    let filename = filename_from_disposition(
        response_header(&response, "content-disposition").as_deref(),
        &format!("opencode-router-logs.{format}"),
    );
    let truncated = response_header(&response, "x-export-truncated").as_deref() == Some("true");
    let blob: Blob = JsFuture::from(response.blob().map_err(|e| network_error(&e))?)
        .await
        .map_err(|e| network_error(&e))?
        .dyn_into()
        .map_err(|e| network_error(&e))?;
    download_blob(&blob, &filename);
    Ok((truncated, filename))
}

pub fn download_blob(blob: &Blob, filename: &str) {
    let Some(window) = web_sys::window() else {
        return;
    };
    let Some(document) = window.document() else {
        return;
    };
    let Ok(url) = Url::create_object_url_with_blob(blob) else {
        return;
    };
    let Ok(element) = document.create_element("a") else {
        return;
    };
    let Ok(link) = element.dyn_into::<HtmlAnchorElement>() else {
        return;
    };
    link.set_href(&url);
    link.set_download(filename);
    link.set_rel("noopener");
    if let Some(body) = document.body() {
        let _ = body.append_child(&link);
        link.click();
        let _ = body.remove_child(&link);
    }
    let url_clone = url.clone();
    let cb = Closure::once_into_js(move || {
        let _ = Url::revoke_object_url(&url_clone);
    });
    if let Ok(func) = cb.dyn_into::<js_sys::Function>() {
        let _ = window.set_timeout_with_callback_and_timeout_and_arguments_0(&func, 4_000);
    }
}

pub fn download_text(text: &str, filename: &str) {
    let parts = js_sys::Array::new();
    parts.push(&JsValue::from_str(text));
    if let Ok(blob) = Blob::new_with_str_sequence(&parts) {
        download_blob(&blob, filename);
    }
}

/* ---------------------------------------------------------------- settings */

pub async fn settings_get(signal: Option<AbortSignal>) -> Result<SettingsResponse, ApiError> {
    get_json("/settings", &[], signal).await
}
pub async fn settings_patch(values: Value) -> Result<SettingsPatchResponse, ApiError> {
    send_json("PATCH", "/settings", Some(values), &[]).await
}
pub async fn settings_password(current: &str, next: &str) -> Result<Value, ApiError> {
    post_json(
        "/settings/password",
        serde_json::json!({ "currentPassword": current, "newPassword": next }),
    )
    .await
}
pub async fn settings_revoke_sessions() -> Result<Value, ApiError> {
    send_json("DELETE", "/settings/sessions", None, &[]).await
}
pub async fn settings_revoke_session(id: &str) -> Result<Value, ApiError> {
    send_json(
        "DELETE",
        &format!("/settings/sessions/{}", encode_path_id(id)),
        None,
        &[],
    )
    .await
}
pub async fn settings_rotate_secret() -> Result<RotateSecretResponse, ApiError> {
    send_json("POST", "/settings/rotate-secret", None, &[]).await
}
pub async fn audit_list(
    query: &[(String, String)],
    signal: Option<AbortSignal>,
) -> Result<AuditListResponse, ApiError> {
    get_json("/audit", query, signal).await
}
pub async fn audit_export(
    format: &str,
    query: &[(String, String)],
) -> Result<(bool, String), ApiError> {
    let mut q = query.to_vec();
    q.push(("format".into(), format.into()));
    let init = export_init(
        "GET",
        if format == "csv" {
            "text/csv"
        } else {
            "application/json"
        },
        None,
    );
    let response = fetch_export(&format!("/audit/export{}", encode_query(&q)), init).await?;
    if !response.ok() {
        let text = JsFuture::from(response.text().map_err(|e| network_error(&e))?)
            .await
            .ok()
            .and_then(|v| v.as_string())
            .unwrap_or_default();
        let payload = serde_json::from_str(&text).unwrap_or(Value::String(text));
        return Err(error_from(&payload, response.status()));
    }
    let filename = filename_from_disposition(
        response_header(&response, "content-disposition").as_deref(),
        &format!("opencode-router-audit.{format}"),
    );
    let truncated = response_header(&response, "x-export-truncated").as_deref() == Some("true");
    let blob: Blob = JsFuture::from(response.blob().map_err(|e| network_error(&e))?)
        .await
        .map_err(|e| network_error(&e))?
        .dyn_into()
        .map_err(|e| network_error(&e))?;
    download_blob(&blob, &filename);
    Ok((truncated, filename))
}
pub async fn settings_export_snapshot(
    password: &str,
    encrypt: bool,
) -> Result<(Value, String), ApiError> {
    let body = serde_json::json!({ "password": password, "encrypt": encrypt }).to_string();
    let init = export_init("POST", "application/json", Some(&body));
    let response = fetch_export("/settings/export", init).await?;
    let status = response.status();
    let text = JsFuture::from(response.text().map_err(|e| network_error(&e))?)
        .await
        .ok()
        .and_then(|v| v.as_string())
        .unwrap_or_default();
    let payload = if text.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    if !response.ok() {
        return Err(error_from(&payload, status));
    }
    let filename = filename_from_disposition(
        response_header(&response, "content-disposition").as_deref(),
        "",
    );
    Ok((payload, filename))
}
pub async fn settings_import_snapshot(
    password: &str,
    data: &Value,
) -> Result<SettingsImportResult, ApiError> {
    send_json(
        "POST",
        "/settings/import",
        Some(serde_json::json!({ "password": password, "data": data })),
        &[],
    )
    .await
}
pub async fn settings_test_alert() -> Result<Value, ApiError> {
    send_json("POST", "/alerts/test", None, &[]).await
}

/* ------------------------------------------------------- text convenience */

pub fn snapshot_filename_from(header: Option<&str>, snapshot: &Value, now: f64) -> String {
    snapshot_download_filename(header, snapshot, now)
}
pub fn backup_parse(value: &Value) -> Result<BackupParse, String> {
    crate::logic::parse_backup(value)
}
pub fn format_latency(ms: Option<f64>) -> String {
    format_duration(ms)
}
