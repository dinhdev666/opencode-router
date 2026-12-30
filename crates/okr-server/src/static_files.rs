use crate::security::remember_inline_script_hashes;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

#[derive(Debug)]
pub struct WebDist {
    root: PathBuf,
    canonical_root: PathBuf,
    shell_cache: Mutex<Option<(SystemTime, String)>>,
}

impl WebDist {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let _ = std::fs::create_dir_all(&root);
        let canonical_root = root.canonicalize().unwrap_or_else(|_| root.clone());
        let dist = Self {
            root,
            canonical_root,
            shell_cache: Mutex::new(None),
        };
        let _ = dist.read_shell();
        dist
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Reads web/dist/index.html, refreshing the CSP inline-script hashes when it changes.
    pub fn read_shell(&self) -> Option<String> {
        let index = self.root.join("index.html");
        let meta = std::fs::metadata(&index).ok()?;
        let modified = meta.modified().ok()?;
        if let Ok(guard) = self.shell_cache.lock() {
            if let Some((cached_at, html)) = guard.as_ref() {
                if *cached_at == modified {
                    return Some(html.clone());
                }
            }
        }
        let html = std::fs::read_to_string(&index).ok()?;
        remember_inline_script_hashes(&html);
        if let Ok(mut guard) = self.shell_cache.lock() {
            *guard = Some((modified, html.clone()));
        }
        Some(html)
    }

    /// Validates a URL path and resolves it to a canonical regular file under web/dist.
    /// index.html and "/" are never served by this helper (shell must go through the gate).
    /// Dot-leading, empty, ".", ".." and other non-normal components are rejected up front
    /// because Path::components would otherwise silently fold CurDir/empty segments away.
    pub async fn resolve_static(&self, url_path: &str) -> Option<PathBuf> {
        let relative = safe_relative_path(url_path)?;
        self.contained_file(&self.root.join(relative)).await
    }

    /// Resolves a precompressed sibling (".br"/".gz") of an already contained asset.
    pub async fn resolve_precompressed(&self, base: &Path, extension: &str) -> Option<PathBuf> {
        let mut name = base.as_os_str().to_os_string();
        name.push(".");
        name.push(extension);
        self.contained_file(&PathBuf::from(name)).await
    }

    async fn contained_file(&self, candidate: &Path) -> Option<PathBuf> {
        let canonical = tokio::fs::canonicalize(candidate).await.ok()?;
        if !canonical.starts_with(&self.canonical_root) {
            return None;
        }
        let meta = tokio::fs::metadata(&canonical).await.ok()?;
        if !meta.is_file() {
            return None;
        }
        Some(canonical)
    }

    pub fn content_type(path: &Path) -> &'static str {
        match path
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str()
        {
            "html" => "text/html; charset=utf-8",
            "js" | "mjs" => "text/javascript; charset=utf-8",
            "css" => "text/css; charset=utf-8",
            "json" | "map" => "application/json",
            "svg" => "image/svg+xml",
            "png" => "image/png",
            "jpg" | "jpeg" => "image/jpeg",
            "ico" => "image/x-icon",
            "webp" => "image/webp",
            "woff" => "font/woff",
            "woff2" => "font/woff2",
            "ttf" => "font/ttf",
            "wasm" => "application/wasm",
            "txt" => "text/plain; charset=utf-8",
            _ => "application/octet-stream",
        }
    }

    pub fn fallback_html(&self) -> String {
        self.read_shell().unwrap_or_else(|| {
            "<!doctype html><html><head><meta charset=\"utf-8\"><title>OpenCode Router</title></head><body style=\"font-family:system-ui;background:#0a0a0a;color:#eee;padding:40px\"><h1>OpenCode Router</h1><p>The dashboard has not been built yet. Build crates/okr-web with Trunk to generate web/dist.</p><p>API endpoints: <code>/v1/chat/completions</code>, <code>/v1/responses</code>, <code>/v1/messages</code>, <code>/v1/embeddings</code>, <code>/v1/models</code></p></body></html>".to_string()
        })
    }
}

