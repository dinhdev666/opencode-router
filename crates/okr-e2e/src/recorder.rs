//! Recording upstream (mirrors the TS `startRecordingUpstream`): captures the exact
//! requests the gateway forwards and serves a configurable response, including chunked,
//! gzip, partial, delayed and oversized bodies for cap/abort assertions.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderName, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::Router;
use bytes::Bytes;
use serde::Serialize;
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::http::{gzip_stored, Res};

#[derive(Debug, Clone, Default)]
pub struct RecorderResponse {
    pub status: Option<u16>,
    pub body: Option<String>,
    pub content_type: Option<String>,
    pub headers: Vec<(String, String)>,
    pub delay_ms: Option<u64>,
    pub gzip: bool,
    pub chunked: bool,
    pub write_delay_ms: Option<u64>,
    pub partial: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedCall {
    pub method: String,
    pub url: String,
    pub path: String,
    pub headers: BTreeMap<String, String>,
    pub body: String,
    pub user_agent: String,
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordedWrite {
    pub bytes_written: usize,
    pub finished: bool,
    pub aborted: bool,
}

#[derive(Default)]
struct RecorderState {
    calls: Vec<RecordedCall>,
    response: RecorderResponse,
    last_write: RecordedWrite,
}

pub struct Recorder {
    pub port: u16,
    pub base: String,
    inner: Arc<Mutex<RecorderState>>,
    shutdown: Mutex<Option<oneshot::Sender<()>>>,
    join: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl Recorder {
    pub fn reset(&self) {
        let mut state = self.inner.lock().unwrap();
        state.calls.clear();
        state.response = RecorderResponse::default();
    }
    pub fn configure(&self, next: RecorderResponse) {
        self.inner.lock().unwrap().response = next;
    }
    pub fn calls(&self) -> Vec<RecordedCall> {
        self.inner.lock().unwrap().calls.clone()
    }
    pub fn calls_for(&self, marker: &str) -> Vec<RecordedCall> {
        self.calls()
            .into_iter()
            .filter(|call| call.user_agent == marker)
            .collect()
    }
    pub fn calls_by_path(&self, path: &str) -> Vec<RecordedCall> {
        self.calls()
            .into_iter()
            .filter(|call| call.path == path)
            .collect()
    }
    pub fn last_write(&self) -> RecordedWrite {
        self.inner.lock().unwrap().last_write
    }
    pub async fn shutdown(&self) {
        if let Some(tx) = self.shutdown.lock().unwrap().take() {
            let _ = tx.send(());
        }
        let join = { self.join.lock().unwrap().take() };
        if let Some(join) = join {
            let _ = join.await;
        }
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        if let Some(tx) = self.shutdown.lock().unwrap().take() {
            let _ = tx.send(());
        }
    }
}

/// The payload the sync path recognizes as a catalog.
pub fn recorded_models() -> Value {
    json!({
        "object": "list",
        "data": [{
            "id": "recorded/model-one",
            "name": "Recorded One",
            "context_length": 4096,
            "max_output_tokens": 1024,
            "capabilities": {"tools": false, "input": ["text"], "output": ["text"], "temperature": true},
            "reasoning": {"supported": false, "efforts": [], "default_effort": null}
        }]
    })
}

pub async fn start_recorder() -> Res<Recorder> {
    let inner = Arc::new(Mutex::new(RecorderState::default()));
    let app = Router::new()
        .fallback(any(handle))
        .with_state(inner.clone());
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    let (tx, rx) = oneshot::channel::<()>();
    let join = tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async {
                let _ = rx.await;
            })
            .await;
    });
    Ok(Recorder {
        port,
        base: format!("http://127.0.0.1:{port}/v1"),
        inner,
        shutdown: Mutex::new(Some(tx)),
        join: Mutex::new(Some(join)),
    })
}

struct WriteState {
    shared: Arc<Mutex<RecorderState>>,
    data: Vec<u8>,
    offset: usize,
    chunk: usize,
    delay_ms: u64,
    first_sent: bool,
    finished: bool,
}

impl Drop for WriteState {
    fn drop(&mut self) {
        if !self.finished {
            if let Ok(mut state) = self.shared.lock() {
                if !state.last_write.finished {
                    state.last_write.aborted = true;
                }
            }
        }
    }
}

