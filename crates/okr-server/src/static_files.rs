use crate::security::remember_inline_script_hashes;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

#[derive(Debug)]
pub struct WebDist {
    root: PathBuf,
    shell_cache: Mutex<Option<(SystemTime, String)>>,
}

impl WebDist {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let _ = std::fs::create_dir_all(&root);
        let dist = Self {
            root,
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

    /// Resolves a URL path to a file under web/dist with containment checks.
    /// index.html and "/" are never served by this helper (shell must go through the gate).
    pub fn resolve_static(&self, url_path: &str) -> Option<PathBuf> {
        let trimmed = url_path.trim_start_matches('/');
        if trimmed.is_empty() || trimmed == "index.html" {
            return None;
        }
        let relative = Path::new(trimmed);
        if relative.is_absolute()
            || relative.components().any(|c| {
                matches!(
                    c,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            return None;
        }
        let candidate = self.root.join(relative);
        if !candidate.is_file() {
            return None;
        }
        let canonical_root = self.root.canonicalize().ok()?;
        let canonical_candidate = candidate.canonicalize().ok()?;
        if !canonical_candidate.starts_with(&canonical_root) {
            return None;
        }
        Some(canonical_candidate)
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
