use axum::body::{to_bytes, Body};
use axum::extract::State as AxumState;
use axum::response::Response;
use axum::Router;
use http::{HeaderMap, Method, Request, StatusCode};
use okr_core::config::{AppConfig, TrustProxySetting};
use okr_core::types::*;
use okr_db::{ApiKeyLimitsInput, ModelUpsert, NewProvider, Repo};
use okr_gateway::proxy::{proxy_route_for, run_proxy_task, IncomingProxyRequest};
use okr_gateway::router::gateway_router;
use okr_gateway::state::{
    ClientIp, GatewayAlerts, GatewayEvents, GatewayMetrics, GatewayRequestState, GatewayState,
    ProviderEvent, RequestEndEvent, RequestStartEvent,
};
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tower::ServiceExt;

#[derive(Clone)]
struct MockState {
    requests: Arc<Mutex<Vec<Recorded>>>,
    responses: Arc<Mutex<VecDeque<MockResponse>>>,
}

#[derive(Clone, Debug)]
struct Recorded {
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

#[derive(Clone)]
struct MockResponse {
    status: u16,
    content_type: String,
    body: Vec<u8>,
    headers: Vec<(String, String)>,
    chunks: Option<Vec<(Vec<u8>, u64)>>,
}

impl MockResponse {
    fn json(value: Value) -> Self {
        Self {
            status: 200,
            content_type: "application/json".into(),
            body: serde_json::to_vec(&value).unwrap(),
            headers: Vec::new(),
            chunks: None,
        }
    }
    fn status(mut self, status: u16) -> Self {
        self.status = status;
        self
    }
    fn content_type(mut self, content_type: &str) -> Self {
        self.content_type = content_type.into();
        self
    }
    fn body(mut self, body: impl Into<Vec<u8>>) -> Self {
        self.body = body.into();
        self
    }
    fn header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
    fn chunks(mut self, chunks: Vec<(&str, u64)>) -> Self {
        self.chunks = Some(
            chunks
                .into_iter()
                .map(|(text, delay)| (text.as_bytes().to_vec(), delay))
                .collect(),
        );
        self
    }
}

struct MockServer {
    base: String,
    state: MockState,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl MockServer {
    async fn start() -> Self {
        let state = MockState {
            requests: Arc::new(Mutex::new(Vec::new())),
            responses: Arc::new(Mutex::new(VecDeque::new())),
        };
        let app = Router::new()
            .fallback(mock_handler)
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self {
            base: format!("http://{addr}/v1"),
            state,
            handle,
        }
    }
    fn enqueue(&self, response: MockResponse) {
        self.state.responses.lock().unwrap().push_back(response);
    }
    fn requests(&self) -> Vec<Recorded> {
        self.state.requests.lock().unwrap().clone()
    }
    fn clear(&self) {
        self.state.requests.lock().unwrap().clear();
    }
}

async fn mock_handler(AxumState(state): AxumState<MockState>, request: Request<Body>) -> Response {
    let (parts, body) = request.into_parts();
    let bytes = to_bytes(body, usize::MAX)
        .await
        .unwrap_or_default()
        .to_vec();
    let mut headers = HashMap::new();
    for (name, value) in parts.headers.iter() {
        if let Ok(text) = value.to_str() {
            headers.insert(name.as_str().to_ascii_lowercase(), text.to_string());
        }
    }
    state.requests.lock().unwrap().push(Recorded {
        path: parts.uri.path().to_string(),
        headers,
        body: bytes,
    });
    let response = state.responses.lock().unwrap().pop_front().unwrap_or_else(|| {
        MockResponse::json(serde_json::json!({"id":"ok","usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}))
    });
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(response.status).unwrap())
        .header("content-type", response.content_type);
    for (name, value) in &response.headers {
        builder = builder.header(name, value);
    }
    let body = match response.chunks {
        None => Body::from(response.body),
        Some(chunks) => {
            let stream =
                futures_util::stream::unfold(VecDeque::from(chunks), |mut queue| async move {
                    let (bytes, delay) = queue.pop_front()?;
                    if delay > 0 {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                    }
                    Some((
                        Ok::<_, std::io::Error>(axum::body::Bytes::from(bytes)),
                        queue,
                    ))
                });
            Body::from_stream(stream)
        }
    };
    builder.body(body).unwrap()
}

fn config_with(body_limit: u64) -> AppConfig {
    AppConfig {
        host: "127.0.0.1".into(),
        port: 0,
        data_dir: String::new(),
        db_path: String::new(),
        log_level: "error".into(),
        body_limit,
        default_dashboard_password: "123456".into(),
        secret: String::new(),
        session_ttl_ms: 0,
        web_dist_dir: String::new(),
        public_url: None,
        trust_proxy: TrustProxySetting::Bool(false),
        provider_allow_private_hosts: true,
        gateway_cors_origins: Vec::new(),
        metrics_token: None,
    }
}

fn seed_provider(repo: &Repo, id: &str, base_url: &str, priority: i64) {
    let mut provider = NewProvider::new(id, base_url, "sk-provider-secret");
    provider.id = Some(id.to_string());
    provider.enabled = Some(true);
    provider.priority = Some(priority);
    repo.create_provider(&provider).unwrap();
}

fn seed_provider_config(
    repo: &Repo,
    id: &str,
    base_url: &str,
    priority: i64,
    weight: i64,
    max_concurrency: i64,
) {
    let mut provider = NewProvider::new(id, base_url, "sk-provider-secret");
    provider.id = Some(id.to_string());
    provider.enabled = Some(true);
    provider.priority = Some(priority);
    provider.weight = Some(weight);
    provider.max_concurrency = Some(max_concurrency);
    repo.create_provider(&provider).unwrap();
}

#[derive(Default)]
struct TestMetrics {
    requests: AtomicUsize,
    cache_hits: AtomicUsize,
}

impl GatewayMetrics for TestMetrics {
    fn record_request(&self, _log: &RequestLogRow) {
        self.requests.fetch_add(1, Ordering::SeqCst);
    }
    fn record_cache_hit(&self) {
        self.cache_hits.fetch_add(1, Ordering::SeqCst);
    }
}

#[derive(Default)]
struct TestAlerts {
    events: Mutex<Vec<String>>,
}

impl GatewayAlerts for TestAlerts {
    fn key_quota_exhausted(
        &self,
        key_id: &str,
        key_name: &str,
        period: &str,
        retry_after_seconds: i64,
    ) {
        self.events.lock().unwrap().push(format!(
            "quota:{key_id}:{key_name}:{period}:{retry_after_seconds}"
        ));
    }
    fn key_rate_limited(&self, key_id: &str, key_name: &str, retry_after_seconds: i64) {
        self.events.lock().unwrap().push(format!(
            "rate_limited:{key_id}:{key_name}:{retry_after_seconds}"
        ));
    }
    fn provider_rate_limited(&self, provider_id: &str, provider_name: &str, status: i64) {
        self.events.lock().unwrap().push(format!(
            "provider_rate:{provider_id}:{provider_name}:{status}"
        ));
    }
}

fn seed_model_with_reasoning(
    repo: &Repo,
    id: &str,
    provider_id: Option<&str>,
    reasoning: ModelReasoning,
) {
    let mut model = ModelUpsert::new(id);
    model.name = Some("Model One".into());
    model.provider_id = Some(provider_id.map(|s| s.to_string()));
    model.enabled = Some(true);
    model.reasoning = Some(reasoning);
    model.capabilities = Some(ModelCapabilities::default());
    repo.upsert_model(&model, None).unwrap();
}

fn seed_model(repo: &Repo, id: &str, provider_id: Option<&str>) {
    seed_model_with_reasoning(repo, id, provider_id, ModelReasoning::default());
}

fn seed_key(repo: &Repo, limits: &ApiKeyLimitsInput) -> String {
    repo.create_api_key("test-key", limits).unwrap().plaintext
}

fn make_state(repo: &Repo, config: AppConfig) -> GatewayState {
    GatewayState::new(config, Arc::new(repo.clone()))
}

async fn call(
    router: &Router,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let request = builder
        .body(body.map(Body::from).unwrap_or_else(Body::empty))
        .unwrap();
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap()
        .to_vec();
    (status, headers, bytes)
}

async fn call_with_ip(
    router: &Router,
    ip: &str,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
    body: Option<Vec<u8>>,
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let mut request = builder
        .body(body.map(Body::from).unwrap_or_else(Body::empty))
        .unwrap();
    request.extensions_mut().insert(ClientIp(ip.to_string()));
    let response = router.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap()
        .to_vec();
    (status, headers, bytes)
}

async fn wait_for_logs(repo: &Repo, count: usize) {
    for _ in 0..300 {
        let rows = repo.list_logs(&okr_db::LogQuery::default()).unwrap().rows;
        if rows.len() >= count {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {count} log rows");
}

fn logs(repo: &Repo) -> Vec<RequestLogRow> {
    repo.list_logs(&okr_db::LogQuery::default()).unwrap().rows
}

fn json_body(bytes: &[u8]) -> Value {
    serde_json::from_slice(bytes).unwrap_or(Value::Null)
}

#[tokio::test]
async fn auth_rejections_and_single_log_row() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let state = make_state(&repo, config_with(1024 * 1024));
    let router = gateway_router(state);
    let payload = br#"{"model":"test/model","messages":[]}"#.to_vec();

    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[],
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "no_api_key_configured");
    assert_eq!(body["error"]["type"], "authentication_error");
    wait_for_logs(&repo, 1).await;

    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[],
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json_body(&body)["error"]["code"], "missing_api_key");
    assert!(headers.contains_key("x-opencode-router-request-id"));
    assert!(headers.contains_key("content-security-policy"));
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[
            ("authorization", "Basic abc"),
            ("content-type", "application/json"),
        ],
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json_body(&body)["error"]["code"], "missing_api_key");
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", "Bearer okr-nope")],
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json_body(&body)["error"]["code"], "invalid_api_key");
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("x-api-key", &key), ("content-type", "application/json")],
        Some(payload.clone()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    wait_for_logs(&repo, 4).await;
    let rows = logs(&repo);
    assert_eq!(rows.len(), 5);
    assert_eq!(rows.iter().filter(|r| r.ok).count(), 1);
    assert_eq!(
        rows.iter().find(|r| r.ok).unwrap().key_name.as_deref(),
        Some("test-key")
    );
}

#[tokio::test]
async fn models_routes_shapes_and_allowlist() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/allowed", Some("p1"));
    seed_model(&repo, "test/hidden", Some("p1"));
    let mut disabled = ModelUpsert::new("test/disabled");
    disabled.enabled = Some(false);
    repo.upsert_model(&disabled, None).unwrap();
    let key = seed_key(
        &repo,
        &ApiKeyLimitsInput {
            allowed_models: Some(vec!["test/allowed".into()]),
            ..Default::default()
        },
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let bearer = format!("Bearer {key}");
    let auth = [("authorization", bearer.as_str())];

    let (status, headers, body) = call(&router, Method::GET, "/v1/models", &auth, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.contains_key("x-opencode-router-request-id"));
    let body = json_body(&body);
    assert_eq!(body["object"], "list");
    let ids: Vec<&str> = body["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec!["test/allowed"]);
    let model = &body["data"][0];
    assert_eq!(model["object"], "model");
    assert_eq!(model["owned_by"], "opencode-router");
    assert_eq!(model["status"], "active");
    assert_eq!(model["reasoning"]["supported"], false);

    let (status, _, body) = call(
        &router,
        Method::GET,
        "/v1/models",
        &[
            ("authorization", bearer.as_str()),
            ("anthropic-version", "2023-06-01"),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let body = json_body(&body);
    assert_eq!(body["data"][0]["type"], "model");
    assert_eq!(body["first_id"], "test/allowed");
    assert_eq!(body["last_id"], "test/allowed");
    assert_eq!(body["has_more"], false);
    assert_eq!(body["has_next_page"], false);
    assert!(body["data"][0]["created_at"]
        .as_str()
        .unwrap()
        .ends_with('Z'));

    let (status, _, body) =
        call(&router, Method::GET, "/v1/models/test/allowed", &auth, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_body(&body)["id"], "test/allowed");
    // Percent-encoded slash is decoded before lookup and logging (Fastify parity).
    let (status, _, body) = call(
        &router,
        Method::GET,
        "/v1/models/test%2Fallowed",
        &auth,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_body(&body)["id"], "test/allowed");
    wait_for_logs(&repo, 4).await;
    assert!(
        logs(&repo)
            .iter()
            .any(|r| r.model.as_deref() == Some("test/allowed") && r.ok),
        "decoded model id must be logged"
    );
    let (status, _, body) = call(&router, Method::GET, "/v1/models/test/hidden", &auth, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json_body(&body)["error"]["code"], "model_not_found");
    let (status, _, body) =
        call(&router, Method::GET, "/v1/models/test/missing", &auth, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json_body(&body)["error"]["code"], "model_not_found");
    let (status, headers, body) = call(&router, Method::HEAD, "/v1/models", &auth, None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.is_empty());
    assert!(headers.get("content-length").is_some());

    wait_for_logs(&repo, 7).await;
    let rows = logs(&repo);
    assert_eq!(rows.len(), 7);
    assert!(rows.iter().all(|r| r.surface == Surface::Chat));
    assert_eq!(rows.iter().filter(|r| r.ok).count(), 5);
    let (status, _, body) = call(&router, Method::GET, "/v1/models", &[], None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json_body(&body)["error"]["code"], "missing_api_key");
    wait_for_logs(&repo, 8).await;
}

#[tokio::test]
async fn buffered_passthrough_strips_metadata_and_accounts_usage() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    mock.enqueue(
        MockResponse::json(serde_json::json!({
            "id": "chatcmpl-1",
            "x_opencode": {"internal": true},
            "choices": [],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15}
        }))
        .header("x-request-id", "up-123")
        .header("x-ratelimit-remaining", "9"),
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let raw = b"{ \"model\": \"test/model\", \"messages\": [{\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"hi\"},{\"type\":\"image_url\",\"image_url\":{\"url\":\"data:image/png;base64,AAAA\"}}]}], \"extra\": \"keep\" }".to_vec();
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[
            ("authorization", &format!("Bearer {key}")),
            ("content-type", "application/json"),
        ],
        Some(raw.clone()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    let requests = mock.requests();
    assert_eq!(requests.len(), 1);
    let upstream = &requests[0];
    assert_eq!(upstream.path, "/v1/chat/completions");
    assert_eq!(
        upstream.body, raw,
        "unchanged body must be forwarded byte-for-byte"
    );
    assert_eq!(
        upstream.headers.get("authorization").map(String::as_str),
        Some("Bearer sk-provider-secret")
    );
    assert_eq!(
        upstream.headers.get("x-api-key").map(String::as_str),
        Some("sk-provider-secret")
    );
    assert_eq!(
        upstream.headers.get("user-agent").map(String::as_str),
        Some("opencode-router/1.0")
    );
    assert_eq!(
        upstream.headers.get("accept").map(String::as_str),
        Some("application/json")
    );
    let resp = json_body(&body);
    assert!(resp.get("x_opencode").is_none());
    assert_eq!(resp["id"], "chatcmpl-1");
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "p1");
    assert_eq!(headers.get("x-opencode-router-name").unwrap(), "p1");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "1");
    assert!(headers.get("x-opencode-router-request-id").is_some());
    assert_eq!(headers.get("x-ratelimit-remaining").unwrap(), "9");
    assert!(headers.get("x-content-type-options").is_some());
    wait_for_logs(&repo, 1).await;
    let rows = logs(&repo);
    let row = &rows[0];
    assert!(row.ok);
    assert_eq!(row.status, 200);
    assert_eq!(row.surface, Surface::Chat);
    assert_eq!(row.model.as_deref(), Some("test/model"));
    assert_eq!(row.provider_id.as_deref(), Some("p1"));
    assert_eq!(row.input_tokens, 10);
    assert_eq!(row.output_tokens, 5);
    assert_eq!(row.total_tokens, 15);
    assert_eq!(row.attempts, 1);
    assert_eq!(row.upstream_request_id.as_deref(), Some("up-123"));
    assert!(row.ttfb_ms.is_some());
    assert!(repo.list_attempts(&row.id).unwrap().is_empty());
}

#[tokio::test]
async fn streaming_sse_rewrites_frames_and_logs_usage() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let frames = concat!(
        "data: {\"id\":\"1\",\"choices\":[],\"x_opencode\":{\"x\":1}}\n\n",
        "data: {\"id\":\"2\",\"choices\":[],\"usage\":{\"prompt_tokens\":4,\"completion_tokens\":2,\"total_tokens\":6}}\n\n",
        "data: [DONE]\n\n"
    );
    mock.enqueue(
        MockResponse::json(Value::Null)
            .status(200)
            .content_type("text/event-stream")
            .body(frames.as_bytes().to_vec())
            .header("x-request-id", "stream-1"),
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[
            ("authorization", &format!("Bearer {key}")),
            ("content-type", "application/json"),
        ],
        Some(br#"{"model":"test/model","stream":true,"messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert!(headers
        .get("content-type")
        .unwrap()
        .to_str()
        .unwrap()
        .starts_with("text/event-stream"));
    assert_eq!(headers.get("cache-control").unwrap(), "no-cache");
    assert_eq!(headers.get("x-routing"), None);
    assert_eq!(headers.get("x-accel-buffering").unwrap(), "no");
    let text = String::from_utf8(body).unwrap();
    assert!(!text.contains("x_opencode"), "text={text}");
    assert!(text.contains("data: {\"id\":\"2\""));
    assert!(text.contains("data: [DONE]\n\n"));
    let requests = mock.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].headers.get("accept").map(String::as_str),
        Some("text/event-stream")
    );
    let forwarded: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(forwarded["stream_options"]["include_usage"], true);
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert!(row.ok);
    assert!(row.stream);
    assert_eq!(row.status, 200);
    assert_eq!(row.input_tokens, 4);
    assert_eq!(row.output_tokens, 2);
    assert_eq!(row.total_tokens, 6);
    assert_eq!(row.upstream_request_id.as_deref(), Some("stream-1"));
    assert_eq!(row.attempts, 1);
}

