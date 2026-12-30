use super::env_example::{check_env_example_parity, load_env_example, EnvParityOptions};
use super::{
    expectation_failure, registration_failures, report_self_test, unknown_invert_failure,
    SelfTestOutcome,
};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Path, PathBuf};

pub const DOC_FILES: [&str; 2] = ["docs/SPEC.md", "docs/API.md"];
const CONFIG_FILE: &str = "crates/okr-core/src/config.rs";
const SETTINGS_FILE: &str = "crates/okr-core/src/settings.rs";
const GATEWAY_PROXY_FILE: &str = "crates/okr-gateway/src/proxy.rs";
const GATEWAY_ROUTER_FILE: &str = "crates/okr-gateway/src/router.rs";
/// Server crates whose sources are scanned for env reads and Axum route registrations.
/// Tooling crates (okr-tools, okr-e2e, okr-web) are deliberately out of scope: their
/// harness knobs are documented in README/AGENTS, not in .env.example or docs/SPEC.md.
const SERVER_SOURCE_DIRS: [&str; 4] = [
    "crates/okr-core/src",
    "crates/okr-gateway/src",
    "crates/okr-admin/src",
    "crates/okr-server/src",
];
const ADMIN_PREFIX: &str = "/admin/api";
const ADMIN_SOURCE_PREFIX: &str = "crates/okr-admin/";
const AREA_PATHS: [&str; 4] = ["/v1", "/v1/", "/admin/api", "/admin/api/"];
const ROUTE_METHODS: [&str; 8] = [
    "GET", "POST", "PUT", "PATCH", "DELETE", "ALL", "HEAD", "OPTIONS",
];
/// `.env.example` entries that are runtime variables, not `loadConfig()` inputs.
pub const RUNTIME_ONLY_ENV_KEYS: [&str; 1] = ["NODE_ENV"];
/// Env knobs read only by the container healthcheck subcommand, not part of the
/// documented server configuration surface.
const TOOLING_ONLY_ENV_KEYS: [&str; 1] = ["HEALTHCHECK_HOST"];
pub const MIN_DOCUMENTED_DEFAULTS: usize = 4;
const TRUST_PROXY_DEFAULT_CONSTANT: &str = "TRUST_PROXY_DEFAULT";
pub const MIN_DOCUMENTED_SETTINGS: usize = 12;
pub const MIN_DOC_SELF_TEST_CASES: usize = 20;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteEntry {
    pub method: String,
    pub path: String,
    pub file: String,
}

#[derive(Debug, Clone)]
pub struct Finding {
    pub group: String,
    pub message: String,
}

#[derive(Debug, Clone, Default)]
pub struct Checked {
    pub env_vars: usize,
    pub settings_keys: usize,
    pub documented_settings: usize,
    pub routes: usize,
    pub documented_paths: usize,
    pub env_example_keys: usize,
    pub documented_defaults: usize,
}

#[derive(Debug, Clone)]
pub struct CheckResult {
    pub findings: Vec<Finding>,
    pub checked: Checked,
}

fn read_file(root: &Path, rel: &str) -> Result<String, String> {
    let path = root.join(rel);
    std::fs::read_to_string(&path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            format!(
                "ENOENT: no such file or directory, open '{}'",
                path.display()
            )
        } else {
            format!("{}: {err}", path.display())
        }
    })
}

/* ------------------------------------------------------------------ source scan */

fn list_rust_files(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return files;
    };
    let mut entries: Vec<_> = entries.filter_map(|e| e.ok()).collect();
    entries.sort_by_key(|entry| entry.file_name());
    for entry in entries {
        let path = entry.path();
        if path.is_dir() {
            files.extend(list_rust_files(&path));
        } else if path.is_file() && path.extension().and_then(|e| e.to_str()) == Some("rs") {
            files.push(path);
        }
    }
    files
}

fn relative_slash(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|c| c.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("/")
}