fn safe_relative_path(url_path: &str) -> Option<PathBuf> {
    let trimmed = url_path.trim_start_matches('/');
    if trimmed.is_empty() || trimmed == "index.html" {
        return None;
    }
    let mut relative = PathBuf::new();
    for segment in trimmed.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.starts_with('.')
            || segment.contains('\\')
        {
            return None;
        }
        relative.push(segment);
    }
    if relative.is_absolute()
        || relative
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return None;
    }
    Some(relative)
}

/// Long-lived cache for fingerprinted bundle paths; short-lived for root assets;
/// HTML is never cached so a rebuilt dashboard is picked up immediately.
pub fn cache_control(url_path: &str) -> &'static str {
    let path = url_path.trim_start_matches('/');
    if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else if path.to_ascii_lowercase().ends_with(".html") {
        "no-store"
    } else {
        "public, max-age=3600"
    }
}

/// Returns true when Accept-Encoding allows the given content coding (q>0).
pub fn accepts_encoding(accept_encoding: Option<&str>, coding: &str) -> bool {
    let Some(value) = accept_encoding else {
        return false;
    };
    let mut wildcard = false;
    for part in value.split(',') {
        let mut pieces = part.trim().split(';');
        let name = pieces.next().unwrap_or("").trim();
        let q = pieces
            .find_map(|p| {
                p.trim()
                    .strip_prefix("q=")
                    .map(|s| s.trim().parse::<f32>().ok())
            })
            .flatten()
            .unwrap_or(1.0);
        if name.eq_ignore_ascii_case(coding) {
            return q > 0.0;
        }
        if name == "*" {
            wildcard = q > 0.0;
        }
    }
    wildcard
}

fn etag_for(meta: &std::fs::Metadata, extension: Option<&str>) -> String {
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    match extension {
        Some(ext) => format!("\"{:x}-{:x}-{ext}\"", meta.len(), modified),
        None => format!("\"{:x}-{:x}\"", meta.len(), modified),
    }
}

fn etag_matches(if_none_match: &str, etag: &str) -> bool {
    if_none_match.split(',').any(|part| {
        let candidate = part.trim();
        candidate == "*"
            || candidate == etag
            || candidate
                .strip_prefix("W/")
                .is_some_and(|weak| weak == etag)
    })
}

/// Formats a timestamp as an IMF-fixdate (RFC 7231) without pulling in a date crate.
fn http_date(time: SystemTime) -> Option<String> {
    let secs = time.duration_since(SystemTime::UNIX_EPOCH).ok()?.as_secs();
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let (hour, minute, second) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let weekday = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"][days.rem_euclid(7) as usize];
    // Civil-from-days (Howard Hinnant) keeps this dependency-free.
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    let month_name = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ][(month - 1) as usize];
    Some(format!(
        "{weekday}, {day:02} {month_name} {year:04} {hour:02}:{minute:02}:{second:02} GMT"
    ))
}