#[tokio::test]
async fn failover_and_rate_limit_aggregation() {
    let mock_a = MockServer::start().await;
    let mock_b = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "pa", &mock_a.base, 0);
    seed_provider(&repo, "pb", &mock_b.base, 1);
    seed_model(&repo, "test/model", Some("pa"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    mock_a.enqueue(
        MockResponse::json(serde_json::json!({"error":{"message":"rate limited","type":"rate_limit_error","code":"slow_down"}}))
            .status(429)
            .header("retry-after", "2"),
    );
    mock_b.enqueue(MockResponse::json(serde_json::json!({"id":"ok","usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}})));
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "pb");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "2");
    assert_eq!(mock_a.requests().len(), 1);
    assert_eq!(mock_b.requests().len(), 1);
    wait_for_logs(&repo, 1).await;
    let rows = logs(&repo);
    let row = &rows[0];
    assert!(row.ok);
    assert_eq!(row.provider_id.as_deref(), Some("pb"));
    assert_eq!(row.attempts, 2);
    let attempts = repo.list_attempts(&row.id).unwrap();
    assert_eq!(
        attempts.len(),
        2,
        "failed attempt + failover success timeline row"
    );
    assert!(attempts
        .iter()
        .any(|a| a.provider_id == "pa" && !a.ok && a.status == Some(429)));
    assert!(attempts.iter().any(|a| a.provider_id == "pb" && a.ok));
    let pa = repo.get_provider("pa").unwrap().unwrap();
    assert!(pa.cooldown_until.unwrap() > now_ms());
    assert_eq!(pa.status, ProviderStatus::Cooldown);

    let repo2 = Repo::open_in_memory().unwrap();
    let mock_c = MockServer::start().await;
    let mock_d = MockServer::start().await;
    seed_provider(&repo2, "pc", &mock_c.base, 0);
    seed_provider(&repo2, "pd", &mock_d.base, 1);
    seed_model(&repo2, "test/model", Some("pc"));
    let key2 = seed_key(&repo2, &ApiKeyLimitsInput::default());
    mock_c.enqueue(
        MockResponse::json(
            serde_json::json!({"error":{"message":"limited c","type":"rate_limit_error"}}),
        )
        .status(429),
    );
    mock_d.enqueue(
        MockResponse::json(
            serde_json::json!({"error":{"message":"limited d","type":"rate_limit_error"}}),
        )
        .status(429),
    );
    let router2 = gateway_router(make_state(&repo2, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router2,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key2}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "all_providers_rate_limited");
    assert_eq!(body["error"]["type"], "rate_limit_error");
    assert!(headers.get("retry-after").is_some());
    assert!(headers.get("x-opencode-router-cooldown-until").is_some());
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "pd");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "2");
    wait_for_logs(&repo2, 1).await;
    let row = &logs(&repo2)[0];
    assert!(!row.ok);
    assert_eq!(row.status, 429);
    assert_eq!(
        row.error_code.as_deref(),
        Some("all_providers_rate_limited")
    );
    assert_eq!(row.provider_id.as_deref(), Some("pd"));
    assert_eq!(row.attempts, 2);
}

#[tokio::test]
async fn fatal_client_error_is_not_retried_and_redirects_are_refused() {
    let mock_a = MockServer::start().await;
    let mock_b = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "pa", &mock_a.base, 0);
    seed_provider(&repo, "pb", &mock_b.base, 1);
    seed_model(&repo, "test/model", Some("pa"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    mock_a.enqueue(
        MockResponse::json(serde_json::json!({"error":{"message":"bad input","type":"invalid_request_error","code":"bad_input"}}))
            .status(400),
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let body = json_body(&body);
    assert_eq!(body["error"]["message"], "bad input");
    assert_eq!(body["error"]["code"], "bad_input");
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "pa");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "1");
    assert!(mock_b.requests().is_empty());
    let pa = repo.get_provider("pa").unwrap().unwrap();
    assert!(pa.cooldown_until.map(|_| false).unwrap_or(true));
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert!(!row.ok);
    assert_eq!(row.status, 400);
    assert_eq!(row.error_code.as_deref(), Some("bad_input"));
    assert_eq!(row.provider_id.as_deref(), Some("pa"));

    let mock_r = MockServer::start().await;
    let repo_r = Repo::open_in_memory().unwrap();
    seed_provider(&repo_r, "pr", &mock_r.base, 0);
    seed_model(&repo_r, "test/model", Some("pr"));
    let key_r = seed_key(&repo_r, &ApiKeyLimitsInput::default());
    mock_r.enqueue(
        MockResponse::json(serde_json::json!({}))
            .status(302)
            .header("location", "http://evil.example/steal"),
    );
    let router_r = gateway_router(make_state(&repo_r, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router_r,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key_r}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "upstream_redirect");
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "pr");
    assert_eq!(mock_r.requests().len(), 1);
    wait_for_logs(&repo_r, 1).await;
    let row = &logs(&repo_r)[0];
    assert_eq!(row.error_code.as_deref(), Some("upstream_redirect"));
    assert_eq!(row.status, 502);
}