/// Reads every env var name used by the server crates: direct
/// `std::env::var("NAME")` reads plus the `env_bool`/`env_int`/`env_nonempty` helpers.
pub fn collect_env_var_usage(root: &Path) -> BTreeMap<String, String> {
    let direct = regex::Regex::new(r#"(?:std::)?env::var(?:_os)?\(\s*"([A-Z][A-Z0-9_]*)"\s*\)"#)
        .expect("direct env regex");
    let helper = regex::Regex::new(r#"\benv_(?:bool|int|nonempty)\(\s*"([A-Z][A-Z0-9_]*)"\s*[,)]"#)
        .expect("helper env regex");
    let mut usage = BTreeMap::new();
    for dir in SERVER_SOURCE_DIRS {
        for file in list_rust_files(&root.join(dir)) {
            let rel = relative_slash(root, &file);
            let Ok(text) = std::fs::read_to_string(&file) else {
                continue;
            };
            for (index, line) in text.split('\n').enumerate() {
                for re in [&direct, &helper] {
                    for caps in re.captures_iter(line) {
                        let name = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        if TOOLING_ONLY_ENV_KEYS.contains(&name) {
                            continue;
                        }
                        usage
                            .entry(name.to_string())
                            .or_insert_with(|| format!("{rel}:{}", index + 1));
                    }
                }
            }
        }
    }
    usage
}

/// Literal `const NAME: T = <literal>;` values declared by the config/settings crates.
fn collect_constants(root: &Path) -> Result<BTreeMap<String, String>, String> {
    let re =
        regex::Regex::new(r"(?m)(?:pub\s+)?const\s+([A-Z][A-Z0-9_]*)\s*:\s*[^=;\n]+=\s*([^;\n]+);")
            .expect("const regex");
    let mut constants = BTreeMap::new();
    for rel in [CONFIG_FILE, SETTINGS_FILE] {
        let Ok(text) = std::fs::read_to_string(root.join(rel)) else {
            continue;
        };
        for caps in re.captures_iter(&text) {
            let name = caps.get(1).map(|m| m.as_str()).unwrap_or("");
            let raw = caps.get(2).map(|m| m.as_str()).unwrap_or("").trim();
            if let Some(value) = literal_token(raw) {
                constants.insert(name.to_string(), value);
            }
        }
    }
    Ok(constants)
}

/// The `DEFAULT_SETTINGS_ENTRIES` array block in `crates/okr-core/src/settings.rs`.
fn read_default_settings_block(root: &Path) -> Result<String, String> {
    let text = read_file(root, SETTINGS_FILE)?;
    let Some(start) = text.find("DEFAULT_SETTINGS_ENTRIES") else {
        return Err(format!(
            "DEFAULT_SETTINGS_ENTRIES not found in {SETTINGS_FILE}"
        ));
    };
    let Some(end_rel) = text[start..].find("];") else {
        return Err(format!(
            "DEFAULT_SETTINGS_ENTRIES block is not terminated in {SETTINGS_FILE}"
        ));
    };
    Ok(text[start..start + end_rel].to_string())
}

fn default_settings_entries(block: &str) -> Vec<(String, String)> {
    let re = regex::Regex::new(r#"\(\s*"([a-z][a-z0-9_]*)"\s*,\s*"([^"]*)"\s*\)"#)
        .expect("setting entry regex");
    re.captures_iter(block)
        .map(|caps| {
            (
                caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string(),
                caps.get(2).map(|m| m.as_str()).unwrap_or("").to_string(),
            )
        })
        .collect()
}

/// Keys of `DEFAULT_SETTINGS_ENTRIES` plus the bookkeeping keys `known_setting_keys()`
/// adds (the `SETTING_*` constants and any literal `insert` calls in its body).
pub fn collect_setting_keys(root: &Path) -> Result<Vec<String>, String> {
    let block = read_default_settings_block(root)?;
    let mut keys: BTreeSet<String> = default_settings_entries(&block)
        .into_iter()
        .map(|(key, _)| key)
        .collect();
    let constants = collect_constants(root)?;
    for (name, value) in &constants {
        if name.starts_with("SETTING_")
            && value
                .bytes()
                .next()
                .map(|b| b.is_ascii_lowercase())
                .unwrap_or(false)
            && value
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        {
            keys.insert(value.clone());
        }
    }
    let text = read_file(root, SETTINGS_FILE)?;
    if let Some(fn_start) = text.find("fn known_setting_keys") {
        if let Some(open) = text[fn_start..].find('{') {
            let body_start = fn_start + open + 1;
            let mut depth = 1usize;
            let mut body_end = text.len();
            for (idx, ch) in text[body_start..].char_indices() {
                match ch {
                    '{' => depth += 1,
                    '}' => {
                        depth -= 1;
                        if depth == 0 {
                            body_end = body_start + idx;
                            break;
                        }
                    }
                    _ => {}
                }
            }
            let body = &text[body_start..body_end];
            let insert_re =
                regex::Regex::new(r#"insert\(\s*(?:"([a-z][a-z0-9_]*)"|([A-Z][A-Z0-9_]*))"#)
                    .expect("known key regex");
            for caps in insert_re.captures_iter(body) {
                if let Some(literal) = caps.get(1) {
                    keys.insert(literal.as_str().to_string());
                } else if let Some(const_name) = caps.get(2) {
                    if let Some(value) = constants.get(const_name.as_str()) {
                        keys.insert(value.clone());
                    }
                }
            }
        }
    }
    Ok(keys.into_iter().collect())
}

/// Literal `name → value` pairs of `DEFAULT_SETTINGS_ENTRIES`.
pub fn collect_setting_defaults(root: &Path) -> Result<BTreeMap<String, String>, String> {
    let block = read_default_settings_block(root)?;
    Ok(default_settings_entries(&block).into_iter().collect())
}

fn parse_quoted(text: &str, pos: usize) -> Option<(String, usize)> {
    let rest = text.get(pos..)?;
    let mut chars = rest.chars();
    let quote = chars.next()?;
    if quote != '\'' && quote != '"' && quote != '\x60' {
        return None;
    }
    let mut value = String::new();
    let mut offset = pos + quote.len_utf8();
    while let Some(c) = text[offset..].chars().next() {
        let size = c.len_utf8();
        if c == '\\' {
            let next = text[offset + size..].chars().next()?;
            value.push(c);
            value.push(next);
            offset += size + next.len_utf8();
            continue;
        }
        if c == quote {
            return Some((value, offset + size));
        }
        value.push(c);
        offset += size;
    }
    None
}

fn literal_token(token: &str) -> Option<String> {
    let mut text = token.trim().to_string();
    while text.ends_with(')') || text.ends_with(']') {
        text.pop();
        text = text.trim_end().to_string();
    }
    if let Some(inner) = parse_quoted(&text, 0) {
        if inner.1 == text.len() {
            return Some(inner.0);
        }
        return None;
    }
    let int_re = regex::Regex::new(r"^-?[0-9][0-9_]*$").ok()?;
    if int_re.is_match(&text) {
        let cleaned: String = text.chars().filter(|c| *c != '_').collect();
        let value: i128 = cleaned.parse().ok()?;
        return Some(value.to_string());
    }
    if text == "true" || text == "false" {
        return Some(text);
    }
    let arith_re = regex::Regex::new(r"^[-0-9_*+/()\s]+$").ok()?;
    if arith_re.is_match(&text) && text.chars().any(|c| c.is_ascii_digit()) {
        let expr: String = text.chars().filter(|c| *c != '_').collect();
        if let Some(value) = eval_arithmetic(&expr) {
            if value.is_finite() {
                return Some(js_number_string(value));
            }
        }
    }
    None
}

fn js_number_string(value: f64) -> String {
    if value == 0.0 {
        return "0".to_string();
    }
    if value.fract() == 0.0 && value.abs() < 1e21 {
        return format!("{value:.0}");
    }
    format!("{value}")
}

fn eval_arithmetic(expr: &str) -> Option<f64> {
    struct Parser<'a> {
        chars: Vec<char>,
        pos: usize,
        _marker: std::marker::PhantomData<&'a ()>,
    }
    impl<'a> Parser<'a> {
        fn new(expr: &'a str) -> Self {
            Self {
                chars: expr.chars().collect(),
                pos: 0,
                _marker: std::marker::PhantomData,
            }
        }
        fn skip_ws(&mut self) {
            while self
                .chars
                .get(self.pos)
                .map(|c| c.is_whitespace())
                .unwrap_or(false)
            {
                self.pos += 1;
            }
        }
        fn parse_expr(&mut self) -> Option<f64> {
            let mut value = self.parse_term()?;
            loop {
                self.skip_ws();
                match self.chars.get(self.pos) {
                    Some('+') => {
                        self.pos += 1;
                        value += self.parse_term()?;
                    }
                    Some('-') => {
                        self.pos += 1;
                        value -= self.parse_term()?;
                    }
                    _ => break,
                }
            }
            Some(value)
        }
        fn parse_term(&mut self) -> Option<f64> {
            let mut value = self.parse_unary()?;
            loop {
                self.skip_ws();
                match self.chars.get(self.pos) {
                    Some('*') => {
                        self.pos += 1;
                        value *= self.parse_unary()?;
                    }
                    Some('/') => {
                        self.pos += 1;
                        value /= self.parse_unary()?;
                    }
                    _ => break,
                }
            }
            Some(value)
        }
        fn parse_unary(&mut self) -> Option<f64> {
            self.skip_ws();
            match self.chars.get(self.pos) {
                Some('+') => {
                    self.pos += 1;
                    self.parse_unary()
                }
                Some('-') => {
                    self.pos += 1;
                    Some(-self.parse_unary()?)
                }
                _ => self.parse_primary(),
            }
        }
        fn parse_primary(&mut self) -> Option<f64> {
            self.skip_ws();
            match self.chars.get(self.pos) {
                Some('(') => {
                    self.pos += 1;
                    let value = self.parse_expr()?;
                    self.skip_ws();
                    if self.chars.get(self.pos) != Some(&')') {
                        return None;
                    }
                    self.pos += 1;
                    Some(value)
                }
                Some(c) if c.is_ascii_digit() => {
                    let start = self.pos;
                    while self
                        .chars
                        .get(self.pos)
                        .map(|c| c.is_ascii_digit())
                        .unwrap_or(false)
                    {
                        self.pos += 1;
                    }
                    let text: String = self.chars[start..self.pos].iter().collect();
                    text.parse::<f64>().ok()
                }
                _ => None,
            }
        }
    }
    let mut parser = Parser::new(expr);
    let value = parser.parse_expr()?;
    parser.skip_ws();
    if parser.pos != parser.chars.len() {
        return None;
    }
    Some(value)
}

/// Resolves a Rust default expression: string/int/bool literal, arithmetic, or a
/// `const` name with an optional `.to_string()` suffix.
fn resolve_value_expr(expr: &str, constants: &BTreeMap<String, String>) -> Option<String> {
    let mut text = expr.trim().to_string();
    loop {
        if let Some(stripped) = text.strip_suffix(".to_string()") {
            text = stripped.trim_end().to_string();
            continue;
        }
        if let Some(stripped) = text.strip_prefix("String::from(") {
            if let Some(inner) = stripped.strip_suffix(')') {
                text = inner.trim().to_string();
                continue;
            }
        }
        break;
    }
    if let Some(value) = literal_token(&text) {
        return Some(value);
    }
    constants.get(&text).cloned()
}

/// Captures the content inside parentheses starting just after the opening `(`.
fn capture_parens(text: &str, start: usize) -> Option<(String, usize)> {
    let mut depth = 1usize;
    let mut index = start;
    let mut in_string: Option<char> = None;
    let mut escaped = false;
    while index < text.len() {
        let ch = text[index..].chars().next()?;
        let size = ch.len_utf8();
        if let Some(quote) = in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == quote {
                in_string = None;
            }
            index += size;
            continue;
        }
        match ch {
            '"' | '\'' => in_string = Some(ch),
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return Some((text[start..index].to_string(), index + size));
                }
            }
            _ => {}
        }
        index += size;
    }
    None
}

