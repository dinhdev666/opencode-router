use std::process::Command;

/// Strict SemVer 2.0.0 core/prerelease validator for release tags.
pub fn is_strict_semver(value: &str) -> bool {
    let core = "(0|[1-9][0-9]*)";
    let pre_id = "(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)";
    let pattern = format!("^{core}\\.{core}\\.{core}(?:-{pre_id}(?:\\.{pre_id})*)?$");
    regex::Regex::new(&pattern)
        .map(|re| re.is_match(value))
        .unwrap_or(false)
}

/// CLI entry for `strict-semver <version>`.
pub fn strict_semver_cli(value: &str) -> i32 {
    if is_strict_semver(value) {
        0
    } else {
        eprintln!("'{value}' is not strict SemVer (expected <major>.<minor>.<patch>[-prerelease])");
        1
    }
}

/// Highest stable `v<major>.<minor>.<patch>` tag (numeric compare, pre-releases skipped).
pub fn select_highest_stable_tag<'a>(tags: &[&'a str]) -> Option<&'a str> {
    let re = regex::Regex::new(r"^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$").ok()?;
    let mut best: Option<(&'a str, [u64; 3])> = None;
    for raw in tags {
        let tag = raw.trim();
        let Some(caps) = re.captures(tag) else {
            continue;
        };
        let parts = [
            caps.get(1)
                .and_then(|m| m.as_str().parse::<u64>().ok())
                .unwrap_or(0),
            caps.get(2)
                .and_then(|m| m.as_str().parse::<u64>().ok())
                .unwrap_or(0),
            caps.get(3)
                .and_then(|m| m.as_str().parse::<u64>().ok())
                .unwrap_or(0),
        ];
        if best
            .map(|(_, best_parts)| parts > best_parts)
            .unwrap_or(true)
        {
            best = Some((tag, parts));
        }
    }
    best.map(|(tag, _)| tag)
}

/// Reads the stable tags merged into `origin/main` in `cwd`.
pub fn highest_stable_tag(cwd: &std::path::Path) -> Result<String, String> {
    let output = Command::new("git")
        .args(["tag", "--list", "--merged", "origin/main", "v*"])
        .current_dir(cwd)
        .output()
        .map_err(|err| format!("failed to run git: {err}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let message = stderr
            .lines()
            .find(|line| line.starts_with("fatal:") || line.starts_with("error:"))
            .unwrap_or(stderr.trim());
        return Err(message.to_string());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let tags: Vec<&str> = text.split('\n').collect();
    Ok(select_highest_stable_tag(&tags).unwrap_or("").to_string())
}

/// CLI entry for `highest-stable-tag`.
pub fn highest_stable_tag_cli(cwd: &std::path::Path) -> i32 {
    match highest_stable_tag(cwd) {
        Ok(tag) => {
            if !tag.is_empty() {
                println!("{tag}");
            }
            0
        }
        Err(err) => {
            eprintln!("{err}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strict_semver_rules() {
        assert!(is_strict_semver("1.0.0"));
        assert!(is_strict_semver("1.10.0"));
        assert!(is_strict_semver("0.0.0-rc.1"));
        assert!(is_strict_semver("1.0.0-alpha-1"));
        assert!(!is_strict_semver("v1.0.0"));
        assert!(!is_strict_semver("1.0"));
        assert!(!is_strict_semver("1.0.0.1"));
        assert!(!is_strict_semver("01.0.0"));
        assert!(!is_strict_semver("1.0.0+build.1"));
        assert!(!is_strict_semver("1.0.0-"));
    }

    #[test]
    fn highest_stable_tag_selection() {
        let tags = [
            "v1.9.0",
            "v1.10.0",
            "v2.0.0-rc.1",
            "v01.0.0",
            "v2.0.0",
            "garbage",
        ];
        assert_eq!(select_highest_stable_tag(&tags), Some("v2.0.0"));
        let tags = ["v1.9.0", "v1.10.0", "v1.2.0"];
        assert_eq!(select_highest_stable_tag(&tags), Some("v1.10.0"));
        assert_eq!(select_highest_stable_tag(&["v2.0.0-rc.1", "v1.0"]), None);
    }
}