pub async fn serve_file(
    web: &WebDist,
    url_path: &str,
    file: &Path,
    accept_encoding: Option<&str>,
    if_none_match: Option<&str>,
    head_only: bool,
) -> axum::response::Response {
    use axum::body::Body;
    use axum::http::{header, HeaderValue, StatusCode};
    use axum::response::Response;

    // Try the best available precompressed sibling (.br first, then .gz).
    let mut served = file.to_path_buf();
    let mut encoding: Option<&'static str> = None;
    for (coding, extension) in [("br", "br"), ("gzip", "gz")] {
        if accepts_encoding(accept_encoding, coding) {
            if let Some(variant) = web.resolve_precompressed(file, extension).await {
                served = variant;
                encoding = Some(coding);
                break;
            }
        }
    }
    let Ok(meta) = tokio::fs::metadata(&served).await else {
        return crate::asset_not_found();
    };
    if !meta.is_file() {
        return crate::asset_not_found();
    }
    let etag = etag_for(&meta, encoding.map(extension_for));
    let last_modified = meta.modified().ok().and_then(http_date);
    let cache = cache_control(url_path);

    let mut response = if if_none_match.is_some_and(|value| etag_matches(value, &etag)) {
        let mut response = Response::new(Body::empty());
        *response.status_mut() = StatusCode::NOT_MODIFIED;
        response
    } else {
        let body = if head_only {
            Body::empty()
        } else {
            match tokio::fs::read(&served).await {
                Ok(bytes) => Body::from(bytes),
                Err(_) => return crate::asset_not_found(),
            }
        };
        let mut response = Response::new(body);
        response.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static(WebDist::content_type(file)),
        );
        if let Ok(value) = HeaderValue::from_str(&meta.len().to_string()) {
            response.headers_mut().insert(header::CONTENT_LENGTH, value);
        }
        response
    };
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(&etag) {
        headers.insert(header::ETAG, value);
    }
    if let Some(value) = last_modified.and_then(|date| HeaderValue::from_str(&date).ok()) {
        headers.insert(header::LAST_MODIFIED, value);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache));
    headers.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    if let Some(coding) = encoding {
        headers.insert(header::CONTENT_ENCODING, HeaderValue::from_static(coding));
    }
    response
}

fn extension_for(coding: &str) -> &'static str {
    if coding == "br" {
        "br"
    } else {
        "gz"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_paths_reject_traversal_dotfiles_and_curdir() {
        assert!(safe_relative_path("/assets/app.js").is_some());
        assert!(safe_relative_path("favicon.ico").is_some());
        for bad in [
            "/",
            "/index.html",
            "/./index.html",
            "assets/./app.js",
            "assets/../index.html",
            "/.trunk-lock",
            "/assets/.env",
            "/assets//app.js",
            "/assets/app.js/",
            "/assets\\app.js",
            "/../secret",
        ] {
            assert!(safe_relative_path(bad).is_none(), "should reject {bad}");
        }
    }

    #[test]
    fn etag_matching_handles_lists_weak_and_wildcard() {
        assert!(etag_matches("\"abc\"", "\"abc\""));
        assert!(etag_matches("W/\"abc\"", "\"abc\""));
        assert!(etag_matches("\"other\", \"abc\"", "\"abc\""));
        assert!(etag_matches("*", "\"abc\""));
        assert!(!etag_matches("\"other\"", "\"abc\""));
    }

    #[test]
    fn accept_encoding_respects_q_values_and_wildcard() {
        assert!(accepts_encoding(Some("gzip, br"), "br"));
        assert!(accepts_encoding(Some("gzip;q=0.8, br;q=1.0"), "br"));
        assert!(!accepts_encoding(Some("br;q=0"), "br"));
        assert!(!accepts_encoding(Some("gzip"), "br"));
        assert!(!accepts_encoding(None, "br"));
        assert!(accepts_encoding(Some("*"), "gzip"));
        assert!(!accepts_encoding(Some("*;q=0"), "gzip"));
    }

    #[test]
    fn http_date_formats_imf_fixdate() {
        // 1994-11-06 08:49:37 UTC
        let time = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(784_111_777);
        assert_eq!(
            http_date(time).as_deref(),
            Some("Sun, 06 Nov 1994 08:49:37 GMT")
        );
        assert_eq!(
            http_date(SystemTime::UNIX_EPOCH).as_deref(),
            Some("Thu, 01 Jan 1970 00:00:00 GMT")
        );
    }

    #[test]
    fn cache_control_classes() {
        assert!(cache_control("/assets/app.js").contains("immutable"));
        assert_eq!(cache_control("/dashboard.html"), "no-store");
        assert_eq!(cache_control("/favicon.ico"), "public, max-age=3600");
    }
}