/// Literal defaults declared by the Rust config module, keyed by env var name.
pub fn collect_config_defaults(root: &Path) -> Result<BTreeMap<String, String>, String> {
    let raw = read_file(root, CONFIG_FILE)?;
    let text = raw
        .split('\n')
        .filter(|line| !line.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    let constants = collect_constants(root)?;
    let mut defaults: BTreeMap<String, String> = BTreeMap::new();

    let var_re = regex::Regex::new(r#"std::env::var\("([A-Z][A-Z0-9_]*)"\)"#).expect("var regex");
    for m in var_re.find_iter(&text) {
        let name = text[m.start()..m.end()]
            .split('"')
            .nth(1)
            .unwrap_or("")
            .to_string();
        // TRUST_PROXY's default is the exported TRUST_PROXY_DEFAULT constant, not the
        // intermediate empty string the parser helper uses.
        if name == "TRUST_PROXY" {
            continue;
        }
        let after = &text[m.end()..];
        let trimmed = after.trim_start();
        let pos = m.end() + (after.len() - trimmed.len());
        if trimmed.starts_with(".unwrap_or_else(") {
            let open = pos + ".unwrap_or_else(".len();
            if let Some((inner, _)) = capture_parens(&text, open) {
                let expr = inner.trim_start().strip_prefix("|_|").unwrap_or("").trim();
                if let Some(value) = resolve_value_expr(expr, &constants) {
                    defaults.insert(name, value);
                }
            }
        } else if trimmed.starts_with(".unwrap_or(") {
            let open = pos + ".unwrap_or(".len();
            if let Some((inner, _)) = capture_parens(&text, open) {
                if let Some(value) = resolve_value_expr(inner.trim(), &constants) {
                    defaults.insert(name, value);
                }
            }
        } else if trimmed.starts_with(".unwrap_or_default()") {
            defaults.insert(name, String::new());
        }
    }

    let helper_re =
        regex::Regex::new(r#"\benv_(bool|int)\(\s*"([A-Z][A-Z0-9_]*)"\s*,\s*([^)]+)\)"#)
            .expect("helper default regex");
    for caps in helper_re.captures_iter(&text) {
        let name = caps.get(2).map(|m| m.as_str()).unwrap_or("");
        if name == "TRUST_PROXY" {
            continue;
        }
        let expr = caps.get(3).map(|m| m.as_str()).unwrap_or("").trim();
        if let Some(value) = resolve_value_expr(expr, &constants) {
            defaults.insert(name.to_string(), value);
        }
    }

    if !defaults.contains_key("TRUST_PROXY") {
        if let Some(value) = constants.get(TRUST_PROXY_DEFAULT_CONSTANT) {
            defaults.insert("TRUST_PROXY".to_string(), value.clone());
        } else if text.contains("std::env::var(\"TRUST_PROXY\")") {
            return Err(format!(
                "TRUST_PROXY is read by {CONFIG_FILE} but the {TRUST_PROXY_DEFAULT_CONSTANT} default could not be parsed"
            ));
        }
    }

    Ok(defaults)
}

/* --------------------------------------------------------------------- routes */

fn add_route(
    entries: &mut Vec<RouteEntry>,
    seen: &mut HashSet<String>,
    method: &str,
    path: &str,
    file: &str,
) {
    if !path.starts_with('/') {
        return;
    }
    if !ROUTE_METHODS.contains(&method) {
        return;
    }
    let key = format!("{method} {path}");
    if seen.insert(key) {
        entries.push(RouteEntry {
            method: method.to_string(),
            path: path.to_string(),
            file: file.to_string(),
        });
    }
}

/// Captures text from `start` up to the `)` that closes the enclosing call
/// (parentheses/strings tracked), returning the inner text and the index after `)`.
fn capture_call_args(text: &str, start: usize) -> (String, usize) {
    let mut depth = 0usize;
    let mut index = start;
    let mut in_string: Option<char> = None;
    let mut escaped = false;
    while index < text.len() {
        let ch = text[index..].chars().next().unwrap_or('\0');
        let size = ch.len_utf8().max(1);
        if let Some(quote) = in_string {
            if escaped {
                escaped = false;
            } else if ch == '\\' {
                escaped = true;
            } else if ch == quote {
                in_string = None;
            }
            index += size;
            continue;
        }
        match ch {
            '"' | '\'' => in_string = Some(ch),
            '(' => depth += 1,
            ')' => {
                if depth == 0 {
                    return (text[start..index].to_string(), index + size);
                }
                depth -= 1;
            }
            _ => {}
        }
        index += size;
    }
    (text[start..].to_string(), text.len())
}

fn parse_route_methods(expr: &str) -> Vec<String> {
    let re = regex::Regex::new(r"\b(get|post|put|patch|delete|head|options|any)\s*\(")
        .expect("method regex");
    let mut methods = Vec::new();
    for caps in re.captures_iter(expr) {
        let raw = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let method = if raw == "any" {
            "ALL".to_string()
        } else {
            raw.to_ascii_uppercase()
        };
        if !methods.contains(&method) {
            methods.push(method);
        }
    }
    methods
}

/// Parses Axum `.route("/path", get(handler).post(handler2))` registrations.
fn collect_axum_route_calls(
    rel: &str,
    text: &str,
    entries: &mut Vec<RouteEntry>,
    seen: &mut HashSet<String>,
) {
    let needle = ".route(";
    let mut search = 0usize;
    while let Some(found) = text[search..].find(needle) {
        let call_start = search + found;
        let line_start = text[..call_start].rfind('\n').map(|i| i + 1).unwrap_or(0);
        if text[line_start..call_start].contains("//") {
            search = call_start + needle.len();
            continue;
        }
        let mut pos = call_start + needle.len();
        while text[pos..]
            .chars()
            .next()
            .map(|c| c.is_whitespace())
            .unwrap_or(false)
        {
            pos += text[pos..]
                .chars()
                .next()
                .map(|c| c.len_utf8())
                .unwrap_or(1);
        }
        let Some((path, after_path)) = parse_quoted(text, pos) else {
            search = call_start + needle.len();
            continue;
        };
        let rest = text[after_path..].trim_start();
        if !rest.starts_with(',') {
            search = call_start + needle.len();
            continue;
        }
        let arg_start = after_path + (text[after_path..].len() - rest.len()) + 1;
        let (expr, end) = capture_call_args(text, arg_start);
        for method in parse_route_methods(&expr) {
            add_route(entries, seen, &method, &path, rel);
        }
        search = end.max(call_start + needle.len());
    }
}

fn parse_method_list(raw: &str) -> Vec<String> {
    let re = regex::Regex::new(r#""([A-Za-z]+)""#).expect("method list regex");
    let mut methods: Vec<String> = Vec::new();
    for caps in re.captures_iter(raw) {
        let method = caps
            .get(1)
            .map(|m| m.as_str())
            .unwrap_or("")
            .to_ascii_uppercase();
        if ROUTE_METHODS.contains(&method.as_str()) && !methods.contains(&method) {
            methods.push(method);
        }
    }
    // Fastify-style: a documented GET route also covers the automatic HEAD handler;
    // docs never document HEAD separately.
    if methods.iter().any(|m| m == "GET") {
        methods.retain(|m| m != "HEAD");
    }
    methods
}

/// Gateway concrete routes live in `PROXY_ROUTES` (proxy.rs) and `known_methods_for`
/// (router.rs); the Axum router mounts them behind a `/v1/{*rest}` catch-all.
fn collect_gateway_routes(
    root: &Path,
    entries: &mut Vec<RouteEntry>,
    seen: &mut HashSet<String>,
) -> Result<(), String> {
    if let Ok(text) = read_file(root, GATEWAY_PROXY_FILE) {
        if let Some(block_start) = text.find("PROXY_ROUTES") {
            let block_end = text[block_start..]
                .find("];")
                .map(|i| block_start + i)
                .unwrap_or(text.len());
            let block = &text[block_start..block_end];
            let re = regex::Regex::new(r#"\broute\(\s*"(/v1/[^"]+)""#).expect("proxy route regex");
            for caps in re.captures_iter(block) {
                if let Some(path) = caps.get(1) {
                    add_route(entries, seen, "POST", path.as_str(), GATEWAY_PROXY_FILE);
                }
            }
        }
    }
    if let Ok(text) = read_file(root, GATEWAY_ROUTER_FILE) {
        if let Some(fn_start) = text.find("fn known_methods_for") {
            if let Some(open) = text[fn_start..].find('{') {
                let body_start = fn_start + open + 1;
                let mut depth = 1usize;
                let mut body_end = text.len();
                for (idx, ch) in text[body_start..].char_indices() {
                    match ch {
                        '{' => depth += 1,
                        '}' => {
                            depth -= 1;
                            if depth == 0 {
                                body_end = body_start + idx;
                                break;
                            }
                        }
                        _ => {}
                    }
                }
                let body = &text[body_start..body_end];
                let arm_re =
                    regex::Regex::new(r#"(?s)((?:"[^"]+"\s*\|?\s*)+)=>\s*Some\(&\[([^\]]*)\]\)"#)
                        .expect("known methods arm regex");
                let path_re = regex::Regex::new(r#""([^"]+)""#).expect("path regex");
                for caps in arm_re.captures_iter(body) {
                    let chain = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    let methods = parse_method_list(caps.get(2).map(|m| m.as_str()).unwrap_or(""));
                    for path_caps in path_re.captures_iter(chain) {
                        let path = path_caps.get(1).map(|m| m.as_str()).unwrap_or("");
                        for method in &methods {
                            add_route(entries, seen, method, path, GATEWAY_ROUTER_FILE);
                        }
                    }
                }
                let wild_re = regex::Regex::new(
                    r#"(?s)starts_with\(\s*"([^"]+)"\s*\)\s*=>\s*Some\(&\[([^\]]*)\]\)"#,
                )
                .expect("known methods wildcard regex");
                for caps in wild_re.captures_iter(body) {
                    let base = caps.get(1).map(|m| m.as_str()).unwrap_or("");
                    let methods = parse_method_list(caps.get(2).map(|m| m.as_str()).unwrap_or(""));
                    let path = if base.ends_with('/') {
                        format!("{base}{{*rest}}")
                    } else {
                        format!("{base}/{{*rest}}")
                    };
                    for method in &methods {
                        add_route(entries, seen, method, &path, GATEWAY_ROUTER_FILE);
                    }
                }
            }
        }
    }
    Ok(())
}

/// Every registered route: Axum `.route(...)` calls across the server crates plus the
/// gateway proxy table / known-method paths hidden behind the `/v1/{*rest}` catch-all.
pub fn collect_routes(root: &Path) -> Result<Vec<RouteEntry>, String> {
    let mut entries: Vec<RouteEntry> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for dir in SERVER_SOURCE_DIRS {
        for file in list_rust_files(&root.join(dir)) {
            let rel = relative_slash(root, &file);
            let Ok(text) = std::fs::read_to_string(&file) else {
                continue;
            };
            collect_axum_route_calls(&rel, &text, &mut entries, &mut seen);
        }
    }
    collect_gateway_routes(root, &mut entries, &mut seen)?;
    if entries.is_empty() {
        return Err(
            "no route registrations found under crates/**/src; the route scanner is broken"
                .to_string(),
        );
    }
    entries.sort_by(|left, right| {
        left.path
            .cmp(&right.path)
            .then(left.method.cmp(&right.method))
    });
    Ok(entries)
}

/// The documented (absolute) forms of a registered route.
pub fn route_candidates(route: &RouteEntry) -> Vec<String> {
    let normalized = normalize_path(&route.path);
    let mut candidates = vec![normalized.clone()];
    if route.file.starts_with(ADMIN_SOURCE_PREFIX) {
        let prefixed = normalize_path(&format!("{ADMIN_PREFIX}{}", route.path));
        if !candidates.contains(&prefixed) {
            candidates.push(prefixed);
        }
    }
    candidates
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DocumentedEndpoint {
    pub method: Option<String>,
    pub path: String,
}

/// True when a documented method may name a registered route.
pub fn method_matches(document_method: Option<&str>, route_method: &str) -> bool {
    match document_method {
        None | Some("ALL") => true,
        Some(_) if route_method == "ALL" => true,
        Some(method) => method == route_method,
    }
}

/// True when the docs name this registered route with a matching method.
pub fn route_is_documented(route: &RouteEntry, documented: &[DocumentedEndpoint]) -> bool {
    let candidates = route_candidates(route);
    documented.iter().any(|endpoint| {
        method_matches(endpoint.method.as_deref(), &route.method)
            && candidates.iter().any(|candidate| {
                let mut set = BTreeSet::new();
                set.insert(normalize_path(&endpoint.path));
                path_matches(candidate, &set)
            })
    })
}

/// True when a documented endpoint names a route that actually exists with that method.
pub fn documented_endpoint_is_implemented(
    endpoint: &DocumentedEndpoint,
    routes: &[RouteEntry],
) -> bool {
    let normalized = normalize_path(&endpoint.path);
    routes.iter().any(|route| {
        method_matches(endpoint.method.as_deref(), &route.method)
            && route_candidates(route).iter().any(|candidate| {
                let mut set = BTreeSet::new();
                set.insert(candidate.clone());
                path_matches(&normalized, &set)
            })
    })
}

/* ---------------------------------------------------------------- doc extraction */

/// Normalizes route params and wildcards so `/v1/models/:id` === `/v1/models/*`.
pub fn normalize_path(raw: &str) -> String {
    let mut path = raw.trim().to_string();
    path = regex::Regex::new(r"\?.*$")
        .expect("query regex")
        .replace(&path, "")
        .to_string();
    path = regex::Regex::new(r"\{[^}]*\}")
        .expect("brace regex")
        .replace_all(&path, ":p")
        .to_string();
    path = regex::Regex::new(r":[A-Za-z0-9_-]+")
        .expect("param regex")
        .replace_all(&path, ":p")
        .to_string();
    path = regex::Regex::new(r"/?\*+")
        .expect("wildcard regex")
        .replace_all(&path, "/:p")
        .to_string();
    path = regex::Regex::new(r"/+$")
        .expect("trailing slash regex")
        .replace(&path, "")
        .to_string();
    if path.is_empty() {
        "/".to_string()
    } else {
        path
    }
}

/// Extracts endpoint-looking spans from markdown code spans.
pub fn collect_documented_endpoints(docs: &[String]) -> Vec<DocumentedEndpoint> {
    let span_re = regex::Regex::new(r"`([^`\n]+)`").expect("span regex");
    let method_re = regex::Regex::new(r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ALL)\s+(\S+)")
        .expect("method regex");
    let mut endpoints: Vec<DocumentedEndpoint> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for doc in docs {
        for caps in span_re.captures_iter(doc) {
            let mut token = caps
                .get(1)
                .map(|m| m.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let method_prefixed = method_re.captures(&token);
            let declared_endpoint = method_prefixed.is_some();
            let method = method_prefixed
                .as_ref()
                .and_then(|caps| caps.get(1))
                .map(|m| m.as_str().to_string());
            if let Some(caps) = &method_prefixed {
                token = caps.get(2).map(|m| m.as_str()).unwrap_or("").to_string();
            }
            if (token.contains('*') || token.contains('…') || token.contains("..."))
                && !declared_endpoint
            {
                continue;
            }
            if !token.starts_with('/') || token.chars().any(|c| c.is_whitespace()) {
                continue;
            }
            if AREA_PATHS.contains(&token.as_str()) {
                continue;
            }
            let key = format!("{} {token}", method.clone().unwrap_or_default());
            if seen.insert(key) {
                endpoints.push(DocumentedEndpoint {
                    method,
                    path: token,
                });
            }
        }
    }
    endpoints.sort_by(|left, right| {
        left.path.cmp(&right.path).then(
            left.method
                .clone()
                .unwrap_or_default()
                .cmp(&right.method.clone().unwrap_or_default()),
        )
    });
    endpoints
}

/// The distinct documented paths, method-agnostic.
pub fn collect_documented_paths(docs: &[String]) -> Vec<String> {
    let mut paths: BTreeSet<String> = BTreeSet::new();
    for endpoint in collect_documented_endpoints(docs) {
        paths.insert(endpoint.path);
    }
    paths.into_iter().collect()
}

/// True when `path` or its documented-param/base variant is present in `candidates`.
pub fn path_matches(path: &str, candidates: &BTreeSet<String>) -> bool {
    if candidates.contains(path) {
        return true;
    }
    if let Some(base) = path.strip_suffix("/:p") {
        if base != path && candidates.contains(base) {
            return true;
        }
    }
    candidates.contains(&format!("{path}/:p"))
}

/// Reads the "documented default" column of the `docs/SPEC.md` env table.
pub fn collect_documented_defaults(doc_text: &str) -> BTreeMap<String, String> {
    let mut defaults = BTreeMap::new();
    for line in doc_text.split('\n') {
        if !line.starts_with('|') {
            continue;
        }
        let cells: Vec<String> = line
            .split('|')
            .map(|cell| cell.trim().to_string())
            .collect();
        if cells.len() < 4 {
            continue;
        }
        let Some(name_inner) = strip_exact_code(&cells[1]) else {
            continue;
        };
        let name_ok = !name_inner.is_empty()
            && name_inner
                .bytes()
                .next()
                .map(|b| b.is_ascii_uppercase())
                .unwrap_or(false)
            && name_inner
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
        if !name_ok {
            continue;
        }
        let Some(value_inner) = strip_exact_code(&cells[2]) else {
            continue;
        };
        let literal = value_inner.trim();
        if literal.is_empty() || literal.contains('<') || literal.contains('>') {
            continue;
        }
        defaults.insert(name_inner, literal.to_string());
    }
    defaults
}

fn strip_exact_code(cell: &str) -> Option<String> {
    let rest = cell.strip_prefix('`')?;
    let inner = rest.strip_suffix('`')?;
    if inner.contains('`') || inner.is_empty() {
        return None;
    }
    Some(inner.to_string())
}

/// The documented setting defaults from the "Settings keys with defaults" list.
pub fn collect_documented_settings(doc_text: &str) -> BTreeMap<String, String> {
    let mut settings = BTreeMap::new();
    let list_re = regex::Regex::new(r"(?s)Settings keys with defaults:(.*?)\n\s*\n")
        .expect("settings list regex");
    let Some(caps) = list_re.captures(doc_text) else {
        return settings;
    };
    let list = caps.get(1).map(|m| m.as_str()).unwrap_or("");
    let item_re = regex::Regex::new(r"`([a-z][a-z0-9_]*)`\s*\(\s*`([^`]+)`\s*\)")
        .expect("settings item regex");
    for item in item_re.captures_iter(list) {
        let name = item.get(1).map(|m| m.as_str()).unwrap_or("");
        let value = item.get(2).map(|m| m.as_str()).unwrap_or("");
        settings.insert(name.to_string(), value.to_string());
    }
    settings
}

/* ------------------------------------------------------------------------ report */

fn mentions(haystack: &str, needle: &str) -> bool {
    if needle.is_empty() {
        return true;
    }
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    for (index, _) in haystack.match_indices(needle) {
        let before_ok = haystack[..index]
            .chars()
            .next_back()
            .map(|c| !is_word(c))
            .unwrap_or(true);
        let after_index = index + needle.len();
        let after_ok = haystack[after_index..]
            .chars()
            .next()
            .map(|c| !is_word(c))
            .unwrap_or(true);
        if before_ok && after_ok {
            return true;
        }
    }
    false
}

pub fn run_check(root: &Path) -> Result<CheckResult, String> {
    let docs: Vec<String> = DOC_FILES
        .iter()
        .map(|file| read_file(root, file))
        .collect::<Result<Vec<_>, _>>()?;
    let doc_text = docs.join("\n");
    let mut findings: Vec<Finding> = Vec::new();
    let runtime_only: HashSet<String> = RUNTIME_ONLY_ENV_KEYS
        .iter()
        .map(|k| k.to_string())
        .collect();

    let env_usage = collect_env_var_usage(root);
    for (name, location) in &env_usage {
        if !mentions(&doc_text, name) {
            findings.push(Finding {
                group: "env vars".to_string(),
                message: format!("{name} is read by {location} but not documented"),
            });
        }
    }

    let setting_keys = collect_setting_keys(root)?;
    for key in &setting_keys {
        if !mentions(&doc_text, key) {
            findings.push(Finding {
                group: "settings".to_string(),
                message: format!("{key} is a DEFAULT_SETTINGS key but not documented"),
            });
        }
    }
    let setting_defaults = collect_setting_defaults(root)?;
    let documented_settings = collect_documented_settings(&doc_text);
    if documented_settings.len() < MIN_DOCUMENTED_SETTINGS {
        findings.push(Finding {
            group: "settings".to_string(),
            message: format!(
                "only {} setting default(s) could be parsed from docs/SPEC.md (expected at least {MIN_DOCUMENTED_SETTINGS}); the \"Settings keys with defaults\" list may have been renamed or reflowed",
                documented_settings.len()
            ),
        });
    }
    for (name, documented_value) in &documented_settings {
        if !setting_keys.contains(name) {
            findings.push(Finding {
                group: "settings".to_string(),
                message: format!(
                    "docs/SPEC.md documents a default for \"{name}\" but it is not a DEFAULT_SETTINGS key"
                ),
            });
            continue;
        }
        if let Some(code_value) = setting_defaults.get(name) {
            if code_value != documented_value {
                findings.push(Finding {
                    group: "settings".to_string(),
                    message: format!(
                        "{name} is documented with default \"{documented_value}\" but the code default is \"{code_value}\""
                    ),
                });
            }
        }
    }
    for (name, code_value) in &setting_defaults {
        if code_value.is_empty() {
            continue;
        }
        if !documented_settings.contains_key(name) {
            findings.push(Finding {
                group: "settings".to_string(),
                message: format!(
                    "{name} has code default \"{code_value}\" but docs/SPEC.md documents no default for it"
                ),
            });
        }
    }

    let routes = collect_routes(root)?;
    let documented = collect_documented_endpoints(&docs);
    for route in &routes {
        if !route_is_documented(route, &documented) {
            findings.push(Finding {
                group: "routes".to_string(),
                message: format!(
                    "{} {} ({}) is registered but not documented",
                    route.method, route.path, route.file
                ),
            });
        }
    }
    for endpoint in &documented {
        let normalized = normalize_path(&endpoint.path);
        let reverse_checked = normalized.starts_with("/v1/")
            || normalized.starts_with(&format!("{ADMIN_PREFIX}/"))
            || normalized == "/health"
            || normalized == "/metrics";
        if !reverse_checked {
            continue;
        }
        if !documented_endpoint_is_implemented(endpoint, &routes) {
            findings.push(Finding {
                group: "routes".to_string(),
                message: format!("{} is documented but no route implements it", endpoint.path),
            });
        }
    }

    let env_example = load_env_example(root);
    let config_defaults = collect_config_defaults(root)?;
    let documented_defaults = collect_documented_defaults(&doc_text);
    for name in documented_defaults.keys() {
        if !env_usage.contains_key(name) && !runtime_only.contains(name) {
            findings.push(Finding {
                group: "env".to_string(),
                message: format!("{name} is documented with a default but no code reads it"),
            });
        }
    }
    let config_default = |name: &str| config_defaults.get(name).cloned();
    let options = EnvParityOptions {
        config_default: &config_default,
        documented_defaults: &documented_defaults,
        require_documented_defaults: MIN_DOCUMENTED_DEFAULTS,
        allow_extra_keys: &runtime_only,
    };
    let parity = check_env_example_parity(&env_example, env_usage.keys().cloned(), &options);
    for finding in parity.findings {
        findings.push(Finding {
            group: finding.group,
            message: finding.message,
        });
    }

    Ok(CheckResult {
        findings,
        checked: Checked {
            env_vars: env_usage.len(),
            settings_keys: setting_keys.len(),
            documented_settings: documented_settings.len(),
            routes: routes.len(),
            documented_paths: documented.len(),
            env_example_keys: env_example.keys.len(),
            documented_defaults: parity.compared,
        },
    })
}

/// CLI entry point; returns the process exit code.
pub fn run_cli(root: &Path, self_test: bool, invert: Option<&str>) -> i32 {
    if self_test || invert.is_some() {
        let outcome = run_docs_self_test(invert);
        return report_self_test("check-docs", &outcome);
    }
    println!("Documentation drift check (docs/SPEC.md, docs/API.md)\n");
    let result = match run_check(root) {
        Ok(result) => result,
        Err(err) => {
            eprintln!("{err}");
            return 1;
        }
    };
    let checked = &result.checked;
    println!(
        "Checked {} env var(s), {} setting key(s) ({} documented default(s)), {} route(s) against {} documented endpoint(s).\n",
        checked.env_vars, checked.settings_keys, checked.documented_settings, checked.routes, checked.documented_paths
    );
    println!(
        "Env example: {} key(s), {} documented default(s) compared.\n",
        checked.env_example_keys, checked.documented_defaults
    );
    if result.findings.is_empty() {
        println!("No drift found.");
        return 0;
    }
    let mut groups: Vec<String> = Vec::new();
    for finding in &result.findings {
        if !groups.contains(&finding.group) {
            groups.push(finding.group.clone());
        }
    }
    for group in &groups {
        let group_findings: Vec<&Finding> = result
            .findings
            .iter()
            .filter(|f| &f.group == group)
            .collect();
        println!("{group} ({}):", group_findings.len());
        for finding in group_findings {
            println!("  - {}", finding.message);
        }
        println!();
    }
    eprintln!(
        "{} documentation drift item(s) found.",
        result.findings.len()
    );
    1
}

/* ---------------------------------------------------------------------- self-test */

pub struct DocCheckFixture {
    pub name: &'static str,
    pub expect_clean: bool,
    pub mutate: Option<MutateFn>,
}

type MutateFn = fn(&Path) -> Result<(), String>;

const FIXTURE_FILES: &[(&str, &str)] = &[
    (
        "crates/okr-core/src/config.rs",
        r##"fn resolve_path(value: &str) -> String {
    value.to_string()
}

fn env_bool(name: &str, fallback: bool) -> bool {
    let _ = std::env::var(name);
    fallback
}

fn env_int(name: &str, fallback: i64) -> i64 {
    let _ = std::env::var(name);
    fallback
}

pub fn load_config() {
    let flag = env_bool("FIXTURE_FLAG", false);
    let port = env_int("FIXTURE_PORT", 1234);
    let retries = env_int("FIXTURE_RETRIES", 3);
    let log_level = std::env::var("FIXTURE_LOG_LEVEL").unwrap_or_else(|_| "info".to_string());
    let secret = std::env::var("FIXTURE_SECRET").unwrap_or_default();
    let wrapped = resolve_path(
        &std::env::var("FIXTURE_WRAPPED").unwrap_or_else(|_| "./wrapped".to_string()),
    );
    let trust_proxy = std::env::var("TRUST_PROXY").unwrap_or_default();
    let _ = (flag, port, retries, log_level, secret, wrapped, trust_proxy);
}
"##,
    ),
    (
        "crates/okr-core/src/settings.rs",
        r##"use std::collections::HashSet;

pub const SHIPPED_DEFAULT_DASHBOARD_PASSWORD: &str = "123456";
pub const TRUST_PROXY_DEFAULT: bool = false;
pub const SETTING_MODELS_SYNCED_AT: &str = "models_synced_at";
pub const SETTING_MODELS_SYNC_PROVIDER_ID: &str = "models_sync_provider_id";

pub const DEFAULT_SETTINGS_ENTRIES: &[(&str, &str)] = &[
    ("fixture_hash", ""),
    ("fixture_setting", "1"),
    ("fixture_setting_02", "2"),
    ("fixture_setting_03", "3"),
    ("fixture_setting_04", "4"),
    ("fixture_setting_05", "5"),
    ("fixture_setting_06", "6"),
    ("fixture_setting_07", "7"),
    ("fixture_setting_08", "8"),
    ("fixture_setting_09", "9"),
    ("fixture_setting_10", "10"),
    ("fixture_setting_11", "11"),
    ("fixture_setting_12", "12"),
];

pub fn known_setting_keys() -> HashSet<String> {
    let mut keys: HashSet<String> = DEFAULT_SETTINGS_ENTRIES
        .iter()
        .map(|(k, _)| k.to_string())
        .collect();
    keys.insert(SETTING_MODELS_SYNCED_AT.to_string());
    keys.insert(SETTING_MODELS_SYNC_PROVIDER_ID.to_string());
    keys
}
"##,
    ),
    (
        "crates/okr-server/src/logging.rs",
        r##"pub fn production() -> bool {
    std::env::var("NODE_ENV")
        .map(|value| value == "production")
        .unwrap_or(false)
}
"##,
    ),
    (
        "crates/okr-admin/src/router.rs",
        r##"use axum::routing::get;
use axum::Router;

pub fn admin_router() -> Router {
    Router::new().route("/fixture/get", get(handler))
}
"##,
    ),
    (
        "crates/okr-gateway/src/router.rs",
        r##"use axum::routing::any;
use axum::Router;

fn known_methods_for(path: &str) -> Option<&'static [&'static str]> {
    match path {
        "/v1/chat/completions" => Some(&["POST"]),
        "/v1/models" => Some(&["GET", "HEAD"]),
        _ if path.starts_with("/v1/models/") => Some(&["GET", "HEAD"]),
        _ => None,
    }
}

pub fn gateway_router() -> Router {
    Router::new()
        .route("/v1", any(gateway_dispatch))
        .route("/v1/{*rest}", any(gateway_dispatch))
}
"##,
    ),
    (
        "crates/okr-gateway/src/proxy.rs",
        r##"pub const PROXY_ROUTES: &[Route] = &[
    route("/v1/chat/completions"),
];
"##,
    ),
    (
        "crates/okr-server/src/lib.rs",
        r##"use axum::routing::get;
use axum::Router;

pub fn build_app() -> Router {
    Router::new()
        .route("/health", get(health_handler))
        .route("/dashboard/{*rest}", get(dashboard_page))
}
"##,
    ),
    (
        ".env.example",
        r##"FIXTURE_FLAG=false
FIXTURE_PORT=1234
FIXTURE_RETRIES=3
FIXTURE_LOG_LEVEL=info
FIXTURE_SECRET=
FIXTURE_WRAPPED=./wrapped
TRUST_PROXY=false
NODE_ENV=production
"##,
    ),
    (
        "docs/SPEC.md",
        r##"# Fixture contract

Environment variables (`crates/okr-core/src/config.rs`):

| Env | Default | Meaning |
| --- | --- | --- |
| `FIXTURE_FLAG` | `false` | Fixture boolean |
| `FIXTURE_PORT` | `1234` | Fixture port |
| `FIXTURE_RETRIES` | `3` | Fixture retry budget |
| `FIXTURE_LOG_LEVEL` | `info` | Fixture log level |
| `FIXTURE_SECRET` | `` | Fixture secret |
| `FIXTURE_WRAPPED` | `./wrapped` | Fixture default wrapped in a call |
| `TRUST_PROXY` | `false` | Fixture trust-proxy default (read from `TRUST_PROXY_DEFAULT`) |
| `NODE_ENV` | `production` | Runtime mode read by `crates/okr-server/src/logging.rs` |

Settings keys with defaults: `fixture_hash`, `fixture_setting` (`1`), `fixture_setting_02` (`2`),
`fixture_setting_03` (`3`), `fixture_setting_04` (`4`), `fixture_setting_05` (`5`),
`fixture_setting_06` (`6`), `fixture_setting_07` (`7`), `fixture_setting_08` (`8`),
`fixture_setting_09` (`9`), `fixture_setting_10` (`10`), `fixture_setting_11` (`11`),
`fixture_setting_12` (`12`).

Bookkeeping keys: `models_synced_at`, `models_sync_provider_id`.

Routes: `GET /fixture/get`, `GET /health`, `GET /dashboard/*`, `ALL /v1`, `ALL /v1/*`, `POST /v1/chat/completions`, `GET /v1/models`, `GET /v1/models*`.
"##,
    ),
    ("docs/API.md", "# Fixture API\n"),
];

/// Writes the fixture tree under `root`, creating parent directories as needed.
pub fn write_fixture_tree(root: &Path) -> Result<(), String> {
    for (rel, content) in FIXTURE_FILES {
        let file = root.join(rel);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&file, content).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn replace_in(root: &Path, rel: &str, from: &str, to: &str) -> Result<(), String> {
    let file = root.join(rel);
    let text = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    std::fs::write(&file, text.replacen(from, to, 1)).map_err(|e| e.to_string())
}

fn write_in(root: &Path, rel: &str, content: &str) -> Result<(), String> {
    let file = root.join(rel);
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(&file, content).map_err(|e| e.to_string())
}

fn mutate_clean(_root: &Path) -> Result<(), String> {
    Ok(())
}
fn mutate_undocumented_env(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "crates/okr-core/src/config.rs",
        "std::env::var(\"FIXTURE_SECRET\").unwrap_or_default()",
        "std::env::var(\"UNDOCUMENTED_FLAG\").unwrap_or_default()",
    )
}
fn mutate_undocumented_double_quoted_route(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "crates/okr-admin/src/router.rs",
        "route(\"/fixture/get\", get(handler))",
        "route(\"/fixture/undocumented\", get(handler))",
    )
}
fn mutate_undocumented_explicit_route(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "crates/okr-admin/src/router.rs",
        "route(\"/fixture/get\", get(handler))",
        "route(\"/fixture/explicit\", axum::routing::delete(handler))",
    )
}
fn mutate_documented_admin_ghost(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "docs/API.md",
        "# Fixture API\n",
        "# Fixture API\n\n`GET /admin/api/fixture/ghost`\n",
    )
}
fn mutate_documented_gateway_ghost(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "docs/API.md",
        "# Fixture API\n",
        "# Fixture API\n\n`POST /v1/fixture/ghost`\n",
    )
}
fn mutate_undocumented_setting(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "crates/okr-core/src/settings.rs",
        "(\"fixture_setting\", \"1\"),",
        "(\"fixture_setting\", \"1\"),\n    (\"undocumented_setting\", \"2\"),",
    )
}
fn mutate_missing_env_example_key(root: &Path) -> Result<(), String> {
    replace_in(root, ".env.example", "FIXTURE_FLAG=false\n", "")
}
fn mutate_stale_env_example_key(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        ".env.example",
        "FIXTURE_SECRET=\n",
        "FIXTURE_SECRET=\nNOT_A_CONFIG_KEY=1\n",
    )
}
fn mutate_documented_default_contradicts(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "docs/SPEC.md",
        "`FIXTURE_PORT` | `1234`",
        "`FIXTURE_PORT` | `4321`",
    )
}
fn mutate_wrapped_default_contradicts(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "docs/SPEC.md",
        "`FIXTURE_WRAPPED` | `./wrapped`",
        "`FIXTURE_WRAPPED` | `./other`",
    )
}
fn mutate_default_row_removed(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "docs/SPEC.md",
        "| `FIXTURE_RETRIES` | `3` | Fixture retry budget |\n",
        "",
    )
}
fn mutate_env_table_removed(root: &Path) -> Result<(), String> {
    let file = root.join("docs/SPEC.md");
    let text = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let kept: Vec<&str> = text
        .split('\n')
        .filter(|line| !line.starts_with('|'))
        .collect();
    std::fs::write(&file, kept.join("\n")).map_err(|e| e.to_string())
}
fn mutate_method_contradicts(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "crates/okr-admin/src/router.rs",
        "route(\"/fixture/get\", get(handler))",
        "route(\"/fixture/get\", post(handler))",
    )
}
fn mutate_methodless_path_matches(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "docs/SPEC.md",
        "Routes: `GET /fixture/get`, `GET /health`",
        "Routes: `/fixture/get`, `GET /health`",
    )
}
fn mutate_non_registration_receiver(root: &Path) -> Result<(), String> {
    write_in(
        root,
        "crates/okr-gateway/src/cache.rs",
        "pub fn ghost() -> Option<String> {\n    let cache = std::collections::HashMap::<String, String>::new();\n    cache.get(\"/v1/ghost\").cloned()\n}\n",
    )
}
fn mutate_url_literal_without_registration(root: &Path) -> Result<(), String> {
    write_in(
        root,
        "crates/okr-gateway/src/client.rs",
        "pub const CALL: (&str, &str) = (\"url\", \"/v1/not-a-route\");\n",
    )
}
fn mutate_setting_default_contradicts(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "docs/SPEC.md",
        "`fixture_setting` (`1`)",
        "`fixture_setting` (`2`)",
    )
}
fn mutate_settings_list_removed(root: &Path) -> Result<(), String> {
    let file = root.join("docs/SPEC.md");
    let text = std::fs::read_to_string(&file).map_err(|e| e.to_string())?;
    let re =
        regex::Regex::new(r"(?s)Settings keys with defaults:.*?\n\n").map_err(|e| e.to_string())?;
    let replaced = re.replacen(&text, 1, "\n").to_string();
    std::fs::write(&file, replaced).map_err(|e| e.to_string())
}
fn mutate_trust_proxy_flipped(root: &Path) -> Result<(), String> {
    replace_in(
        root,
        "crates/okr-core/src/settings.rs",
        "pub const TRUST_PROXY_DEFAULT: bool = false;",
        "pub const TRUST_PROXY_DEFAULT: bool = true;",
    )
}