#[tokio::test]
async fn buffered_response_cap_and_error_body_prefix() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    repo.set_setting("upstream_response_max_bytes", "1024")
        .unwrap();
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let big = vec![b'a'; 4096];
    mock.enqueue(MockResponse::json(Value::Null).body(big));
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "upstream_response_too_large");
    assert!(body["error"]["message"].as_str().unwrap().contains("1024"));
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "1");
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert!(!row.ok);
    assert_eq!(row.status, 502);
    assert_eq!(
        row.error_code.as_deref(),
        Some("upstream_response_too_large")
    );
    let attempts = repo.list_attempts(&row.id).unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].status, Some(502));
    let provider = repo.get_provider("p1").unwrap().unwrap();
    assert!(
        provider.cooldown_until.is_none(),
        "operator cap must not cool the provider"
    );

    let mock_err = MockServer::start().await;
    let repo_err = Repo::open_in_memory().unwrap();
    seed_provider(&repo_err, "pe", &mock_err.base, 0);
    seed_model(&repo_err, "test/model", Some("pe"));
    let key_err = seed_key(&repo_err, &ApiKeyLimitsInput::default());
    let mut err_body = br#"{"error":{"message":"prefix-kept","type":"invalid_request_error","code":"prefix_code"}}"#.to_vec();
    err_body.extend(vec![b' '; 400_000]);
    mock_err.enqueue(MockResponse::json(Value::Null).status(400).body(err_body));
    let router_err = gateway_router(make_state(&repo_err, config_with(1024 * 1024)));
    let (status, _, body) = call(
        &router_err,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key_err}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let body = json_body(&body);
    assert_eq!(body["error"]["message"], "prefix-kept");
    assert_eq!(body["error"]["code"], "prefix_code");
    wait_for_logs(&repo_err, 1).await;
}

#[tokio::test]
async fn validation_routes_and_body_limit() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let auth = format!("Bearer {key}");
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let headers = [
        ("authorization", auth.as_str()),
        ("content-type", "application/json"),
    ];

    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(b"{bad".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json_body(&body)["error"]["message"],
        "Request body is not valid JSON."
    );
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(b"[]".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json_body(&body)["error"]["message"],
        "Request body must be a JSON object."
    );
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json_body(&body)["error"]["message"],
        "Request body is required."
    );
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json_body(&body)["error"]["code"], "model_required");
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"test/model","stream":"yes"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json_body(&body)["error"]["code"], "invalid_stream");
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/completions",
        &headers,
        Some(br#"{"model":"test/model","stream_options":true}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json_body(&body)["error"]["code"], "invalid_stream_options");
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"nope"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json_body(&body)["error"]["code"], "model_not_found");
    let (status, response_headers, body) =
        call(&router, Method::GET, "/v1/responses", &headers, None).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(response_headers.get("allow").unwrap(), "POST");
    assert_eq!(json_body(&body)["error"]["code"], "method_not_allowed");
    let (status, response_headers, body) = call(
        &router,
        Method::POST,
        "/v1/does-not-exist?secret=1",
        &headers,
        Some(b"{}".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "unknown_endpoint");
    assert_eq!(
        body["error"]["message"],
        "Unknown endpoint: POST /v1/does-not-exist"
    );
    assert!(response_headers
        .get("x-opencode-router-request-id")
        .is_some());
    assert_eq!(
        mock.requests().len(),
        0,
        "validation failures never reach upstream"
    );
    wait_for_logs(&repo, 9).await;
    let rows = logs(&repo);
    assert_eq!(rows.len(), 9);
    assert_eq!(rows.iter().filter(|r| r.attempts == 0).count(), 9);

    let repo_small = Repo::open_in_memory().unwrap();
    seed_provider(&repo_small, "p1", &mock.base, 0);
    seed_model(&repo_small, "test/model", Some("p1"));
    let key_small = seed_key(&repo_small, &ApiKeyLimitsInput::default());
    let router_small = gateway_router(make_state(&repo_small, config_with(32)));
    let big = br#"{"model":"test/model","messages":[],"padding":"012345678901234567890123456789"}"#
        .to_vec();
    let (status, _, body) = call(
        &router_small,
        Method::POST,
        "/v1/chat/completions",
        &[
            ("authorization", &format!("Bearer {key_small}")),
            ("content-type", "application/json"),
        ],
        Some(big),
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "payload_too_large");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("BODY_LIMIT"));
    wait_for_logs(&repo_small, 1).await;
    assert_eq!(logs(&repo_small)[0].status, 413);
}