async fn handle(State(inner): State<Arc<Mutex<RecorderState>>>, req: Request) -> Response {
    let (parts, body) = req.into_parts();
    let body_bytes = axum::body::to_bytes(body, usize::MAX)
        .await
        .unwrap_or_default();
    let raw_url = parts
        .uri
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());
    let path = parts.uri.path().to_string();

    if path == "/__recorder" {
        let state = inner.lock().unwrap();
        let payload = json!({
            "calls": state.calls,
            "lastWrite": state.last_write,
        });
        return json_response(200, &payload);
    }
    if path == "/__recorder/reset" {
        let mut state = inner.lock().unwrap();
        state.calls.clear();
        state.response = RecorderResponse::default();
        return json_response(200, &json!({"ok": true}));
    }

    let mut headers: BTreeMap<String, String> = BTreeMap::new();
    for (name, value) in parts.headers.iter() {
        let text = value.to_str().unwrap_or("").to_string();
        let key = name.as_str().to_string();
        headers
            .entry(key)
            .and_modify(|existing| {
                existing.push_str(", ");
                existing.push_str(&text);
            })
            .or_insert(text);
    }
    let user_agent = headers.get("user-agent").cloned().unwrap_or_default();
    let call = RecordedCall {
        method: parts.method.as_str().to_string(),
        url: raw_url.clone(),
        path: path.clone(),
        headers,
        body: String::from_utf8_lossy(&body_bytes).into_owned(),
        user_agent,
    };
    let (response_cfg, status, encoded) = {
        let mut state = inner.lock().unwrap();
        state.calls.push(call);
        let cfg = state.response.clone();
        drop(state);
        let default_payload = {
            let mut value = json!({
                "receivedUrl": raw_url,
                "receivedMethod": parts.method.as_str(),
            });
            if path.ends_with("/models") {
                value["object"] = json!("list");
                value["data"] = recorded_models()["data"].clone();
            }
            value.to_string()
        };
        let payload = cfg.body.clone().unwrap_or(default_payload);
        let raw_bytes = payload.into_bytes();
        let encoded = if cfg.gzip {
            gzip_stored(&raw_bytes)
        } else {
            raw_bytes
        };
        (cfg.clone(), cfg.status.unwrap_or(200), encoded)
    };
    if let Some(delay) = response_cfg.delay_ms {
        if delay > 0 {
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
    }
    inner.lock().unwrap().last_write = RecordedWrite::default();

    let mut builder =
        Response::builder().status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK));
    let content_type = response_cfg
        .content_type
        .clone()
        .unwrap_or_else(|| "application/json".to_string());
    builder = builder.header(header::CONTENT_TYPE, content_type);
    if response_cfg.gzip {
        builder = builder
            .header(header::CONTENT_ENCODING, "gzip")
            .header(header::VARY, "accept-encoding");
    }
    if !response_cfg.chunked {
        builder = builder.header(header::CONTENT_LENGTH, encoded.len().to_string());
    }
    for (name, value) in &response_cfg.headers {
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.to_lowercase().as_bytes()),
            HeaderValue::from_str(value),
        ) {
            builder = builder.header(name, value);
        }
    }

    if response_cfg.partial {
        let state = WriteState {
            shared: inner.clone(),
            data: encoded,
            offset: 0,
            chunk: 64 * 1024,
            delay_ms: 0,
            first_sent: false,
            finished: false,
        };
        let stream = futures_util::stream::unfold(state, |mut st| async move {
            if !st.first_sent {
                st.first_sent = true;
                let half = (st.data.len() / 2).max(1);
                let chunk = Bytes::copy_from_slice(&st.data[..half]);
                if let Ok(mut shared) = st.shared.lock() {
                    shared.last_write.bytes_written = half;
                }
                return Some((Ok::<Bytes, std::io::Error>(chunk), st));
            }
            futures_util::future::pending::<()>().await;
            None
        });
        return builder
            .body(Body::from_stream(stream))
            .expect("partial response");
    }

    if response_cfg.chunked {
        let state = WriteState {
            shared: inner.clone(),
            data: encoded,
            offset: 0,
            chunk: 64 * 1024,
            delay_ms: response_cfg.write_delay_ms.unwrap_or(0),
            first_sent: false,
            finished: false,
        };
        let stream = futures_util::stream::unfold(state, |mut st| async move {
            if st.offset >= st.data.len() {
                st.finished = true;
                if let Ok(mut shared) = st.shared.lock() {
                    shared.last_write.finished = true;
                }
                return None;
            }
            let end = (st.offset + st.chunk).min(st.data.len());
            let chunk = Bytes::copy_from_slice(&st.data[st.offset..end]);
            st.offset = end;
            if let Ok(mut shared) = st.shared.lock() {
                shared.last_write.bytes_written += chunk.len();
            }
            if st.delay_ms > 0 {
                tokio::time::sleep(Duration::from_millis(st.delay_ms)).await;
            }
            Some((Ok::<Bytes, std::io::Error>(chunk), st))
        });
        return builder
            .body(Body::from_stream(stream))
            .expect("chunked response");
    }

    {
        let mut state = inner.lock().unwrap();
        state.last_write = RecordedWrite {
            bytes_written: encoded.len(),
            finished: true,
            aborted: false,
        };
    }
    builder
        .body(Body::from(encoded))
        .expect("buffered response")
}

fn json_response(status: u16, payload: &Value) -> Response {
    let body = serde_json::to_vec(payload).unwrap_or_default();
    Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, body.len().to_string())
        .body(Body::from(body))
        .expect("recorder json response")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_recorder_response_is_empty() {
        let response = RecorderResponse::default();
        assert!(response.status.is_none());
        assert!(!response.gzip);
        assert!(!response.chunked);
        assert!(!response.partial);
        assert!(response.body.is_none());
    }

    #[test]
    fn recorded_models_has_one_syncable_model() {
        let models = recorded_models();
        assert_eq!(models["object"], "list");
        assert_eq!(models["data"].as_array().unwrap().len(), 1);
        assert_eq!(models["data"][0]["id"], "recorded/model-one");
    }
}
