use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Method, Request, StatusCode};
use axum::routing::get;
use axum::{Extension, Router};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use okr_admin::session::{build_session_cookie, create_session};
use okr_admin::RequestInfo;
use okr_core::config::{AppConfig, TrustProxySetting};
use okr_db::Repo;
use okr_gateway::state::ClientIp;
use okr_server::request_metadata::request_metadata_middleware;
use okr_server::state::ServerState;
use okr_server::static_files::WebDist;
use okr_server::{build_app, build_state};
use sha2::{Digest, Sha256};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{Mutex, MutexGuard};
use tower::ServiceExt;

/// Serializes tests that touch the process-global CSP inline-script hash store.
static CSP_LOCK: Mutex<()> = Mutex::const_new(());

async fn lock() -> MutexGuard<'static, ()> {
    CSP_LOCK.lock().await
}

const INLINE_SCRIPT: &str = "window.__BOOT__ = { inline: true };";
const APP_JS: &[u8] = b"console.log('okr');";
const SHELL: &str = "<!doctype html><html><head><title>okr</title><script>window.__BOOT__ = { inline: true };</script></head><body><div id=\"app\"></div><script src=\"/okr-web.js\"></script></body></html>";

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path =
            std::env::temp_dir().join(format!("okr-server-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn config(web: &Path, trust_proxy: TrustProxySetting) -> AppConfig {
    AppConfig {
        host: "127.0.0.1".to_string(),
        port: 0,
        data_dir: web.join("data").to_string_lossy().into_owned(),
        db_path: web.join("data/okr.db").to_string_lossy().into_owned(),
        log_level: "error".to_string(),
        body_limit: 1024 * 1024,
        default_dashboard_password: "123456".to_string(),
        secret: String::new(),
        session_ttl_ms: 7 * 24 * 60 * 60 * 1000,
        web_dist_dir: web.to_string_lossy().into_owned(),
        public_url: None,
        trust_proxy,
        provider_allow_private_hosts: false,
        gateway_cors_origins: Vec::new(),
        metrics_token: None,
    }
}

fn make_state(web: &Path, trust_proxy: TrustProxySetting) -> ServerState {
    let repo = Repo::open_in_memory().expect("in-memory repo");
    repo.set_secret("test-secret");
    build_state(config(web, trust_proxy), repo)
}

fn write_file(path: &Path, bytes: &[u8]) {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    std::fs::write(path, bytes).unwrap();
}

fn sha256_token(script: &str) -> String {
    let digest = Sha256::digest(script.as_bytes());
    format!("'sha256-{}'", STANDARD.encode(digest))
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

async fn call(
    state: &ServerState,
    method: Method,
    uri: &str,
    headers: &[(&str, &str)],
) -> (StatusCode, HeaderMap, Vec<u8>) {
    let mut builder = Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        builder = builder.header(*name, *value);
    }
    let request = builder.body(Body::empty()).unwrap();
    let response = build_app(state.clone())
        .oneshot(request)
        .await
        .expect("response");
    let status = response.status();
    let headers = response.headers().clone();
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("body")
        .to_vec();
    (status, headers, body)
}

fn session_cookie(state: &ServerState) -> String {
    let info = RequestInfo {
        ip: Some("127.0.0.1".to_string()),
        protocol: "http".to_string(),
        user_agent: None,
        session: None,
    };
    let session = create_session(&state.admin, &info).expect("session");
    let cookie = build_session_cookie(&state.admin.repo.secret(), &session.id, session.expires_at);
    format!("okr_session={cookie}")
}

fn body_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn write_asset_fixture(web: &Path) {
    write_file(&web.join("index.html"), SHELL.as_bytes());
    write_file(&web.join("assets/app.js"), APP_JS);
    write_file(&web.join("assets/app.js.br"), b"BRDATA");
    write_file(&web.join("assets/app.js.gz"), b"GZDATA");
    write_file(&web.join("assets/style.css"), b"body { color: white; }");
    write_file(&web.join("favicon.ico"), b"ICON");
    write_file(&web.join(".trunk-lock"), b"lock-secret");
    write_file(&web.join("assets/.hidden"), b"hidden-secret");
}

#[tokio::test]
async fn csp_hashes_refresh_and_clear_with_shell() {
    let _guard = lock().await;
    use okr_server::security::content_security_policy;

    let dir = TempDir::new("csp-refresh");
    let web = WebDist::new(dir.path());
    // No shell yet.
    assert!(web.read_shell().is_none());

    std::fs::write(dir.path().join("index.html"), SHELL).unwrap();
    let html = web.read_shell().expect("shell");
    assert!(html.contains(INLINE_SCRIPT));
    let hash_a = sha256_token(INLINE_SCRIPT);
    let csp = content_security_policy();
    assert!(csp.contains(&hash_a), "csp missing hash: {csp}");
    assert!(csp.contains("'wasm-unsafe-eval'"));
    assert!(!csp.contains("'unsafe-eval'"));

    // Rewrite the shell with a different inline script: hash must be recomputed.
    std::thread::sleep(Duration::from_millis(20));
    let script_b = "console.log('new shell');";
    let shell_b = format!("<html><head><script>{script_b}</script></head><body></body></html>");
    std::fs::write(dir.path().join("index.html"), &shell_b).unwrap();
    assert!(web.read_shell().unwrap().contains(script_b));
    let hash_b = sha256_token(script_b);
    let csp_b = content_security_policy();
    assert!(csp_b.contains(&hash_b), "csp missing new hash: {csp_b}");
    assert!(!csp_b.contains(&hash_a), "stale hash kept: {csp_b}");

    // Shell with only external scripts clears the inline hash list.
    std::thread::sleep(Duration::from_millis(20));
    std::fs::write(
        dir.path().join("index.html"),
        "<html><head><script src=\"/okr-web.js\"></script></head></html>",
    )
    .unwrap();
    web.read_shell().expect("shell without inline script");
    let csp_clear = content_security_policy();
    assert!(
        !csp_clear.contains("'sha256-"),
        "hashes not cleared: {csp_clear}"
    );
    assert!(csp_clear.contains("script-src 'self' 'wasm-unsafe-eval';"));
}

#[tokio::test]
async fn static_containment_dotfiles_traversal_and_methods() {
    let _guard = lock().await;
    let dir = TempDir::new("static");
    write_asset_fixture(dir.path());
    let state = make_state(dir.path(), TrustProxySetting::Bool(false));
    let cookie = session_cookie(&state);

    // /./index.html must not bypass the session gate.
    let (status, headers, body) = call(&state, Method::GET, "/./index.html", &[]).await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(header(&headers, "location"), Some("/login"));
    assert!(!body_text(&body).contains(INLINE_SCRIPT));

    // /index.html itself is gated as well; with a session it is served as shell.
    let (status, headers, _) = call(&state, Method::GET, "/index.html", &[]).await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(header(&headers, "location"), Some("/login"));
    let (status, headers, body) =
        call(&state, Method::GET, "/index.html", &[("cookie", &cookie)]).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body_text(&body).contains(INLINE_SCRIPT));
    assert_eq!(header(&headers, "cache-control"), Some("no-store"));

    // Dotfiles are never served, even to an authenticated client.
    let (_, _, body) = call(&state, Method::GET, "/.trunk-lock", &[("cookie", &cookie)]).await;
    assert!(!body_text(&body).contains("lock-secret"));
    let (status, _, body) = call(
        &state,
        Method::GET,
        "/assets/.hidden",
        &[("cookie", &cookie)],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(!body_text(&body).contains("hidden-secret"));
    let (status, _, body) = call(&state, Method::GET, "/assets/.hidden", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(!body_text(&body).contains("hidden-secret"));

    // Traversal attempts never leave web/dist.
    let (status, _, _) = call(&state, Method::GET, "/assets/../index.html", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _, _) = call(&state, Method::GET, "/assets/..%2f..%2fCargo.toml", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Symlink escaping the root is rejected; one inside the root resolves normally.
    #[cfg(unix)]
    {
        let outside = TempDir::new("outside");
        let secret = outside.path().join("secret.js");
        write_file(&secret, b"OUTSIDE_SECRET");
        std::os::unix::fs::symlink(&secret, dir.path().join("assets/escape.js")).unwrap();
        std::os::unix::fs::symlink(
            dir.path().join("assets/app.js"),
            dir.path().join("assets/inside.js"),
        )
        .unwrap();
        let (status, _, body) = call(&state, Method::GET, "/assets/escape.js", &[]).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(!body_text(&body).contains("OUTSIDE_SECRET"));
        let (status, _, body) = call(&state, Method::GET, "/assets/inside.js", &[]).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body, APP_JS);
    }

    // Non-regular files (a directory) are not served as assets.
    std::fs::create_dir_all(dir.path().join("assets/dir.js")).unwrap();
    let (status, _, _) = call(&state, Method::GET, "/assets/dir.js", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // /assets accepts only GET and HEAD.
    let (status, _, _) = call(&state, Method::POST, "/assets/app.js", &[]).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    let (status, _, _) = call(&state, Method::DELETE, "/assets/app.js", &[]).await;
    assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    let (status, headers, body) = call(&state, Method::HEAD, "/assets/app.js", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.is_empty());
    assert_eq!(
        header(&headers, "content-length"),
        Some(APP_JS.len().to_string().as_str())
    );
}

#[tokio::test]
async fn static_assets_cache_etag_conditional_and_precompressed() {
    let _guard = lock().await;
    let dir = TempDir::new("assets");
    write_asset_fixture(dir.path());
    let state = make_state(dir.path(), TrustProxySetting::Bool(false));

    let (status, headers, body) = call(&state, Method::GET, "/assets/app.js", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, APP_JS);
    assert_eq!(
        header(&headers, "content-type"),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(
        header(&headers, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );
    assert_eq!(header(&headers, "vary"), Some("Accept-Encoding"));
    assert_eq!(
        header(&headers, "content-length"),
        Some(APP_JS.len().to_string().as_str())
    );
    assert!(header(&headers, "content-encoding").is_none());
    let etag = header(&headers, "etag").expect("etag").to_string();
    assert!(etag.starts_with('"') && etag.ends_with('"'));
    let last_modified = header(&headers, "last-modified")
        .expect("last-modified")
        .to_string();
    assert!(last_modified.ends_with(" GMT"), "date: {last_modified}");

    // Brotli is preferred when the client accepts it and the .br sibling exists.
    let (status, headers, body) = call(
        &state,
        Method::GET,
        "/assets/app.js",
        &[("accept-encoding", "gzip, br")],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(header(&headers, "content-encoding"), Some("br"));
    assert_eq!(
        header(&headers, "content-type"),
        Some("text/javascript; charset=utf-8")
    );
    assert_eq!(header(&headers, "content-length"), Some("6"));
    assert_eq!(body, b"BRDATA");
    let etag_br = header(&headers, "etag").expect("br etag").to_string();
    assert_ne!(etag, etag_br);

    // q=0 disables br; gzip is used instead.
    let (status, headers, body) = call(
        &state,
        Method::GET,
        "/assets/app.js",
        &[("accept-encoding", "br;q=0, gzip")],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(header(&headers, "content-encoding"), Some("gzip"));
    assert_eq!(body, b"GZDATA");

    // No precompressed sibling for style.css: identity response even when gzip is accepted.
    let (status, headers, body) = call(
        &state,
        Method::GET,
        "/assets/style.css",
        &[("accept-encoding", "gzip")],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(header(&headers, "content-encoding").is_none());
    assert_eq!(body, b"body { color: white; }");

    // Conditional GET with the identity ETag returns 304 and no body.
    let (status, headers, body) = call(
        &state,
        Method::GET,
        "/assets/app.js",
        &[("if-none-match", &etag)],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    assert!(body.is_empty());
    assert_eq!(header(&headers, "etag"), Some(etag.as_str()));
    assert_eq!(
        header(&headers, "cache-control"),
        Some("public, max-age=31536000, immutable")
    );

    // Matching the br representation ETag returns 304 for that representation.
    let (status, _, body) = call(
        &state,
        Method::GET,
        "/assets/app.js",
        &[("accept-encoding", "br"), ("if-none-match", &etag_br)],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    assert!(body.is_empty());
    // Weak validator matches the strong ETag too.
    let weak = format!("W/{etag}");
    let (status, _, _) = call(
        &state,
        Method::GET,
        "/assets/app.js",
        &[("if-none-match", &weak)],
    )
    .await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    // Non-matching ETag serves the full body.
    let (status, _, body) = call(
        &state,
        Method::GET,
        "/assets/app.js",
        &[("if-none-match", "\"nope\"")],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, APP_JS);

    // HEAD keeps headers and content length but sends no body (also for br).
    let (status, headers, body) = call(
        &state,
        Method::HEAD,
        "/assets/app.js",
        &[("accept-encoding", "br")],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(body.is_empty());
    assert_eq!(header(&headers, "content-length"), Some("6"));
    assert_eq!(header(&headers, "content-encoding"), Some("br"));
    assert_eq!(
        header(&headers, "content-type"),
        Some("text/javascript; charset=utf-8")
    );

    // Root assets get a shorter cache lifetime than fingerprinted /assets bundles.
    let (status, headers, body) = call(&state, Method::GET, "/favicon.ico", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, b"ICON");
    assert_eq!(
        header(&headers, "cache-control"),
        Some("public, max-age=3600")
    );

    // Missing assets stay a JSON 404.
    let (status, headers, body) = call(&state, Method::GET, "/assets/missing.js", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(header(&headers, "content-type"), Some("application/json"));
    assert!(body_text(&body).contains("not_found_error"));
}

#[tokio::test]
async fn security_headers_on_shell_json_and_admin_api() {
    let _guard = lock().await;
    let dir = TempDir::new("headers");
    write_asset_fixture(dir.path());
    let state = make_state(dir.path(), TrustProxySetting::Bool(false));

    for (uri, expected_status) in [("/health", StatusCode::OK), ("/login", StatusCode::OK)] {
        let (status, headers, _) = call(&state, Method::GET, uri, &[]).await;
        assert_eq!(status, expected_status, "{uri}");
        for (name, expected) in [
            ("x-content-type-options", "nosniff"),
            ("x-frame-options", "DENY"),
            ("referrer-policy", "same-origin"),
            (
                "permissions-policy",
                "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
            ),
            ("cross-origin-opener-policy", "same-origin"),
            (
                "strict-transport-security",
                "max-age=31536000; includeSubDomains",
            ),
        ] {
            assert_eq!(header(&headers, name), Some(expected), "{uri} {name}");
        }
        let csp = header(&headers, "content-security-policy").expect("csp");
        assert!(csp.contains("default-src 'self'"));
        assert!(csp.contains("'wasm-unsafe-eval'"));
        assert!(!csp.contains("'unsafe-eval'"));
        assert!(
            csp.contains(&sha256_token(INLINE_SCRIPT)),
            "{uri} csp: {csp}"
        );
        assert!(csp.contains("frame-ancestors 'none'"));
        assert!(csp.contains("object-src 'none'"));
    }

    let (status, headers, _) = call(&state, Method::GET, "/login", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(header(&headers, "cache-control"), Some("no-store"));
    assert_eq!(
        header(&headers, "content-type"),
        Some("text/html; charset=utf-8")
    );

    let (status, headers, body) = call(&state, Method::GET, "/health", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(header(&headers, "content-type"), Some("application/json"));
    assert!(!body.is_empty());

    // Admin API responses carry no-store and the same header set.
    let (status, headers, _) = call(&state, Method::GET, "/admin/api/providers", &[]).await;
    assert_ne!(status, StatusCode::OK);
    assert_eq!(header(&headers, "cache-control"), Some("no-store"));
    assert_eq!(header(&headers, "x-content-type-options"), Some("nosniff"));
    assert!(header(&headers, "content-security-policy").is_some());

    // Static asset responses also get security headers.
    let (status, headers, _) = call(&state, Method::GET, "/assets/app.js", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(header(&headers, "x-frame-options"), Some("DENY"));
    assert!(header(&headers, "content-security-policy").is_some());
}

#[tokio::test]
async fn dashboard_gate_and_spa_fallback() {
    let _guard = lock().await;
    let dir = TempDir::new("gate");
    write_asset_fixture(dir.path());
    let state = make_state(dir.path(), TrustProxySetting::Bool(false));
    let cookie = session_cookie(&state);

    let (status, headers, _) = call(&state, Method::GET, "/", &[]).await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(header(&headers, "location"), Some("/dashboard"));

    for path in [
        "/dashboard",
        "/dashboard/overview",
        "/dashboard/logs",
        "/some/unknown/route",
    ] {
        let (status, headers, body) = call(&state, Method::GET, path, &[]).await;
        assert_eq!(status, StatusCode::FOUND, "{path}");
        assert_eq!(header(&headers, "location"), Some("/login"), "{path}");
        assert!(!body_text(&body).contains(INLINE_SCRIPT), "{path}");
    }

    for path in [
        "/dashboard",
        "/dashboard/settings",
        "/login",
        "/some/unknown/route",
    ] {
        let (status, headers, body) = call(&state, Method::GET, path, &[("cookie", &cookie)]).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert_eq!(
            header(&headers, "cache-control"),
            Some("no-store"),
            "{path}"
        );
        assert!(body_text(&body).contains(INLINE_SCRIPT), "{path}");
    }

    let (status, headers, body) = call(&state, Method::GET, "/login", &[]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(header(&headers, "cache-control"), Some("no-store"));
    assert!(body_text(&body).contains(INLINE_SCRIPT));

    // Unknown admin API paths stay JSON 404s, not the SPA shell.
    let (status, headers, body) = call(&state, Method::GET, "/admin/api/does-not-exist", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(header(&headers, "content-type"), Some("application/json"));
    assert!(body_text(&body).contains("not_found"));
    assert!(!body_text(&body).contains(INLINE_SCRIPT));

    // Unknown /assets path is a JSON 404 as well.
    let (status, _, body) = call(&state, Method::GET, "/assets/none.js", &[]).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(!body_text(&body).contains(INLINE_SCRIPT));

    // Invalid session cookie is treated as unauthenticated.
    let (status, headers, _) = call(
        &state,
        Method::GET,
        "/dashboard",
        &[("cookie", "okr_session=forged.9999999999999.deadbeef")],
    )
    .await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(header(&headers, "location"), Some("/login"));
}

#[tokio::test]
async fn request_metadata_resolves_spoofed_forwarded_chain() {
    let _guard = lock().await;
    let dir = TempDir::new("proxy");
    let state = make_state(
        dir.path(),
        TrustProxySetting::List(vec!["10.0.0.0/8".to_string()]),
    );

    async fn echo(
        Extension(info): Extension<RequestInfo>,
        Extension(ClientIp(client_ip)): Extension<ClientIp>,
    ) -> String {
        format!(
            "{}|{}|{}",
            info.ip.unwrap_or_default(),
            info.protocol,
            client_ip
        )
    }

    let app: Router = Router::new()
        .route("/echo", get(echo))
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            request_metadata_middleware,
        ))
        .with_state(state);

    async fn request(app: &Router, peer: &str, headers: &[(&str, &str)]) -> (StatusCode, String) {
        let mut builder = Request::builder().method(Method::GET).uri("/echo");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        let mut request = builder.body(Body::empty()).unwrap();
        let addr: SocketAddr = peer.parse().unwrap();
        request.extensions_mut().insert(ConnectInfo(addr));
        let response = app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    // Trusted peer, spoofed leftmost values: rightmost untrusted hop wins; trusted hops skipped.
    let (status, body) = request(
        &app,
        "10.0.0.5:4000",
        &[
            (
                "x-forwarded-for",
                "1.2.3.4, 10.1.1.1, 198.51.100.7, 10.2.2.2",
            ),
            ("x-forwarded-proto", "https, http"),
        ],
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, "198.51.100.7|http|198.51.100.7");

    // Trusted peer with a clean https proto.
    let (_, body) = request(
        &app,
        "10.0.0.5:4000",
        &[
            ("x-forwarded-for", "198.51.100.7"),
            ("x-forwarded-proto", "https"),
        ],
    )
    .await;
    assert_eq!(body, "198.51.100.7|https|198.51.100.7");

    // Untrusted direct peer ignores forwarded headers entirely.
    let (_, body) = request(
        &app,
        "192.168.1.9:4000",
        &[
            ("x-forwarded-for", "1.2.3.4"),
            ("x-forwarded-proto", "https"),
        ],
    )
    .await;
    assert_eq!(body, "192.168.1.9|http|192.168.1.9");

    // Trusted peer whose chain has only trusted/garbage hops falls back to the peer.
    let (_, body) = request(
        &app,
        "10.0.0.5:4000",
        &[("x-forwarded-for", "10.9.9.9, garbage")],
    )
    .await;
    assert_eq!(body, "10.0.0.5|http|10.0.0.5");
}