#[tokio::test]
async fn provider_availability_and_model_allowlist_errors() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let bearer = format!("Bearer {key}");
    let headers = [("authorization", bearer.as_str())];
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"m"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json_body(&body)["error"]["code"], "no_provider_configured");
    seed_provider(&repo, "p1", &mock.base, 0);
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"m"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json_body(&body)["error"]["code"], "no_models_configured");
    seed_model(&repo, "test/model", Some("p1"));
    let restricted = seed_key(
        &repo,
        &ApiKeyLimitsInput {
            allowed_models: Some(vec!["other/model".into()]),
            ..Default::default()
        },
    );
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {restricted}"))],
        Some(br#"{"model":"test/model"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "model_not_allowed");
    assert_eq!(body["error"]["type"], "permission_error");
    assert_eq!(mock.requests().len(), 0);
    wait_for_logs(&repo, 3).await;
}

#[tokio::test]
async fn key_rate_limit_and_quota_rejections_are_logged() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(
        &repo,
        &ApiKeyLimitsInput {
            rate_limit_rpm: Some(1),
            ..Default::default()
        },
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let bearer = format!("Bearer {key}");
    let headers = [("authorization", bearer.as_str())];
    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"test/model"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, response_headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"test/model"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "rate_limit_exceeded");
    assert!(response_headers.get("retry-after").is_some());
    wait_for_logs(&repo, 2).await;
    let rows = logs(&repo);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows.iter().filter(|r| r.ok).count(), 1);
    assert_eq!(
        rows.iter()
            .filter(|r| r.error_code.as_deref() == Some("rate_limit_exceeded"))
            .count(),
        1
    );
    assert_eq!(mock.requests().len(), 1);

    let repo_q = Repo::open_in_memory().unwrap();
    seed_provider(&repo_q, "p1", &mock.base, 0);
    seed_model(&repo_q, "test/model", Some("p1"));
    let key_q = seed_key(
        &repo_q,
        &ApiKeyLimitsInput {
            daily_request_limit: Some(1),
            ..Default::default()
        },
    );
    let router_q = gateway_router(make_state(&repo_q, config_with(1024 * 1024)));
    let bearer_q = format!("Bearer {key_q}");
    let headers_q = [("authorization", bearer_q.as_str())];
    let (status, _, _) = call(
        &router_q,
        Method::POST,
        "/v1/chat/completions",
        &headers_q,
        Some(br#"{"model":"test/model"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    wait_for_logs(&repo_q, 1).await;
    let (status, response_headers, body) = call(
        &router_q,
        Method::POST,
        "/v1/chat/completions",
        &headers_q,
        Some(br#"{"model":"test/model"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    let body = json_body(&body);
    assert_eq!(body["error"]["code"], "quota_exceeded");
    assert!(body["error"]["message"]
        .as_str()
        .unwrap()
        .contains("daily request quota"));
    assert!(response_headers.get("retry-after").is_some());
    wait_for_logs(&repo_q, 2).await;
    assert_eq!(logs(&repo_q).len(), 2);
}

#[tokio::test]
async fn reasoning_normalization_and_compat_retry() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model_with_reasoning(
        &repo,
        "test/model",
        Some("p1"),
        ModelReasoning {
            supported: true,
            efforts: vec!["low".into(), "high".into()],
            default_effort: Some("high".into()),
        },
    );
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let bearer = format!("Bearer {key}");
    let headers = [
        ("authorization", bearer.as_str()),
        ("content-type", "application/json"),
    ];

    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"test/model","reasoning_effort":"bogus","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let requests = mock.requests();
    let forwarded: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(forwarded["reasoning_effort"], "high");
    assert_eq!(forwarded["model"], "test/model");

    mock.clear();
    mock.enqueue(
        MockResponse::json(serde_json::json!({"error":{"message":"'prompt_cache_key' is not supported","type":"invalid_request_error","code":"unsupported_parameter"}}))
            .status(400),
    );
    mock.enqueue(MockResponse::json(serde_json::json!({"id":"ok","usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}})));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"test/model","prompt_cache_key":"abc","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "2");
    let requests = mock.requests();
    assert_eq!(requests.len(), 2);
    let first: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert_eq!(first["prompt_cache_key"], "abc");
    let second: Value = serde_json::from_slice(&requests[1].body).unwrap();
    assert!(second.get("prompt_cache_key").is_none());
    let provider = repo.get_provider("p1").unwrap().unwrap();
    assert!(
        provider.cooldown_until.is_none(),
        "compat retry must not cool the provider"
    );
    wait_for_logs(&repo, 2).await;
    let rows = logs(&repo);
    let compat = rows.iter().find(|r| r.attempts == 2).unwrap();
    assert!(compat.ok);
    assert_eq!(compat.status, 200);
    assert_eq!(repo.list_attempts(&compat.id).unwrap().len(), 2);
}

#[tokio::test]
async fn cors_preflight_and_response_headers() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let mut config = config_with(1024 * 1024);
    config.gateway_cors_origins = vec!["https://app.example.com".into()];
    let router = gateway_router(make_state(&repo, config));
    let (status, headers, body) = call(
        &router,
        Method::OPTIONS,
        "/v1/chat/completions",
        &[
            ("origin", "https://app.example.com"),
            ("access-control-request-method", "POST"),
            (
                "access-control-request-headers",
                "authorization, content-type, x-stainless-lang",
            ),
        ],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        headers.get("access-control-allow-origin").unwrap(),
        "https://app.example.com"
    );
    assert_eq!(
        headers.get("access-control-allow-methods").unwrap(),
        "GET, HEAD, POST, OPTIONS"
    );
    assert_eq!(
        headers.get("access-control-allow-headers").unwrap(),
        "authorization, content-type, x-stainless-lang"
    );
    assert_eq!(headers.get("access-control-max-age").unwrap(), "600");
    assert!(headers.get("x-opencode-router-request-id").is_none());
    assert!(body.is_empty());
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(logs(&repo).is_empty());
    mock.enqueue(MockResponse::json(serde_json::json!({"id":"ok"})));
    let (status, headers, _) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[
            ("origin", "https://app.example.com"),
            ("authorization", &format!("Bearer {key}")),
            ("content-type", "application/json"),
        ],
        Some(br#"{"model":"test/model"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get("access-control-allow-origin").unwrap(),
        "https://app.example.com"
    );
    assert_eq!(headers.get("vary").unwrap(), "Origin");
    assert!(headers
        .get("access-control-expose-headers")
        .unwrap()
        .to_str()
        .unwrap()
        .contains("retry-after"));
    assert!(headers.get("x-content-type-options").is_some());
    let (status, headers, _) = call(
        &router,
        Method::OPTIONS,
        "/v1/chat/completions",
        &[("origin", "https://evil.example")],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(headers.get("access-control-allow-origin").is_none());
    wait_for_logs(&repo, 2).await;
}

#[tokio::test]
async fn events_pair_per_request() {
    #[derive(Default)]
    struct Recorder {
        starts: Mutex<Vec<String>>,
        ends: Mutex<Vec<String>>,
        providers: Mutex<Vec<String>>,
    }
    impl GatewayEvents for Recorder {
        fn emit_request_start(&self, event: RequestStartEvent) {
            self.starts.lock().unwrap().push(event.id);
        }
        fn emit_request_end(&self, event: RequestEndEvent) {
            self.ends.lock().unwrap().push(event.log.id);
        }
        fn emit_provider(&self, event: ProviderEvent) {
            self.providers.lock().unwrap().push(format!(
                "{}:{}",
                event.provider_id,
                event.state.as_str()
            ));
        }
    }
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let recorder = Arc::new(Recorder::default());
    let state = make_state(&repo, config_with(1024 * 1024)).with_events(recorder.clone());
    let router = gateway_router(state);
    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model"}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    wait_for_logs(&repo, 1).await;
    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[],
        Some(br#"{}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    wait_for_logs(&repo, 2).await;
    assert_eq!(recorder.starts.lock().unwrap().len(), 2);
    assert_eq!(recorder.ends.lock().unwrap().len(), 2);
    let starts = recorder.starts.lock().unwrap().clone();
    let ends = recorder.ends.lock().unwrap().clone();
    assert_eq!(starts, ends);
    let providers = recorder.providers.lock().unwrap().clone();
    assert_eq!(providers, vec!["p1:ok"]);
}
#[tokio::test]
async fn stream_negotiation_mismatches_are_retryable_502s() {
    // Buffered client, streaming upstream -> upstream_unexpected_stream.
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    mock.enqueue(
        MockResponse::json(Value::Null)
            .content_type("text/event-stream")
            .body(b"data: {}\n\n".to_vec()),
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(
        json_body(&body)["error"]["code"],
        "upstream_unexpected_stream"
    );
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "1");
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert_eq!(
        row.error_code.as_deref(),
        Some("upstream_unexpected_stream")
    );
    let p = repo.get_provider("p1").unwrap().unwrap();
    assert!(
        p.cooldown_until.is_some(),
        "body-shape failure cools the provider"
    );

    // Streaming client, JSON upstream -> upstream_not_streaming.
    let mock2 = MockServer::start().await;
    let repo2 = Repo::open_in_memory().unwrap();
    seed_provider(&repo2, "p1", &mock2.base, 0);
    seed_model(&repo2, "test/model", Some("p1"));
    let key2 = seed_key(&repo2, &ApiKeyLimitsInput::default());
    mock2.enqueue(MockResponse::json(serde_json::json!({"id":"json"})));
    let router2 = gateway_router(make_state(&repo2, config_with(1024 * 1024)));
    let (status, _, body) = call(
        &router2,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key2}"))],
        Some(br#"{"model":"test/model","stream":true}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(json_body(&body)["error"]["code"], "upstream_not_streaming");
    wait_for_logs(&repo2, 1).await;
    assert_eq!(
        logs(&repo2)[0].error_code.as_deref(),
        Some("upstream_not_streaming")
    );

    // Streaming client, empty SSE stream -> retryable upstream_not_streaming.
    let mock3 = MockServer::start().await;
    let repo3 = Repo::open_in_memory().unwrap();
    seed_provider(&repo3, "p1", &mock3.base, 0);
    seed_model(&repo3, "test/model", Some("p1"));
    let key3 = seed_key(&repo3, &ApiKeyLimitsInput::default());
    mock3.enqueue(
        MockResponse::json(Value::Null)
            .content_type("text/event-stream")
            .body(Vec::new()),
    );
    let router3 = gateway_router(make_state(&repo3, config_with(1024 * 1024)));
    let (status, _, body) = call(
        &router3,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key3}"))],
        Some(br#"{"model":"test/model","stream":true}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(json_body(&body)["error"]["code"], "upstream_not_streaming");
    wait_for_logs(&repo3, 1).await;
    let row = &logs(&repo3)[0];
    assert_eq!(row.status, 502);
    assert_eq!(row.error_code.as_deref(), Some("upstream_not_streaming"));
    assert_eq!(row.attempts, 1);
}

#[tokio::test]
async fn stream_idle_timeout_fails_over_and_logs() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    repo.set_setting("stream_idle_timeout_ms", "1000").unwrap();
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    mock.enqueue(
        MockResponse::json(Value::Null)
            .content_type("text/event-stream")
            .chunks(vec![("data: {\"late\":true}\n\n", 1600)]),
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let started = std::time::Instant::now();
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model","stream":true}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::GATEWAY_TIMEOUT,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert!(
        started.elapsed() < Duration::from_millis(1500),
        "idle timeout must fire near 1s"
    );
    assert_eq!(json_body(&body)["error"]["code"], "upstream_timeout");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "1");
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert!(!row.ok);
    assert_eq!(row.status, 504);
    assert_eq!(row.error_code.as_deref(), Some("upstream_timeout"));
    assert!(row.stream);
    let attempts = repo.list_attempts(&row.id).unwrap();
    assert_eq!(attempts.len(), 1);
    assert_eq!(attempts[0].status, None);
    let provider = repo.get_provider("p1").unwrap().unwrap();
    assert!(provider.cooldown_until.is_some());
}

#[tokio::test]
async fn embeddings_and_count_tokens_surfaces() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let bearer = format!("Bearer {key}");
    let headers = [
        ("authorization", bearer.as_str()),
        ("content-type", "application/json"),
    ];

    // Embeddings: buffered pass-through, stray stream field forwarded, usage maps prompt->input.
    mock.enqueue(MockResponse::json(
        serde_json::json!({"object":"list","data":[],"usage":{"prompt_tokens":7,"total_tokens":7}}),
    ));
    let raw = br#"{"model":"test/model","input":"hello","stream":true}"#.to_vec();
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/embeddings",
        &headers,
        Some(raw.clone()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    let requests = mock.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/v1/embeddings");
    assert_eq!(
        requests[0].body, raw,
        "embeddings body is forwarded byte-for-byte"
    );
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert_eq!(row.surface, Surface::Embeddings);
    assert_eq!(row.input_tokens, 7);
    assert_eq!(row.output_tokens, 0);
    assert_eq!(row.total_tokens, 7);
    assert!(!row.stream);
    assert!(row.ok);

    // Messages count_tokens: removes stream, no generation usage, anthropic-version defaulted.
    mock.clear();
    mock.enqueue(MockResponse::json(serde_json::json!({"input_tokens":5})));
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/messages/count_tokens",
        &headers,
        Some(br#"{"model":"test/model","stream":true,"messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    let requests = mock.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/v1/messages/count_tokens");
    let forwarded: Value = serde_json::from_slice(&requests[0].body).unwrap();
    assert!(forwarded.get("stream").is_none());
    assert_eq!(
        requests[0]
            .headers
            .get("anthropic-version")
            .map(String::as_str),
        Some("2023-06-01")
    );
    wait_for_logs(&repo, 2).await;
    let row = logs(&repo)
        .into_iter()
        .find(|r| r.surface == Surface::Messages)
        .unwrap();
    assert_eq!(row.input_tokens, 0);
    assert_eq!(row.output_tokens, 0);
    assert_eq!(row.total_tokens, 0);
    assert!(row.ok);
}
#[tokio::test]
async fn gzip_upstream_body_is_decoded() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let original = br#"{"id":"gz","object":"chat.completion","choices":[]}"#;
    let gz: Vec<u8> = vec![
        31, 139, 8, 0, 0, 0, 0, 0, 0, 255, 171, 86, 202, 76, 81, 178, 82, 74, 175, 82, 210, 81,
        202, 79, 202, 74, 77, 46, 1, 242, 146, 51, 18, 75, 244, 146, 243, 115, 11, 114, 82, 75, 50,
        243, 243, 128, 82, 201, 25, 249, 153, 201, 169, 197, 74, 86, 209, 177, 181, 0, 1, 4, 217,
        55, 51, 0, 0, 0,
    ];
    mock.enqueue(
        MockResponse::json(Value::Null)
            .status(200)
            .body(gz)
            .header("content-encoding", "gzip")
            .header("vary", "accept-encoding"),
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[
            ("authorization", &format!("Bearer {key}")),
            ("content-type", "application/json"),
        ],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(body, original, "gzip upstream body must be served decoded");
    assert!(headers.get("content-encoding").is_none());
    assert_eq!(
        headers.get("content-length").unwrap(),
        original.len().to_string().as_str()
    );
    assert!(
        headers.get("vary").is_none(),
        "vary is not in the relayed header allowlist"
    );
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert!(row.ok);
    assert_eq!(row.status, 200);
}

#[tokio::test]
async fn retry_after_is_clamped_to_one_hour() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    repo.set_setting("provider_cooldown_ms", "1000").unwrap();
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    mock.enqueue(
        MockResponse::json(
            serde_json::json!({"error":{"message":"limited","type":"rate_limit_error"}}),
        )
        .status(429)
        .header("retry-after", "31536000"),
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        json_body(&body)["error"]["code"],
        "all_providers_rate_limited"
    );
    assert_eq!(headers.get("retry-after").unwrap(), "3600");
    assert!(headers.get("x-opencode-router-cooldown-until").is_some());
    let provider = repo.get_provider("p1").unwrap().unwrap();
    let remaining = provider.cooldown_until.unwrap() - now_ms();
    assert!(remaining > 3_500_000, "cooldown={remaining}ms not ~1h");
    assert!(
        remaining <= 3_600_000 + 5_000,
        "cooldown={remaining}ms exceeds cap"
    );
}

#[tokio::test]
async fn round_robin_logs_both_providers() {
    let mock_a = MockServer::start().await;
    let mock_b = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "primary", &mock_a.base, 0);
    seed_provider(&repo, "secondary", &mock_b.base, 20);
    seed_model(&repo, "test/model", Some("primary"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let bearer = format!("Bearer {key}");
    for _ in 0..6 {
        let (status, _, body) = call(
            &router,
            Method::POST,
            "/v1/chat/completions",
            &[("authorization", bearer.as_str())],
            Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "body={}",
            String::from_utf8_lossy(&body)
        );
    }
    wait_for_logs(&repo, 6).await;
    let rows = logs(&repo);
    assert_eq!(rows.len(), 6);
    let primary = rows
        .iter()
        .filter(|r| r.provider_id.as_deref() == Some("primary"))
        .count();
    let secondary = rows
        .iter()
        .filter(|r| r.provider_id.as_deref() == Some("secondary"))
        .count();
    assert_eq!(
        (primary, secondary),
        (3, 3),
        "round-robin must alternate and log both providers"
    );
    assert_eq!(mock_a.requests().len(), 3);
    assert_eq!(mock_b.requests().len(), 3);
}

#[tokio::test]
async fn client_anthropic_version_is_forwarded() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    mock.enqueue(MockResponse::json(serde_json::json!({"input_tokens":1})));
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/messages/count_tokens",
        &[
            ("authorization", &format!("Bearer {key}")),
            ("content-type", "application/json"),
            ("anthropic-version", "2025-01-01"),
        ],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let requests = mock.requests();
    assert_eq!(
        requests[0]
            .headers
            .get("anthropic-version")
            .map(String::as_str),
        Some("2025-01-01")
    );
    // Absent client header falls back to the default.
    mock.clear();
    mock.enqueue(MockResponse::json(serde_json::json!({"input_tokens":1})));
    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/messages/count_tokens",
        &[
            ("authorization", &format!("Bearer {key}")),
            ("content-type", "application/json"),
        ],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let requests = mock.requests();
    assert_eq!(
        requests[0]
            .headers
            .get("anthropic-version")
            .map(String::as_str),
        Some("2023-06-01")
    );
    wait_for_logs(&repo, 2).await;
}

#[tokio::test]
async fn per_attempt_timeouts_fail_over_without_poisoning() {
    // Request timeout on the primary provider fails over to the secondary.
    let mock_a = MockServer::start().await;
    let mock_b = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "pa", &mock_a.base, 0);
    seed_provider(&repo, "pb", &mock_b.base, 1);
    seed_model(&repo, "test/model", Some("pa"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    repo.set_setting("request_timeout_ms", "1000").unwrap();
    repo.set_setting("provider_cooldown_ms", "1000").unwrap();
    mock_a.enqueue(
        MockResponse::json(serde_json::json!({"id": "late"})).chunks(vec![("{\"late\":1}", 1600)]),
    );
    mock_b.enqueue(MockResponse::json(
        serde_json::json!({"id": "ok", "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}),
    ));
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "pb");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "2");
    assert_eq!(mock_a.requests().len(), 1);
    assert_eq!(mock_b.requests().len(), 1);
    wait_for_logs(&repo, 1).await;
    let rows = logs(&repo);
    assert_eq!(rows.len(), 1);
    assert!(rows[0].ok);
    assert_eq!(rows[0].provider_id.as_deref(), Some("pb"));
    assert_eq!(rows[0].attempts, 2);
    let pa = repo.get_provider("pa").unwrap().unwrap();
    assert!(pa.cooldown_until.is_some());

    // Error-body timeout on the primary provider also fails over.
    let mock_c = MockServer::start().await;
    let mock_d = MockServer::start().await;
    let repo2 = Repo::open_in_memory().unwrap();
    seed_provider(&repo2, "pc", &mock_c.base, 0);
    seed_provider(&repo2, "pd", &mock_d.base, 1);
    seed_model(&repo2, "test/model", Some("pc"));
    let key2 = seed_key(&repo2, &ApiKeyLimitsInput::default());
    repo2.set_setting("request_timeout_ms", "5000").unwrap();
    mock_c.enqueue(
        MockResponse::json(serde_json::json!({"error": {"message": "slow error"}}))
            .status(500)
            .chunks(vec![("{\"error\":{\"message\":\"slow\"}}", 1600)]),
    );
    mock_d.enqueue(MockResponse::json(
        serde_json::json!({"id": "ok", "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}),
    ));
    let router2 = gateway_router(make_state(&repo2, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router2,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key2}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "pd");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "2");
    wait_for_logs(&repo2, 1).await;
    let row = &logs(&repo2)[0];
    assert!(row.ok);
    assert_eq!(row.provider_id.as_deref(), Some("pd"));
    assert_eq!(row.attempts, 2);
    assert!(repo2
        .get_provider("pc")
        .unwrap()
        .unwrap()
        .cooldown_until
        .is_some());

    // Every provider timing out still returns a terminal 504 with exactly one log row.
    let mock_e = MockServer::start().await;
    let repo3 = Repo::open_in_memory().unwrap();
    seed_provider(&repo3, "pe", &mock_e.base, 0);
    seed_model(&repo3, "test/model", Some("pe"));
    let key3 = seed_key(&repo3, &ApiKeyLimitsInput::default());
    repo3.set_setting("request_timeout_ms", "1000").unwrap();
    mock_e.enqueue(
        MockResponse::json(serde_json::json!({"id": "late"})).chunks(vec![("{\"late\":1}", 1600)]),
    );
    let router3 = gateway_router(make_state(&repo3, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router3,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key3}"))],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::GATEWAY_TIMEOUT,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(json_body(&body)["error"]["code"], "upstream_timeout");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "1");
    wait_for_logs(&repo3, 1).await;
    let rows = logs(&repo3);
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].status, 504);
    assert_eq!(rows[0].error_code.as_deref(), Some("upstream_timeout"));
}

#[tokio::test]
async fn busy_provider_skip_does_not_consume_retry_budget() {
    let mock_a = MockServer::start().await;
    let mock_b = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider_config(&repo, "pa", &mock_a.base, 0, 1, 1);
    seed_provider_config(&repo, "pb", &mock_b.base, 1, 1, 1);
    seed_model(&repo, "test/model", Some("pa"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    repo.set_setting("max_retries", "1").unwrap();
    let state = make_state(&repo, config_with(1024 * 1024));
    let _guard_a = state.provider_slots.acquire("pa", 1).unwrap();
    let router = gateway_router(state.clone());
    let auth = format!("Bearer {key}");
    mock_b.enqueue(MockResponse::json(
        serde_json::json!({"id": "ok", "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}}),
    ));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", auth.as_str())],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "pb");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "1");
    assert_eq!(mock_a.requests().len(), 0);
    assert_eq!(mock_b.requests().len(), 1);
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert!(row.ok);
    assert_eq!(row.attempts, 1);

    // Every provider busy returns 503 provider_busy with zero upstream attempts.
    let _guard_b = state.provider_slots.acquire("pb", 1).unwrap();
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", auth.as_str())],
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::SERVICE_UNAVAILABLE,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(json_body(&body)["error"]["code"], "provider_busy");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "0");
    wait_for_logs(&repo, 2).await;
    let row = logs(&repo).into_iter().find(|r| !r.ok).expect("failed row");
    assert_eq!(row.status, 503);
    assert_eq!(row.error_code.as_deref(), Some("provider_busy"));
    assert_eq!(row.attempts, 0);
    assert_eq!(mock_a.requests().len(), 0);
    assert_eq!(mock_b.requests().len(), 1);
}

#[tokio::test]
async fn bulkhead_holds_slot_while_streaming() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider_config(&repo, "p1", &mock.base, 0, 1, 1);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let state = make_state(&repo, config_with(1024 * 1024));
    let router = gateway_router(state.clone());
    let auth = format!("Bearer {key}");
    mock.enqueue(
        MockResponse::json(Value::Null)
            .content_type("text/event-stream")
            .chunks(vec![
                ("data: {\"id\":\"1\",\"choices\":[]}\n\n", 0),
                ("data: [DONE]\n\n", 400),
            ]),
    );
    let router_first = router.clone();
    let auth_first = auth.clone();
    let first = tokio::spawn(async move {
        call(
            &router_first,
            Method::POST,
            "/v1/chat/completions",
            &[("authorization", auth_first.as_str())],
            Some(br#"{"model":"test/model","stream":true,"messages":[]}"#.to_vec()),
        )
        .await
    });
    for _ in 0..200 {
        if state.provider_slots.active(Some("p1")) == 1 && !mock.requests().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(state.provider_slots.active(Some("p1")), 1);
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", auth.as_str())],
        Some(br#"{"model":"test/model","stream":true,"messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::SERVICE_UNAVAILABLE,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(json_body(&body)["error"]["code"], "provider_busy");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "0");
    assert_eq!(mock.requests().len(), 1);
    let (status, _, body) = first.await.unwrap();
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(state.provider_slots.active(Some("p1")), 0);
    mock.enqueue(
        MockResponse::json(Value::Null)
            .content_type("text/event-stream")
            .body(b"data: [DONE]\n\n".to_vec()),
    );
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", auth.as_str())],
        Some(br#"{"model":"test/model","stream":true,"messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(mock.requests().len(), 2);
}

#[tokio::test]
async fn buffered_non_json_responses_are_retryable() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    mock.enqueue(
        MockResponse::json(Value::Null)
            .content_type("text/html")
            .body(b"<html>not json</html>".to_vec()),
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router,
        Method::POST,
        "/v1/embeddings",
        &[("authorization", &format!("Bearer {key}"))],
        Some(br#"{"model":"test/model","input":"hello"}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_GATEWAY,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(
        json_body(&body)["error"]["code"],
        "upstream_unexpected_stream"
    );
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "1");
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert!(!row.ok);
    assert_eq!(row.status, 502);
    assert_eq!(
        row.error_code.as_deref(),
        Some("upstream_unexpected_stream")
    );
    assert!(repo
        .get_provider("p1")
        .unwrap()
        .unwrap()
        .cooldown_until
        .is_some());

    // Malformed JSON embeddings fail over to the healthy provider.
    let mock_a = MockServer::start().await;
    let mock_b = MockServer::start().await;
    let repo2 = Repo::open_in_memory().unwrap();
    seed_provider(&repo2, "pa", &mock_a.base, 0);
    seed_provider(&repo2, "pb", &mock_b.base, 1);
    seed_model(&repo2, "test/model", Some("pa"));
    let key2 = seed_key(&repo2, &ApiKeyLimitsInput::default());
    mock_a.enqueue(
        MockResponse::json(Value::Null)
            .content_type("application/json")
            .body(b"{\"data\":[".to_vec()),
    );
    mock_b.enqueue(MockResponse::json(
        serde_json::json!({"object": "list", "data": [], "usage": {"prompt_tokens": 3, "total_tokens": 3}}),
    ));
    let router2 = gateway_router(make_state(&repo2, config_with(1024 * 1024)));
    let (status, headers, body) = call(
        &router2,
        Method::POST,
        "/v1/embeddings",
        &[("authorization", &format!("Bearer {key2}"))],
        Some(br#"{"model":"test/model","input":"hello"}"#.to_vec()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    assert_eq!(headers.get("x-opencode-router-provider").unwrap(), "pb");
    assert_eq!(headers.get("x-opencode-router-attempts").unwrap(), "2");
    wait_for_logs(&repo2, 1).await;
    let row = &logs(&repo2)[0];
    assert!(row.ok);
    assert_eq!(row.attempts, 2);
    assert_eq!(row.input_tokens, 3);
}

#[tokio::test]
async fn response_head_write_failure_is_logged_502() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let state = make_state(&repo, config_with(1024 * 1024));
    mock.enqueue(MockResponse::json(serde_json::json!({"id": "ok"})));
    let (tx, rx) = tokio::sync::mpsc::channel(2);
    drop(rx);
    let (_cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    let request_state = GatewayRequestState::new(
        "req-head-fail".to_string(),
        now_ms(),
        Some("127.0.0.1".to_string()),
        Some("test".to_string()),
    );
    let route = proxy_route_for(&Method::POST, "/v1/chat/completions").unwrap();
    let incoming = IncomingProxyRequest {
        body: Body::from(br#"{"model":"test/model","messages":[]}"#.to_vec()),
        headers: HeaderMap::new(),
        path: "/v1/chat/completions".to_string(),
        query: None,
    };
    run_proxy_task(state, request_state, incoming, route, tx, cancel_rx).await;
    wait_for_logs(&repo, 1).await;
    let row = &logs(&repo)[0];
    assert!(!row.ok);
    assert_eq!(row.status, 502);
    assert_eq!(row.error_code.as_deref(), Some("response_write_failed"));
    assert_eq!(row.attempts, 1);
    assert_eq!(mock.requests().len(), 1);

    // Streaming head failure is also response_write_failed, not client_aborted.
    let mock2 = MockServer::start().await;
    let repo2 = Repo::open_in_memory().unwrap();
    seed_provider(&repo2, "p1", &mock2.base, 0);
    seed_model(&repo2, "test/model", Some("p1"));
    let state2 = make_state(&repo2, config_with(1024 * 1024));
    mock2.enqueue(
        MockResponse::json(Value::Null)
            .content_type("text/event-stream")
            .body(b"data: {\"id\":\"1\"}\n\n".to_vec()),
    );
    let (tx2, rx2) = tokio::sync::mpsc::channel(2);
    drop(rx2);
    let (_cancel_tx2, cancel_rx2) = tokio::sync::watch::channel(false);
    let request_state2 = GatewayRequestState::new(
        "req-stream-head-fail".to_string(),
        now_ms(),
        Some("127.0.0.1".to_string()),
        Some("test".to_string()),
    );
    let incoming2 = IncomingProxyRequest {
        body: Body::from(br#"{"model":"test/model","stream":true,"messages":[]}"#.to_vec()),
        headers: HeaderMap::new(),
        path: "/v1/chat/completions".to_string(),
        query: None,
    };
    run_proxy_task(state2, request_state2, incoming2, route, tx2, cancel_rx2).await;
    wait_for_logs(&repo2, 1).await;
    let row = &logs(&repo2)[0];
    assert!(!row.ok);
    assert_eq!(row.error_code.as_deref(), Some("response_write_failed"));
    assert_eq!(row.status, 502);
}

#[tokio::test]
async fn response_cache_hit_ttl_no_store_and_stream_bypass() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    repo.set_setting("response_cache_enabled", "true").unwrap();
    let metrics = Arc::new(TestMetrics::default());
    let state = make_state(&repo, config_with(1024 * 1024)).with_metrics(metrics.clone());
    let router = gateway_router(state);
    let auth = format!("Bearer {key}");
    let headers = [("authorization", auth.as_str())];
    let body = br#"{"model":"test/model","messages":[]}"#.to_vec();
    mock.enqueue(MockResponse::json(
        serde_json::json!({"id": "c1", "usage": {"prompt_tokens": 2, "completion_tokens": 1, "total_tokens": 3}}),
    ));
    mock.enqueue(MockResponse::json(serde_json::json!({"id": "c2"})));
    let (status, response_headers, body1) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_body(&body1)["id"], "c1");
    assert_ne!(
        response_headers
            .get("x-opencode-router-cache")
            .and_then(|v| v.to_str().ok()),
        Some("hit")
    );
    let (status, response_headers, body2) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        response_headers.get("x-opencode-router-cache").unwrap(),
        "hit"
    );
    assert_eq!(json_body(&body2)["id"], "c1");
    assert_eq!(mock.requests().len(), 1);
    assert_eq!(metrics.cache_hits.load(Ordering::SeqCst), 1);
    assert_eq!(metrics.requests.load(Ordering::SeqCst), 2);
    wait_for_logs(&repo, 2).await;
    let rows = logs(&repo);
    assert_eq!(rows.len(), 2);
    assert!(rows.iter().all(|r| r.ok));
    let hit_row = rows
        .iter()
        .find(|r| r.attempts == 0)
        .expect("cache hit row");
    assert_eq!(hit_row.provider_id.as_deref(), Some("p1"));
    assert_eq!(hit_row.total_tokens, 3);

    // Cache-Control: no-store bypasses the cache.
    let no_store_headers = [
        ("authorization", auth.as_str()),
        ("cache-control", "no-cache, no-store"),
    ];
    let (status, response_headers, body3) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &no_store_headers,
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_body(&body3)["id"], "c2");
    assert!(response_headers.get("x-opencode-router-cache").is_none());
    assert_eq!(mock.requests().len(), 2);

    // Streaming requests bypass the cache.
    for _ in 0..2 {
        mock.enqueue(
            MockResponse::json(Value::Null)
                .content_type("text/event-stream")
                .body(b"data: {\"id\":\"s\"}\n\ndata: [DONE]\n\n".to_vec()),
        );
    }
    for _ in 0..2 {
        let (status, response_headers, _) = call(
            &router,
            Method::POST,
            "/v1/chat/completions",
            &headers,
            Some(br#"{"model":"test/model","stream":true,"messages":[]}"#.to_vec()),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(response_headers.get("x-opencode-router-cache").is_none());
    }
    assert_eq!(mock.requests().len(), 4);

    // Expiry: a short TTL set before caching forces a fresh upstream call after it lapses.
    let mock_exp = MockServer::start().await;
    let repo_exp = Repo::open_in_memory().unwrap();
    seed_provider(&repo_exp, "p1", &mock_exp.base, 0);
    seed_model(&repo_exp, "test/model", Some("p1"));
    let key_exp = seed_key(&repo_exp, &ApiKeyLimitsInput::default());
    repo_exp
        .set_setting("response_cache_enabled", "true")
        .unwrap();
    repo_exp.set_setting("response_cache_ttl_ms", "50").unwrap();
    let router_exp = gateway_router(make_state(&repo_exp, config_with(1024 * 1024)));
    let auth_exp = format!("Bearer {key_exp}");
    let headers_exp = [("authorization", auth_exp.as_str())];
    mock_exp.enqueue(MockResponse::json(serde_json::json!({"id": "e1"})));
    mock_exp.enqueue(MockResponse::json(serde_json::json!({"id": "e2"})));
    let (status, _, first) = call(
        &router_exp,
        Method::POST,
        "/v1/chat/completions",
        &headers_exp,
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_body(&first)["id"], "e1");
    let (status, response_headers, second) = call(
        &router_exp,
        Method::POST,
        "/v1/chat/completions",
        &headers_exp,
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        response_headers.get("x-opencode-router-cache").unwrap(),
        "hit"
    );
    assert_eq!(json_body(&second)["id"], "e1");
    tokio::time::sleep(Duration::from_millis(90)).await;
    let (status, response_headers, third) = call(
        &router_exp,
        Method::POST,
        "/v1/chat/completions",
        &headers_exp,
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json_body(&third)["id"], "e2");
    assert!(response_headers.get("x-opencode-router-cache").is_none());
    assert_eq!(mock_exp.requests().len(), 2);
}

#[tokio::test]
async fn audio_speech_and_multipart_passthrough() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let auth = format!("Bearer {key}");
    mock.enqueue(MockResponse::json(serde_json::json!({"audio": "abc"})));
    let speech_body = br#"{ "model": "test/model", "input": "hi", "voice": "alloy" }"#.to_vec();
    let (status, _, body) = call(
        &router,
        Method::POST,
        "/v1/audio/speech",
        &[
            ("authorization", auth.as_str()),
            ("content-type", "application/json"),
        ],
        Some(speech_body.clone()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    let requests = mock.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/v1/audio/speech");
    assert_eq!(
        requests[0].body, speech_body,
        "audio speech body is byte-faithful"
    );

    let boundary = "----okrboundary";
    let multipart = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"model\"\r\n\r\nwhisper-1\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n\x01\x02rawbytes\r\n--{boundary}--\r\n"
    );
    let content_type = format!("multipart/form-data; boundary={boundary}");
    mock.clear();
    for route in ["/v1/audio/transcriptions", "/v1/audio/translations"] {
        mock.enqueue(MockResponse::json(serde_json::json!({"text": "hello"})));
        let (status, _, body) = call(
            &router,
            Method::POST,
            route,
            &[
                ("authorization", auth.as_str()),
                ("content-type", content_type.as_str()),
            ],
            Some(multipart.clone().into_bytes()),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::OK,
            "body={}",
            String::from_utf8_lossy(&body)
        );
        let requests = mock.requests();
        let upstream = requests.last().unwrap();
        assert_eq!(upstream.path, route);
        assert_eq!(
            upstream.headers.get("content-type").map(String::as_str),
            Some(content_type.as_str()),
            "multipart boundary content-type must be forwarded"
        );
        assert_eq!(
            upstream.body,
            multipart.as_bytes(),
            "multipart bytes preserved"
        );
    }
    let (status, headers, _) = call(
        &router,
        Method::GET,
        "/v1/audio/speech",
        &[("authorization", auth.as_str())],
        None,
    )
    .await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(headers.get("allow").unwrap(), "POST");
    wait_for_logs(&repo, 4).await;
}

#[tokio::test]
async fn key_cidr_and_surface_enforcement() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let cidr_key = seed_key(
        &repo,
        &ApiKeyLimitsInput {
            allowed_cidrs: Some(vec!["10.0.0.0/8".into(), "2001:db8::/32".into()]),
            ..Default::default()
        },
    );
    let router = gateway_router(make_state(&repo, config_with(1024 * 1024)));
    let auth = format!("Bearer {cidr_key}");
    let headers = [("authorization", auth.as_str())];
    let payload = br#"{"model":"test/model","messages":[]}"#.to_vec();
    let (status, _, body) = call_with_ip(
        &router,
        "10.1.2.3",
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    let (status, response_headers, body) = call_with_ip(
        &router,
        "192.168.0.1",
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json_body(&body)["error"]["code"], "ip_not_allowed");
    assert!(response_headers.contains_key("x-opencode-router-request-id"));
    assert!(response_headers.contains_key("content-security-policy"));
    let (status, _, body) = call_with_ip(
        &router,
        "2001:db8::5",
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "body={}",
        String::from_utf8_lossy(&body)
    );
    wait_for_logs(&repo, 3).await;
    let rows = logs(&repo);
    assert_eq!(rows.len(), 3);
    assert_eq!(rows.iter().filter(|r| r.status == 403).count(), 1);

    let surface_key = seed_key(
        &repo,
        &ApiKeyLimitsInput {
            allowed_surfaces: Some(vec!["models".into()]),
            ..Default::default()
        },
    );
    let surface_auth = format!("Bearer {surface_key}");
    let surface_headers = [("authorization", surface_auth.as_str())];
    let (status, _, _) = call_with_ip(
        &router,
        "10.1.2.3",
        Method::GET,
        "/v1/models",
        &surface_headers,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, body) = call_with_ip(
        &router,
        "10.1.2.3",
        Method::POST,
        "/v1/chat/completions",
        &surface_headers,
        Some(payload),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json_body(&body)["error"]["code"], "surface_not_allowed");
    wait_for_logs(&repo, 5).await;
    let rows = logs(&repo);
    assert_eq!(
        rows.iter()
            .filter(|r| r.error_code.as_deref() == Some("surface_not_allowed"))
            .count(),
        1
    );
}

#[tokio::test]
async fn xff_fallback_uses_rightmost_valid_hop() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let key = seed_key(&repo, &ApiKeyLimitsInput::default());
    let mut config = config_with(1024 * 1024);
    config.trust_proxy = TrustProxySetting::Bool(true);
    let router = gateway_router(make_state(&repo, config));
    let auth = format!("Bearer {key}");
    let headers = [
        ("authorization", auth.as_str()),
        ("x-forwarded-for", "1.2.3.4, 203.0.113.9"),
    ];
    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    wait_for_logs(&repo, 1).await;
    assert_eq!(logs(&repo)[0].client_ip.as_deref(), Some("203.0.113.9"));

    let mut config2 = config_with(1024 * 1024);
    config2.trust_proxy = TrustProxySetting::List(vec!["10.0.0.0/8".into()]);
    let router2 = gateway_router(make_state(&repo, config2));
    let headers2 = [
        ("authorization", auth.as_str()),
        ("x-forwarded-for", "198.51.100.7, 10.0.0.5"),
    ];
    let (status, _, _) = call(
        &router2,
        Method::POST,
        "/v1/chat/completions",
        &headers2,
        Some(br#"{"model":"test/model","messages":[]}"#.to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    wait_for_logs(&repo, 2).await;
    let rows = logs(&repo);
    assert!(rows
        .iter()
        .any(|r| r.client_ip.as_deref() == Some("198.51.100.7")));
}

#[tokio::test]
async fn gateway_alerts_fire_for_limits_and_provider_429() {
    let mock = MockServer::start().await;
    let repo = Repo::open_in_memory().unwrap();
    seed_provider(&repo, "p1", &mock.base, 0);
    seed_model(&repo, "test/model", Some("p1"));
    let alerts = Arc::new(TestAlerts::default());
    let key = seed_key(
        &repo,
        &ApiKeyLimitsInput {
            rate_limit_rpm: Some(1),
            ..Default::default()
        },
    );
    let state = make_state(&repo, config_with(1024 * 1024)).with_alerts(alerts.clone());
    let router = gateway_router(state);
    let auth = format!("Bearer {key}");
    let headers = [("authorization", auth.as_str())];
    let payload = br#"{"model":"test/model","messages":[]}"#.to_vec();
    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _, _) = call(
        &router,
        Method::POST,
        "/v1/chat/completions",
        &headers,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    {
        let events = alerts.events.lock().unwrap();
        assert!(
            events
                .iter()
                .any(|e| e.starts_with("rate_limited:") && e.contains(":test-key:")),
            "events={events:?}"
        );
    }

    let repo_q = Repo::open_in_memory().unwrap();
    seed_provider(&repo_q, "p1", &mock.base, 0);
    seed_model(&repo_q, "test/model", Some("p1"));
    let key_q = seed_key(
        &repo_q,
        &ApiKeyLimitsInput {
            daily_request_limit: Some(1),
            ..Default::default()
        },
    );
    let router_q =
        gateway_router(make_state(&repo_q, config_with(1024 * 1024)).with_alerts(alerts.clone()));
    let auth_q = format!("Bearer {key_q}");
    let headers_q = [("authorization", auth_q.as_str())];
    let (status, _, _) = call(
        &router_q,
        Method::POST,
        "/v1/chat/completions",
        &headers_q,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    wait_for_logs(&repo_q, 1).await;
    let (status, _, _) = call(
        &router_q,
        Method::POST,
        "/v1/chat/completions",
        &headers_q,
        Some(payload.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    {
        let events = alerts.events.lock().unwrap();
        assert!(
            events
                .iter()
                .any(|e| e.starts_with("quota:") && e.contains(":daily request:")),
            "events={events:?}"
        );
    }

    let mock_r = MockServer::start().await;
    let repo_r = Repo::open_in_memory().unwrap();
    seed_provider(&repo_r, "pr", &mock_r.base, 0);
    seed_model(&repo_r, "test/model", Some("pr"));
    let key_r = seed_key(&repo_r, &ApiKeyLimitsInput::default());
    mock_r.enqueue(
        MockResponse::json(
            serde_json::json!({"error": {"message": "limited", "type": "rate_limit_error"}}),
        )
        .status(429),
    );
    let router_r =
        gateway_router(make_state(&repo_r, config_with(1024 * 1024)).with_alerts(alerts.clone()));
    let (status, _, _) = call(
        &router_r,
        Method::POST,
        "/v1/chat/completions",
        &[("authorization", &format!("Bearer {key_r}"))],
        Some(payload),
    )
    .await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    let events = alerts.events.lock().unwrap();
    assert!(
        events.iter().any(|e| e == "provider_rate:pr:pr:429"),
        "events={events:?}"
    );
}