pub fn doc_self_test_case_names() -> Vec<&'static str> {
    vec![
        "clean fixture tree",
        "undocumented env var",
        "undocumented double-quoted route",
        "undocumented explicit-method route",
        "documented admin route without a registration",
        "documented gateway route without a registration",
        "undocumented setting key",
        "env var missing from .env.example",
        "stale .env.example key",
        "documented default contradicts the code",
        "wrapped default contradicts the code",
        "documented default row removed from the env table",
        "documented env table removed entirely",
        "documented method contradicts the registration",
        "method-less documented path still matches the registration",
        "non-registration receiver does not create a route",
        "url literal without a registration does not create a route",
        "documented setting default contradicts the code",
        "settings defaults list removed",
        "TRUST_PROXY code default flipped",
    ]
}

pub fn create_doc_check_fixtures() -> Vec<DocCheckFixture> {
    vec![
        DocCheckFixture {
            name: "clean fixture tree",
            expect_clean: true,
            mutate: Some(mutate_clean),
        },
        DocCheckFixture {
            name: "undocumented env var",
            expect_clean: false,
            mutate: Some(mutate_undocumented_env),
        },
        DocCheckFixture {
            name: "undocumented double-quoted route",
            expect_clean: false,
            mutate: Some(mutate_undocumented_double_quoted_route),
        },
        DocCheckFixture {
            name: "undocumented explicit-method route",
            expect_clean: false,
            mutate: Some(mutate_undocumented_explicit_route),
        },
        DocCheckFixture {
            name: "documented admin route without a registration",
            expect_clean: false,
            mutate: Some(mutate_documented_admin_ghost),
        },
        DocCheckFixture {
            name: "documented gateway route without a registration",
            expect_clean: false,
            mutate: Some(mutate_documented_gateway_ghost),
        },
        DocCheckFixture {
            name: "undocumented setting key",
            expect_clean: false,
            mutate: Some(mutate_undocumented_setting),
        },
        DocCheckFixture {
            name: "env var missing from .env.example",
            expect_clean: false,
            mutate: Some(mutate_missing_env_example_key),
        },
        DocCheckFixture {
            name: "stale .env.example key",
            expect_clean: false,
            mutate: Some(mutate_stale_env_example_key),
        },
        DocCheckFixture {
            name: "documented default contradicts the code",
            expect_clean: false,
            mutate: Some(mutate_documented_default_contradicts),
        },
        DocCheckFixture {
            name: "wrapped default contradicts the code",
            expect_clean: false,
            mutate: Some(mutate_wrapped_default_contradicts),
        },
        DocCheckFixture {
            name: "documented default row removed from the env table",
            expect_clean: false,
            mutate: Some(mutate_default_row_removed),
        },
        DocCheckFixture {
            name: "documented env table removed entirely",
            expect_clean: false,
            mutate: Some(mutate_env_table_removed),
        },
        DocCheckFixture {
            name: "documented method contradicts the registration",
            expect_clean: false,
            mutate: Some(mutate_method_contradicts),
        },
        DocCheckFixture {
            name: "method-less documented path still matches the registration",
            expect_clean: true,
            mutate: Some(mutate_methodless_path_matches),
        },
        DocCheckFixture {
            name: "non-registration receiver does not create a route",
            expect_clean: true,
            mutate: Some(mutate_non_registration_receiver),
        },
        DocCheckFixture {
            name: "url literal without a registration does not create a route",
            expect_clean: true,
            mutate: Some(mutate_url_literal_without_registration),
        },
        DocCheckFixture {
            name: "documented setting default contradicts the code",
            expect_clean: false,
            mutate: Some(mutate_setting_default_contradicts),
        },
        DocCheckFixture {
            name: "settings defaults list removed",
            expect_clean: false,
            mutate: Some(mutate_settings_list_removed),
        },
        DocCheckFixture {
            name: "TRUST_PROXY code default flipped",
            expect_clean: false,
            mutate: Some(mutate_trust_proxy_flipped),
        },
    ]
}

