//! Routing, health, dashboard shell, admin auth gates and cookie flags.

use crate::harness::{Harness, CORS_ORIGIN, MOCK_KEY, MODEL};
use crate::http::{self, BoxError, Res};
use crate::report::Reporter;

fn err_code(body: &serde_json::Value) -> &str {
    body["error"]["code"].as_str().unwrap_or("")
}

pub async fn run(h: &Harness, r: &mut Reporter) {
    r.check("GET /health", || async {
        let response = h.http_get("/health", &[]).await?;
        let body = response.json()?;
        crate::http::require(body["status"] == "ok", format!("unexpected body {body}"))?;
        Ok::<_, BoxError>(format!("name={}", body["name"].as_str().unwrap_or("")))
    })
    .await;

    r.check("GET /health reports a live uptimeMs", || async {
        let body = h.http_get("/health", &[]).await?.json()?;
        let uptime_ms = body["uptimeMs"].as_u64().unwrap_or(0);
        let started_at = body["startedAt"].as_u64().unwrap_or(0);
        let now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        crate::http::require(uptime_ms > 0, format!("uptimeMs={uptime_ms}"))?;
        crate::http::require(started_at > 0, format!("startedAt={started_at}"))?;
        crate::http::require(
            uptime_ms <= now_ms.saturating_sub(started_at) + 1_000,
            "uptimeMs is not derived from startedAt",
        )?;
        Ok::<_, BoxError>(format!("uptimeMs={uptime_ms}"))
    })
    .await;

    r.check(
        "GET / redirects to /dashboard, which redirects to /login when signed out",
        || async {
            let root = h.http_get("/", &[]).await?;
            crate::http::require(
                root.status == 302,
                format!("expected 302 from /, got {}", root.status),
            )?;
            crate::http::require(
                root.header("location").as_deref() == Some("/dashboard"),
                format!("location {:?}", root.header("location")),
            )?;
            let dashboard = h.http_get("/dashboard", &[]).await?;
            crate::http::require(
                dashboard.status == 302,
                format!("expected 302 from /dashboard, got {}", dashboard.status),
            )?;
            crate::http::require(
                dashboard.header("location").as_deref() == Some("/login"),
                format!("location {:?}", dashboard.header("location")),
            )?;
            Ok::<_, BoxError>("302 / → /dashboard → /login".to_string())
        },
    )
    .await;

    r.check("login page serves the built dashboard shell", || async {
        let response = h.http_get("/login", &[]).await?;
        let content_type = response.header("content-type").unwrap_or_default();
        let html = response.text();
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(
            content_type.contains("text/html"),
            format!("content-type {content_type}"),
        )?;
        crate::http::require(
            html.contains("/okr-web.js") || html.contains("/boot.js") || html.contains("/assets/"),
            "dashboard HTML does not reference built assets",
        )?;
        crate::http::require(!html.trim().is_empty(), "dashboard HTML is empty")?;
        Ok::<_, BoxError>(format!("{content_type}, {} bytes", html.len()))
    })
    .await;

    r.check("dashboard assets are served", || async {
        let html = h.http_get("/login", &[]).await?.text();
        let asset = regex::Regex::new(r"(/assets/[A-Za-z0-9._-]+\.js|/okr-web\.js|/boot\.js)")
            .unwrap()
            .find(&html)
            .map(|m| m.as_str().to_string());
        let asset = asset.ok_or("no JS asset referenced in index.html")?;
        for referenced in [asset.as_str(), "/styles.css"] {
            let response = h.http_get(referenced, &[]).await?;
            crate::http::require(
                response.ok(),
                format!("asset {referenced} → {}", response.status),
            )?;
        }
        if html.contains("/okr-web_bg.wasm") {
            let wasm = h.http_get("/okr-web_bg.wasm", &[]).await?;
            crate::http::require(wasm.ok(), format!("wasm → {}", wasm.status))?;
        }
        Ok::<_, BoxError>(asset)
    })
    .await;

    r.check("admin API rejects unauthenticated request", || async {
        let response = h.admin_raw("GET", "/bootstrap", None, false, &[]).await?;
        crate::http::require(
            response.status == 401,
            format!("expected 401, got {}", response.status),
        )?;
        Ok::<_, BoxError>("401 unauthorized".to_string())
    })
    .await;

    r.check("login rejects wrong password", || async {
        let response = h
            .admin_raw(
                "POST",
                "/login",
                Some(&serde_json::json!({"password": "nope"})),
                false,
                &[],
            )
            .await?;
        crate::http::require(
            response.status == 401,
            format!("expected 401, got {}", response.status),
        )?;
        Ok::<_, BoxError>("401 as expected".to_string())
    })
    .await;

    r.check("login accepts default password 123456", || async {
        let response = h.login("123456").await?;
        crate::http::require(response.ok(), format!("status {}", response.status))?;
        crate::http::require(!h.cookie().is_empty(), "session cookie not stored")?;
        Ok::<_, BoxError>("session cookie issued".to_string())
    })
    .await;

    r.check(
        "session cookie carries HttpOnly, SameSite=Lax, Path=/ and Max-Age",
        || async {
            let response = h.login("123456").await?;
            let set_cookie = response.header("set-cookie");
            crate::http::require(response.ok(), format!("login failed: {}", response.status))?;
            let sc = set_cookie.as_deref();
            crate::http::require(
                http::cookie_attribute(sc, "HttpOnly")? == Some(String::new()),
                format!("HttpOnly missing: {set_cookie:?}"),
            )?;
            crate::http::require(
                http::cookie_attribute(sc, "SameSite")?
                    .map(|v| v.eq_ignore_ascii_case("lax"))
                    .unwrap_or(false),
                format!("SameSite=Lax missing: {set_cookie:?}"),
            )?;
            crate::http::require(
                http::cookie_attribute(sc, "Path")? == Some("/".to_string()),
                format!("Path=/ missing: {set_cookie:?}"),
            )?;
            let max_age: i64 = http::cookie_attribute(sc, "Max-Age")?
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            crate::http::require(
                max_age > 600_000,
                format!("Max-Age missing/too small: {set_cookie:?}"),
            )?;
            crate::http::require(
                http::cookie_attribute(sc, "Secure")?.is_none(),
                format!("plain-http login must not set Secure: {set_cookie:?}"),
            )?;
            Ok::<_, BoxError>(format!("HttpOnly, SameSite=Lax, Max-Age={max_age}"))
        },
    )
    .await;

    r.check(
        "Secure cookie requires a trusted x-forwarded-proto",
        || async {
            let mut detail = String::new();
            let alt = h.start_alt(&[("TRUST_PROXY", "true")]).await?;
            let first = async {
                let response = alt
                    .post_json(
                        "/admin/api/login",
                        &serde_json::json!({"password": "123456"}),
                        &[("x-forwarded-proto", "https")],
                    )
                    .await?;
                crate::http::require(
                    response.ok(),
                    format!("trusted login failed: {}", response.status),
                )?;
                crate::http::require(
                    http::cookie_attribute(response.header("set-cookie").as_deref(), "Secure")?
                        == Some(String::new()),
                    format!(
                        "TRUST_PROXY=true + x-forwarded-proto=https must set Secure: {:?}",
                        response.header("set-cookie")
                    ),
                )?;
                Ok::<_, BoxError>(())
            }
            .await;
            alt.stop().await;
            first?;
            detail.push_str("trusted proxy → Secure");

            let alt = h.start_alt(&[]).await?;
            let second = async {
                let response = alt
                    .post_json(
                        "/admin/api/login",
                        &serde_json::json!({"password": "123456"}),
                        &[("x-forwarded-proto", "https")],
                    )
                    .await?;
                crate::http::require(
                    response.ok(),
                    format!("untrusted login failed: {}", response.status),
                )?;
                crate::http::require(
                    http::cookie_attribute(response.header("set-cookie").as_deref(), "Secure")?
                        .is_none(),
                    format!(
                        "untrusted x-forwarded-proto must not set Secure: {:?}",
                        response.header("set-cookie")
                    ),
                )?;
                Ok::<_, BoxError>(())
            }
            .await;
            alt.stop().await;
            second?;
            detail.push_str(", no TRUST_PROXY → no Secure");
            Ok::<_, BoxError>(detail)
        },
    )
    .await;

    r.check("dashboard becomes reachable after login", || async {
        let cookie = h.cookie();
        let response = h
            .http_get("/dashboard/overview", &[("cookie", &cookie)])
            .await?;
        let html = response.text();
        crate::http::require(
            response.status == 200,
            format!("expected 200 after login, got {}", response.status),
        )?;
        crate::http::require(
            html.contains("/okr-web.js") || html.contains("/boot.js") || html.contains("/assets/"),
            "authenticated dashboard shell missing",
        )?;
        Ok::<_, BoxError>("200 dashboard shell with session".to_string())
    })
    .await;

    r.check("gateway rejects request when no API key exists", || async {
        let response = h
            .gateway_key(
                "/v1/chat/completions",
                None,
                serde_json::json!({"model": MODEL, "messages": []}),
            )
            .await?;
        let body = response.json()?;
        crate::http::require(
            response.status == 401,
            format!("expected 401, got {}", response.status),
        )?;
        crate::http::require(
            err_code(&body) == "no_api_key_configured",
            format!("unexpected code {}", err_code(&body)),
        )?;
        Ok::<_, BoxError>("no_api_key_configured".to_string())
    })
    .await;

    r.check("bootstrap reports setup needed", || async {
        let body = h.get("/bootstrap").await?;
        crate::http::require(
            body["gatewayReady"] == false,
            "gatewayReady should be false",
        )?;
        crate::http::require(
            body["hasProviders"] == false,
            "hasProviders should be false",
        )?;
        crate::http::require(body["hasApiKeys"] == false, "hasApiKeys should be false")?;
        Ok::<_, BoxError>("gatewayReady=false".to_string())
    })
    .await;

    // Keep unused constants imported for sibling scenarios that import from here.
    let _ = (CORS_ORIGIN, MOCK_KEY);
    let _: Res<()> = Ok(());
}
