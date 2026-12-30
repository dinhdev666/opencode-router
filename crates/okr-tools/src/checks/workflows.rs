use std::fs;
use std::path::Path;

/// Enforces immutable full-SHA pins for every external GitHub Actions `uses:` reference.
pub fn check_workflow_text(text: &str, name: &str) -> Vec<String> {
    let mut findings = Vec::new();
    for (index, line) in text.split('\n').enumerate() {
        let trimmed = line.trim_start();
        let after_dash = if let Some(rest) = trimmed.strip_prefix('-') {
            rest.trim_start()
        } else {
            trimmed
        };
        let Some(rest) = after_dash.strip_prefix("uses:") else {
            continue;
        };
        let rest = rest.trim_start();
        let rest = rest
            .strip_prefix('\'')
            .or_else(|| rest.strip_prefix('"'))
            .unwrap_or(rest);
        let target: String = rest
            .chars()
            .take_while(|c| !c.is_whitespace() && *c != '\'' && *c != '"' && *c != '#')
            .collect();
        if target.is_empty() {
            continue;
        }
        if target.starts_with("./") || target.starts_with("docker://") {
            continue;
        }
        let pinned = match target.rsplit_once('@') {
            Some((_, sha)) => {
                sha.len() == 40
                    && sha
                        .bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            }
            None => false,
        };
        if !pinned {
            findings.push(format!(
                "{name}:{}: action \"{target}\" is not pinned to a full commit SHA",
                index + 1
            ));
        }
    }
    findings
}

/// Checks every workflow file under `<root>/.github/workflows`.
pub fn check_workflows(root: &Path) -> Vec<String> {
    let dir = root.join(".github").join("workflows");
    let mut names: Vec<String> = match fs::read_dir(&dir) {
        Ok(entries) => entries
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.path().is_file())
            .filter_map(|entry| entry.file_name().into_string().ok())
            .filter(|name| name.ends_with(".yml") || name.ends_with(".yaml"))
            .collect(),
        Err(err) => return vec![format!("could not read {}: {err}", dir.display())],
    };
    names.sort();
    let mut findings = Vec::new();
    for name in names {
        match fs::read_to_string(dir.join(&name)) {
            Ok(text) => findings.extend(check_workflow_text(&text, &name)),
            Err(err) => findings.push(format!("{name}: could not be read: {err}")),
        }
    }
    findings
}

/// CLI entry point; returns the process exit code.
pub fn run_cli(root: &Path) -> i32 {
    let findings = check_workflows(root);
    if findings.is_empty() {
        println!("Workflow action pins: all external actions use full commit SHAs.");
        0
    } else {
        for finding in &findings {
            eprintln!("{finding}");
        }
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_actions_pass() {
        let text = "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\n        uses: \"./local\"\n        uses: docker://alpine:3\n";
        assert!(check_workflow_text(text, "ci.yml").is_empty());
    }

    #[test]
    fn unpinned_actions_fail() {
        let text = "      - uses: actions/checkout@v4\n      - uses: 'actions/setup-node@main'\n";
        let findings = check_workflow_text(text, "ci.yml");
        assert_eq!(findings.len(), 2);
        assert!(findings[0].contains("ci.yml:1"));
        assert!(findings[1].contains("ci.yml:2"));
        assert!(findings[0].contains("not pinned to a full commit SHA"));
    }
}