/// Runs every fixture against `run_check` and reports unexpected behaviour.
pub fn run_docs_self_test(invert_case: Option<&str>) -> SelfTestOutcome {
    let mut failures = Vec::new();
    let fixtures = create_doc_check_fixtures();
    let names: Vec<&str> = fixtures.iter().map(|f| f.name).collect();
    failures.extend(registration_failures(
        &names,
        MIN_DOC_SELF_TEST_CASES,
        &doc_self_test_case_names(),
    ));
    if let Some(unknown) = unknown_invert_failure(&names, invert_case, "fixture") {
        failures.push(unknown);
        return SelfTestOutcome {
            failures,
            cases: fixtures.len(),
        };
    }
    for fixture in &fixtures {
        let temp = match crate::harness::TempDir::new("okr-doc-check-") {
            Ok(temp) => temp,
            Err(err) => {
                failures.push(format!("{}: threw {err}", fixture.name));
                continue;
            }
        };
        let root = temp.path();
        let result = (|| -> Result<Vec<Finding>, String> {
            write_fixture_tree(root)?;
            if let Some(mutate) = fixture.mutate {
                mutate(root)?;
            }
            let check = run_check(root)?;
            Ok(check.findings)
        })();
        match result {
            Ok(findings) => {
                let clean = findings.is_empty();
                let inverted = invert_case == Some(fixture.name);
                let expected_clean = if inverted {
                    !fixture.expect_clean
                } else {
                    fixture.expect_clean
                };
                let detail = findings
                    .iter()
                    .map(|f| format!("{}: {}", f.group, f.message))
                    .collect::<Vec<_>>()
                    .join("; ");
                if let Some(failure) = expectation_failure(
                    fixture.name,
                    expected_clean,
                    clean,
                    invert_case,
                    Some(&detail),
                ) {
                    failures.push(failure);
                }
            }
            Err(err) => failures.push(format!("{}: threw {err}", fixture.name)),
        }
    }
    SelfTestOutcome {
        failures,
        cases: fixtures.len(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docs_self_test_passes() {
        let outcome = run_docs_self_test(None);
        assert!(outcome.failures.is_empty(), "{:?}", outcome.failures);
        assert_eq!(outcome.cases, 20);
    }

    #[test]
    fn docs_self_test_inverted_expectation_fails() {
        let outcome = run_docs_self_test(Some("undocumented env var"));
        assert_eq!(outcome.failures.len(), 1, "{:?}", outcome.failures);
        assert!(outcome.failures[0].contains("[inverted expectation]"));
    }

    #[test]
    fn docs_self_test_rejects_unknown_invert() {
        let outcome = run_docs_self_test(Some("typo"));
        assert!(outcome.failures[0].contains("unknown --self-test-invert"));
        assert!(outcome.failures[0].contains("clean fixture tree"));
    }

    #[test]
    fn normalize_path_rules() {
        assert_eq!(normalize_path("/v1/models/:id"), "/v1/models/:p");
        assert_eq!(normalize_path("/v1/models/{id}"), "/v1/models/:p");
        assert_eq!(normalize_path("/v1/models/*"), "/v1/models/:p");
        assert_eq!(normalize_path("/v1/models/"), "/v1/models");
        assert_eq!(normalize_path("?x=1"), "/");
        assert_eq!(
            normalize_path("/admin/api/models/bulk"),
            "/admin/api/models/bulk"
        );
    }

    #[test]
    fn clean_fixture_tree_has_no_drift() {
        let temp = crate::harness::TempDir::new("okr-doc-unit-").unwrap();
        write_fixture_tree(temp.path()).unwrap();
        let result = run_check(temp.path()).unwrap();
        assert!(result.findings.is_empty(), "{:?}", result.findings);
        assert_eq!(result.checked.env_vars, 8);
        assert_eq!(result.checked.settings_keys, 15);
        assert_eq!(result.checked.documented_settings, 12);
        assert_eq!(result.checked.routes, 8);
        assert_eq!(result.checked.documented_defaults, 6);
    }

    #[test]
    fn axum_route_scanner_handles_chains_and_any() {
        let mut entries = Vec::new();
        let mut seen = HashSet::new();
        let text = r#"Router::new()
            .route("/a", get(list).post(create))
            .route("/b/{id}", axum::routing::delete(remove))
            .route("/c", any(dispatch))
            // .route("/commented", get(nope))
            ;
        "#;
        collect_axum_route_calls(
            "crates/okr-admin/src/router.rs",
            text,
            &mut entries,
            &mut seen,
        );
        let mut pairs: Vec<(String, String)> = entries
            .iter()
            .map(|route| (route.method.clone(), route.path.clone()))
            .collect();
        pairs.sort();
        assert_eq!(
            pairs,
            vec![
                ("ALL".to_string(), "/c".to_string()),
                ("DELETE".to_string(), "/b/{id}".to_string()),
                ("GET".to_string(), "/a".to_string()),
                ("POST".to_string(), "/a".to_string()),
            ]
        );
        // Admin routes also match their /admin/api-prefixed documented form.
        let candidates = route_candidates(&entries[0]);
        assert!(candidates.iter().any(|c| c == "/a"));
        assert!(candidates.iter().any(|c| c == "/admin/api/a"));
    }

    #[test]
    fn literal_evaluates_arithmetic_and_wrapped_defaults() {
        assert_eq!(
            literal_token("128 * 1024 * 1024").as_deref(),
            Some("134217728")
        );
        assert_eq!(literal_token("\"./data\")").as_deref(), Some("./data"));
        assert_eq!(literal_token("20125").as_deref(), Some("20125"));
        assert_eq!(literal_token("false").as_deref(), Some("false"));
        assert_eq!(literal_token("variable"), None);
    }

    #[test]
    fn config_defaults_supports_literal_and_helper_forms() {
        let temp = crate::harness::TempDir::new("okr-config-unit-").unwrap();
        let core = temp.path().join("crates").join("okr-core").join("src");
        std::fs::create_dir_all(&core).unwrap();
        std::fs::write(
            core.join("settings.rs"),
            "pub const TRUST_PROXY_DEFAULT: bool = false;\npub const SHIPPED_DEFAULT_DASHBOARD_PASSWORD: &str = \"123456\";\n",
        )
        .unwrap();
        std::fs::write(
            core.join("config.rs"),
            r##"use crate::settings::SHIPPED_DEFAULT_DASHBOARD_PASSWORD;

fn env_bool(name: &str, fallback: bool) -> bool {
    let _ = std::env::var(name);
    fallback
}

fn env_int(name: &str, fallback: i64) -> i64 {
    let _ = std::env::var(name);
    fallback
}

pub fn load_config() {
    let port = env_int("PORT", 20125);
    let flag = env_bool("FLAG", true);
    let data = std::env::var("DATA_DIR").unwrap_or_else(|_| "./data".to_string());
    let bytes = env_int("BODY_LIMIT", 128 * 1024 * 1024);
    let dashboard = std::env::var("DASHBOARD_PASSWORD")
        .unwrap_or_else(|_| SHIPPED_DEFAULT_DASHBOARD_PASSWORD.to_string());
    let trust = std::env::var("TRUST_PROXY").unwrap_or_default();
    let _ = (port, flag, data, bytes, dashboard, trust);
}
"##,
        )
        .unwrap();
        let defaults = collect_config_defaults(temp.path()).unwrap();
        assert_eq!(defaults.get("PORT").map(String::as_str), Some("20125"));
        assert_eq!(defaults.get("FLAG").map(String::as_str), Some("true"));
        assert_eq!(defaults.get("DATA_DIR").map(String::as_str), Some("./data"));
        assert_eq!(
            defaults.get("BODY_LIMIT").map(String::as_str),
            Some("134217728")
        );
        assert_eq!(
            defaults.get("DASHBOARD_PASSWORD").map(String::as_str),
            Some("123456")
        );
        assert_eq!(
            defaults.get("TRUST_PROXY").map(String::as_str),
            Some("false")
        );
    }

    #[test]
    fn config_defaults_rejects_unparseable_trust_proxy_default() {
        let temp = crate::harness::TempDir::new("okr-config-trust-").unwrap();
        let core = temp.path().join("crates").join("okr-core").join("src");
        std::fs::create_dir_all(&core).unwrap();
        std::fs::write(
            core.join("config.rs"),
            "pub fn trust() { let _ = std::env::var(\"TRUST_PROXY\"); }\n",
        )
        .unwrap();
        std::fs::write(core.join("settings.rs"), "// no TRUST_PROXY_DEFAULT here\n").unwrap();
        let err = collect_config_defaults(temp.path()).unwrap_err();
        assert!(
            err.contains("TRUST_PROXY_DEFAULT default could not be parsed"),
            "{err}"
        );
    }
}
