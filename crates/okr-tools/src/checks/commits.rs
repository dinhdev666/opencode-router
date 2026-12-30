use super::commit_registration_failures;
use crate::harness::TempDir;
use std::path::Path;
use std::process::Command;

pub const ALLOWED_TYPES: [&str; 11] = [
    "feat", "fix", "docs", "style", "refactor", "perf", "test", "build", "ci", "chore", "revert",
];
pub const MAX_SUBJECT_LENGTH: usize = 100;
pub const DEFAULT_BASE_REF: &str = "origin/main";
const IGNORED_PREFIXES: [&str; 5] = ["Revert \"", "fixup!", "squash!", "amend!", "Initial commit"];
const FIXTURE_ENV: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "opencode-router self-test"),
    ("GIT_AUTHOR_EMAIL", "self-test@localhost"),
    ("GIT_COMMITTER_NAME", "opencode-router self-test"),
    ("GIT_COMMITTER_EMAIL", "self-test@localhost"),
];

#[derive(Debug, Clone)]
pub struct CommitRecord {
    pub sha: String,
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Clone)]
pub struct Failure {
    pub label: String,
    pub subject: String,
    pub problems: Vec<String>,
}

#[derive(Debug, Clone, Default)]
pub struct LintResult {
    pub failures: Vec<Failure>,
    pub linted: usize,
    pub linted_title: bool,
}

#[derive(Debug, Clone, Default)]
pub struct LintOptions<'a> {
    pub base: Option<&'a str>,
    pub head: Option<&'a str>,
    pub single: Option<&'a str>,
    pub pr_title: Option<&'a str>,
    pub pr_body: Option<&'a str>,
}

fn git_in(cwd: &Path, args: &[&str]) -> Result<String, String> {
    let output = Command::new("git")
        .args(args)
        .current_dir(cwd)
        .envs(FIXTURE_ENV.iter().copied())
        .output();
    match output {
        Ok(output) if output.status.success() => {
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
        }
        Ok(output) => {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let message = stderr
                .lines()
                .find(|line| line.starts_with("fatal:") || line.starts_with("error:"))
                .unwrap_or(&stderr)
                .to_string();
            if message.is_empty() {
                Err(format!("git {:?} failed", args))
            } else {
                Err(message)
            }
        }
        Err(err) => Err(format!("failed to run git: {err}")),
    }
}

fn read_commits(cwd: &Path, range: &str) -> Result<Vec<CommitRecord>, String> {
    let field_separator = '\x1f';
    let record_separator = '\x1e';
    let format = format!("--format=%H{field_separator}%s{field_separator}%b{record_separator}");
    let raw = git_in(cwd, &["log", "--no-merges", &format, range])?;
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let mut records = Vec::new();
    for record in raw.split(record_separator) {
        let record = record.trim();
        if record.is_empty() {
            continue;
        }
        let parts: Vec<&str> = record.split(field_separator).collect();
        let sha = parts.first().copied().unwrap_or("").to_string();
        let subject = parts.get(1).copied().unwrap_or("").trim().to_string();
        let body = parts
            .iter()
            .skip(2)
            .copied()
            .collect::<Vec<_>>()
            .join(&field_separator.to_string());
        records.push(CommitRecord { sha, subject, body });
    }
    Ok(records)
}

fn resolve_single_sha(cwd: &Path, sha: &str) -> Result<(String, Vec<String>), String> {
    let raw = git_in(cwd, &["rev-list", "--parents", "-n1", sha])?
        .trim()
        .to_string();
    if raw.is_empty() {
        return Err(format!("Commit \"{sha}\" could not be read."));
    }
    let mut parts = raw.split_whitespace();
    let resolved = parts.next().unwrap_or(sha).to_string();
    let parents: Vec<String> = parts.map(|p| p.to_string()).collect();
    Ok((resolved, parents))
}

fn read_single_commit(cwd: &Path, sha: &str) -> Result<Vec<CommitRecord>, String> {
    let field_separator = '\x1f';
    let record_separator = '\x1e';
    let (resolved, parents) = resolve_single_sha(cwd, sha)?;
    if parents.len() > 1 {
        return Err(format!(
            "Commit \"{sha}\" is a merge commit; lint the squashed/branch commit instead."
        ));
    }
    let format = format!("--format=%H{field_separator}%s{field_separator}%b{record_separator}");
    let raw = git_in(cwd, &["log", "-1", &format, &resolved])?;
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let record = raw.split(record_separator).next().unwrap_or("");
    let parts: Vec<&str> = record.split(field_separator).collect();
    let resolved_sha = parts.first().copied().unwrap_or(&resolved).to_string();
    let subject = parts.get(1).copied().unwrap_or("").trim().to_string();
    let body = parts
        .iter()
        .skip(2)
        .copied()
        .collect::<Vec<_>>()
        .join(&field_separator.to_string());
    Ok(vec![CommitRecord {
        sha: resolved_sha,
        subject,
        body,
    }])
}

pub fn commit_range(base: Option<&str>, head: Option<&str>) -> String {
    match (base, head) {
        (Some(base), Some(head)) => format!("{base}..{head}"),
        _ => format!("{DEFAULT_BASE_REF}..HEAD"),
    }
}

pub fn empty_range_fails(base: Option<&str>, head: Option<&str>) -> bool {
    base.is_some() && head.is_some()
}

pub fn default_base_ref_available(cwd: &Path) -> bool {
    git_in(
        cwd,
        &[
            "rev-parse",
            "--verify",
            "--quiet",
            "refs/remotes/origin/main",
        ],
    )
    .is_ok()
}

pub fn argument_problem(
    base: Option<&str>,
    head: Option<&str>,
    single: Option<&str>,
) -> Option<String> {
    if single.is_some() && (base.is_some() || head.is_some()) {
        return Some("base/head revisions cannot be combined with --single".to_string());
    }
    if base.is_some() != head.is_some() {
        return Some(
            "base and head must be provided together; pass both revisions of the range (or use --single <sha>)"
                .to_string(),
        );
    }
    None
}

/// Validates one subject (commit subject or PR title).
pub fn validate_subject(subject: &str, body: &str, allow_tooling_prefixes: bool) -> Vec<String> {
    if allow_tooling_prefixes
        && IGNORED_PREFIXES
            .iter()
            .any(|prefix| subject.starts_with(prefix))
    {
        return Vec::new();
    }
    if subject.is_empty() {
        return vec!["empty subject".to_string()];
    }
    let mut problems = Vec::new();
    let subject_len = subject.encode_utf16().count();
    if subject_len > MAX_SUBJECT_LENGTH {
        problems.push(format!(
            "subject is {subject_len} chars (max {MAX_SUBJECT_LENGTH})"
        ));
    }
    let pattern = format!(
        r"^({})(\([a-z0-9][a-z0-9._/-]*\))?(!)?: (.+)$",
        ALLOWED_TYPES.join("|")
    );
    let Ok(re) = regex::Regex::new(&pattern) else {
        return problems;
    };
    let Some(caps) = re.captures(subject) else {
        problems.push(format!(
            "does not match \"<type>(<scope>)!: <description>\"; allowed types: {}",
            ALLOWED_TYPES.join(", ")
        ));
        return problems;
    };
    let breaking = caps.get(3).is_some();
    let description = caps.get(4).map(|m| m.as_str()).unwrap_or("");
    let text = description.trim();
    if text.is_empty() {
        problems.push("empty description".to_string());
    }
    let first_character = text
        .chars()
        .next()
        .map(|c| c.to_string())
        .unwrap_or_default();
    let lowercase = regex::Regex::new(r"^\p{Ll}$")
        .map(|re| re.is_match(&first_character))
        .unwrap_or(false);
    if !lowercase {
        problems.push("description should start with a lowercase letter".to_string());
    }
    if text.ends_with('.') {
        problems.push("description should not end with a period".to_string());
    }
    let footer = regex::Regex::new(r"(?m)^\s*BREAKING[ -]CHANGE:\s*\S")
        .map(|re| re.is_match(body))
        .unwrap_or(false);
    if breaking && !footer {
        problems.push(
            "breaking change \"!\" requires a \"BREAKING CHANGE:\" footer in the commit/PR body"
                .to_string(),
        );
    }
    problems
}

/// Lints a range or a single commit in `cwd`.
pub fn lint_at(cwd: &Path, options: &LintOptions<'_>) -> Result<LintResult, String> {
    let title = options.pr_title.unwrap_or("").trim().to_string();
    let single_sha = options.single.unwrap_or("").trim().to_string();
    let range = if single_sha.is_empty() {
        commit_range(options.base, options.head)
    } else {
        single_sha.clone()
    };
    let commits = if single_sha.is_empty() {
        read_commits(cwd, &range)
    } else {
        read_single_commit(cwd, &single_sha)
    };
    let commits = match commits {
        Ok(commits) => commits,
        Err(message) => {
            let prefix = format!("Commit \"{single_sha}\"");
            if !single_sha.is_empty() && !message.starts_with(&prefix) {
                return Err(format!("{prefix} could not be read: {message}"));
            }
            if !single_sha.is_empty() {
                return Err(message);
            }
            return Err(format!(
                "Unable to read commits for range \"{range}\": {message}"
            ));
        }
    };
    if commits.is_empty() {
        if !single_sha.is_empty() {
            return Err(format!(
                "Commit \"{single_sha}\" could not be read; refusing to pass a check that linted nothing."
            ));
        }
        if empty_range_fails(options.base, options.head) {
            return Err(format!(
                "No commits found in range \"{range}\" although a base and head were supplied; refusing to pass a check that linted nothing."
            ));
        }
        if title.is_empty() {
            return Ok(LintResult::default());
        }
    }
    let mut failures = Vec::new();
    for commit in &commits {
        let problems = validate_subject(&commit.subject, &commit.body, true);
        if !problems.is_empty() {
            failures.push(Failure {
                label: commit.sha.chars().take(8).collect(),
                subject: commit.subject.clone(),
                problems,
            });
        }
    }
    if !title.is_empty() {
        let problems = validate_subject(&title, options.pr_body.unwrap_or(""), false);
        if !problems.is_empty() {
            failures.push(Failure {
                label: "PR title".to_string(),
                subject: title.clone(),
                problems,
            });
        }
    }
    Ok(LintResult {
        failures,
        linted: commits.len(),
        linted_title: !title.is_empty(),
    })
}

pub fn lint(options: &LintOptions<'_>) -> Result<LintResult, String> {
    let cwd = std::env::current_dir().map_err(|e| e.to_string())?;
    lint_at(&cwd, options)
}

/* ------------------------------------------------------------------- self-test */

pub struct FixtureRepo {
    pub dir: TempDir,
    pub root: String,
    pub good: String,
    pub bad: String,
    pub trailing_period: String,
    pub missing_footer: String,
    pub merge: String,
}

pub fn build_fixture_repo() -> Result<FixtureRepo, String> {
    let dir = TempDir::new("okr-commit-lint-").map_err(|e| e.to_string())?;
    let cwd = dir.path().to_path_buf();
    git_in(&cwd, &["init", "-q", "-b", "main"])?;
    let commit = |subject: &str, body: Option<&str>| -> Result<String, String> {
        let mut args = vec!["commit", "-q", "--allow-empty", "-m", subject];
        if let Some(body) = body {
            args.push("-m");
            args.push(body);
        }
        git_in(&cwd, &args)?;
        git_in(&cwd, &["rev-parse", "HEAD"])
    };
    let root = commit("feat: bootstrap fixture repository", None)?;
    let good = commit("feat(gateway): add rotation", None)?;
    let bad = commit("feature: unsupported type", None)?;
    let trailing_period = commit("fix: close the loop.", None)?;
    let missing_footer = commit("feat!: drop the legacy surface", None)?;
    git_in(&cwd, &["checkout", "-q", "-b", "side"])?;
    commit("fix(side): side branch work", None)?;
    git_in(&cwd, &["checkout", "-q", "main"])?;
    git_in(
        &cwd,
        &[
            "merge",
            "-q",
            "--no-ff",
            "side",
            "-m",
            "Merge branch 'side' into main",
        ],
    )?;
    let merge = git_in(&cwd, &["rev-parse", "HEAD"])?;
    Ok(FixtureRepo {
        dir,
        root,
        good,
        bad,
        trailing_period,
        missing_footer,
        merge,
    })
}

#[derive(Debug, Clone)]
pub struct SelfTestCase {
    pub name: &'static str,
    pub sha: Option<String>,
    pub base: Option<String>,
    pub head: Option<String>,
    pub title: Option<&'static str>,
    pub body: Option<&'static str>,
    pub expect_failure: bool,
    pub expect: Option<&'static str>,
}

pub fn self_test_case_names() -> Vec<&'static str> {
    vec![
        "good commit via --single",
        "bad type via --single",
        "unknown sha via --single",
        "merge commit via --single",
        "trailing period",
        "missing BREAKING CHANGE footer",
        "empty explicit range",
        "range covering a bad commit",
        "bad PR title",
        "uppercase description",
        "PR title with a tooling prefix",
        "breaking PR title without footer",
        "breaking PR title with footer",
    ]
}

pub const MIN_COMMIT_SELF_TEST_CASES: usize = 13;

pub fn create_self_test_cases(repo: &FixtureRepo) -> Vec<SelfTestCase> {
    vec![
        SelfTestCase {
            name: "good commit via --single",
            sha: Some(repo.good.clone()),
            base: None,
            head: None,
            title: None,
            body: None,
            expect_failure: false,
            expect: None,
        },
        SelfTestCase {
            name: "bad type via --single",
            sha: Some(repo.bad.clone()),
            base: None,
            head: None,
            title: None,
            body: None,
            expect_failure: true,
            expect: Some("does not match"),
        },
        SelfTestCase {
            name: "unknown sha via --single",
            sha: Some("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef".to_string()),
            base: None,
            head: None,
            title: None,
            body: None,
            expect_failure: true,
            expect: Some("could not be read"),
        },
        SelfTestCase {
            name: "merge commit via --single",
            sha: Some(repo.merge.clone()),
            base: None,
            head: None,
            title: None,
            body: None,
            expect_failure: true,
            expect: Some("is a merge commit"),
        },
        SelfTestCase {
            name: "trailing period",
            sha: Some(repo.trailing_period.clone()),
            base: None,
            head: None,
            title: None,
            body: None,
            expect_failure: true,
            expect: Some("should not end with a period"),
        },
        SelfTestCase {
            name: "missing BREAKING CHANGE footer",
            sha: Some(repo.missing_footer.clone()),
            base: None,
            head: None,
            title: None,
            body: None,
            expect_failure: true,
            expect: Some("BREAKING CHANGE"),
        },
        SelfTestCase {
            name: "empty explicit range",
            sha: None,
            base: Some(repo.good.clone()),
            head: Some(repo.good.clone()),
            title: None,
            body: None,
            expect_failure: true,
            expect: Some("No commits found"),
        },
        SelfTestCase {
            name: "range covering a bad commit",
            sha: None,
            base: Some(repo.root.clone()),
            head: Some(repo.bad.clone()),
            title: None,
            body: None,
            expect_failure: true,
            expect: Some("does not match"),
        },
        SelfTestCase {
            name: "bad PR title",
            sha: None,
            base: Some(repo.root.clone()),
            head: Some(repo.good.clone()),
            title: Some("Fix: Some Thing."),
            body: None,
            expect_failure: true,
            expect: Some("PR title"),
        },
        SelfTestCase {
            name: "uppercase description",
            sha: None,
            base: Some(repo.root.clone()),
            head: Some(repo.good.clone()),
            title: Some("feat: Add sparkle"),
            body: None,
            expect_failure: true,
            expect: Some("lowercase"),
        },
        SelfTestCase {
            name: "PR title with a tooling prefix",
            sha: None,
            base: Some(repo.root.clone()),
            head: Some(repo.good.clone()),
            title: Some("fixup! not conventional at all"),
            body: None,
            expect_failure: true,
            expect: Some("PR title"),
        },
        SelfTestCase {
            name: "breaking PR title without footer",
            sha: None,
            base: Some(repo.root.clone()),
            head: Some(repo.good.clone()),
            title: Some("feat!: drop legacy surface"),
            body: None,
            expect_failure: true,
            expect: Some("BREAKING CHANGE"),
        },
        SelfTestCase {
            name: "breaking PR title with footer",
            sha: None,
            base: Some(repo.root.clone()),
            head: Some(repo.good.clone()),
            title: Some("feat!: drop legacy surface"),
            body: Some("BREAKING CHANGE: the legacy surface is gone"),
            expect_failure: false,
            expect: None,
        },
    ]
}

/// Verifies a single case; returns `(ok, detail)`.
pub fn run_self_test_case(cwd: &Path, test_case: &SelfTestCase, invert: bool) -> (bool, String) {
    let result = lint_at(
        cwd,
        &LintOptions {
            base: test_case.base.as_deref(),
            head: test_case.head.as_deref(),
            single: test_case.sha.as_deref(),
            pr_title: test_case.title,
            pr_body: test_case.body,
        },
    );
    let (failed, problems, detail) = match result {
        Ok(result) => {
            let failed = !result.failures.is_empty();
            let problems = result
                .failures
                .iter()
                .map(|failure| format!("{}: {}", failure.label, failure.problems.join("; ")))
                .collect::<Vec<_>>()
                .join("\n");
            let detail = if failed {
                format!(
                    "rejected: {}",
                    result
                        .failures
                        .iter()
                        .map(|failure| format!(
                            "{} → {}",
                            failure.label,
                            failure.problems.first().cloned().unwrap_or_default()
                        ))
                        .collect::<Vec<_>>()
                        .join(" | ")
                )
            } else {
                format!(
                    "accepted {} commit(s){}",
                    result.linted,
                    if result.linted_title {
                        " + PR title"
                    } else {
                        ""
                    }
                )
            };
            (failed, problems, detail)
        }
        Err(message) => {
            let detail = format!("error: {message}");
            (true, message, detail)
        }
    };
    if let Some(expect) = test_case.expect {
        if !problems.contains(expect) {
            return (
                false,
                format!("{detail} (expected a problem containing \"{expect}\")"),
            );
        }
    }
    let expected = if invert {
        !test_case.expect_failure
    } else {
        test_case.expect_failure
    };
    (
        failed == expected,
        format!(
            "{detail}{}",
            if invert {
                " [inverted expectation]"
            } else {
                ""
            }
        ),
    )
}

/// Runs the commit-linter self-test and returns the exit code.
pub fn run_commit_self_test(invert_case: Option<&str>) -> i32 {
    let repo = match build_fixture_repo() {
        Ok(repo) => repo,
        Err(message) => {
            eprintln!("commit-message self-test could not build a fixture repository: {message}");
            return 1;
        }
    };
    let cwd = repo.dir.path().to_path_buf();
    let cases = create_self_test_cases(&repo);
    let names: Vec<&str> = cases.iter().map(|case| case.name).collect();
    let registration =
        commit_registration_failures(&names, MIN_COMMIT_SELF_TEST_CASES, &self_test_case_names());
    if !registration.is_empty() {
        for failure in &registration {
            eprintln!("FAIL  {failure}");
        }
        eprintln!(
            "\ncommit-message self-test failed: the case list is incomplete ({} case(s)); refusing to pass vacuously.",
            cases.len()
        );
        return 1;
    }
    if let Some(invert) = invert_case {
        if !names.contains(&invert) {
            eprintln!(
                "unknown --self-test-invert case \"{invert}\"; valid case(s): {}",
                names.join(", ")
            );
            return 1;
        }
    }
    let mut failed = 0usize;
    for case in &cases {
        let inverted = invert_case == Some(case.name);
        let (ok, detail) = run_self_test_case(&cwd, case, inverted);
        println!(
            "{}  {} — {}",
            if ok { "ok  " } else { "FAIL" },
            case.name,
            detail
        );
        if !ok {
            failed += 1;
        }
    }
    if failed == 0 {
        println!(
            "\ncommit-message self-test passed ({} case(s)).",
            cases.len()
        );
        0
    } else {
        println!("\ncommit-message self-test failed: {failed} case(s) did not behave as required.");
        1
    }
}

/// CLI entry point; returns the process exit code.
pub fn run_commit_cli(args: &[String], cwd: &Path) -> i32 {
    let mut single = String::new();
    let mut invert_case: Option<String> = None;
    let mut end_of_options = false;
    let mut positional: Vec<String> = Vec::new();
    let mut index = 0usize;
    while index < args.len() {
        let argument = &args[index];
        if !end_of_options && argument == "--" {
            end_of_options = true;
        } else if !end_of_options && argument == "--single" {
            single = args.get(index + 1).cloned().unwrap_or_default();
            index += 1;
        } else if !end_of_options && argument == "--self-test" {
            return run_commit_self_test(None);
        } else if !end_of_options && argument == "--self-test-invert" {
            invert_case = Some(args.get(index + 1).cloned().unwrap_or_default());
            index += 1;
        } else {
            positional.push(argument.clone());
            end_of_options = true;
        }
        index += 1;
    }

    if let Some(invert) = invert_case.as_deref() {
        return run_commit_self_test(Some(invert));
    }
    if args.iter().any(|arg| arg == "--single") && single.is_empty() {
        eprintln!("--single requires a commit sha.");
        return 1;
    }

    let base_arg = positional.first().map(|s| s.as_str());
    let head_arg = positional.get(1).map(|s| s.as_str());
    let title_arg = positional.get(2).map(|s| s.as_str());
    let pr_title = title_arg
        .map(|s| s.to_string())
        .or_else(|| std::env::var("PR_TITLE").ok())
        .unwrap_or_default()
        .trim()
        .to_string();
    let pr_body = std::env::var("PR_BODY").unwrap_or_default();
    let single_sha = if single.is_empty() {
        None
    } else {
        Some(single.as_str())
    };

    if let Some(problem) = argument_problem(base_arg, head_arg, single_sha) {
        eprintln!("{problem}");
        return 1;
    }

    if single_sha.is_none()
        && base_arg.is_none()
        && head_arg.is_none()
        && !default_base_ref_available(cwd)
    {
        println!("SKIP  commit lint: {DEFAULT_BASE_REF} is not available in this checkout; nothing to lint.");
        return 0;
    }

    let range = single_sha
        .map(|s| s.to_string())
        .unwrap_or_else(|| commit_range(base_arg, head_arg));
    let result = lint_at(
        cwd,
        &LintOptions {
            base: base_arg,
            head: head_arg,
            single: single_sha,
            pr_title: Some(&pr_title),
            pr_body: Some(&pr_body),
        },
    );
    match result {
        Ok(result) => {
            if result.failures.is_empty() {
                if result.linted == 0 && !result.linted_title {
                    println!("No commits found in range \"{range}\"; nothing to validate.");
                    return 0;
                }
                let mut parts = vec![if single_sha.is_some() {
                    format!("commit {}", single.chars().take(8).collect::<String>())
                } else {
                    format!("{} commit(s)", result.linted)
                }];
                if result.linted_title {
                    parts.push("PR title".to_string());
                }
                println!(
                    "Conventional Commits check passed for {}.",
                    parts.join(" + ")
                );
                return 0;
            }
            eprintln!("Conventional Commits check failed:\n");
            for failure in &result.failures {
                eprintln!("  {}: {}", failure.label, failure.subject);
                for problem in &failure.problems {
                    eprintln!("      - {problem}");
                }
            }
            eprintln!("\nSee CONTRIBUTING.md#commit-message-convention for the accepted format.");
            1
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
    fn validate_subject_accepts_good_forms() {
        assert!(validate_subject("feat(gateway): add rotation", "", false).is_empty());
        assert!(validate_subject("fix!: drop legacy", "BREAKING CHANGE: gone", false).is_empty());
        assert!(validate_subject("Revert \"feat: x\"", "", true).is_empty());
        assert!(validate_subject("fixup! whatever", "", true).is_empty());
    }

    #[test]
    fn validate_subject_rejects_bad_forms() {
        assert_eq!(validate_subject("", "", false), vec!["empty subject"]);
        assert!(validate_subject("feature: unsupported type", "", false)
            .iter()
            .any(|p| p.contains("does not match")));
        assert!(validate_subject("fix: close the loop.", "", false)
            .iter()
            .any(|p| p.contains("should not end with a period")));
        assert!(validate_subject("feat: Add sparkle", "", false)
            .iter()
            .any(|p| p.contains("lowercase")));
        assert!(validate_subject("feat: 修正", "", false)
            .iter()
            .any(|p| p.contains("lowercase")));
        assert!(validate_subject("feat: ✨ sparkle", "", false)
            .iter()
            .any(|p| p.contains("lowercase")));
        assert!(validate_subject("feat!: drop legacy", "", false)
            .iter()
            .any(|p| p.contains("BREAKING CHANGE")));
        let long = format!("feat: {}", "a".repeat(120));
        assert!(validate_subject(&long, "", false)
            .iter()
            .any(|p| p.contains("max 100")));
        // PR titles are never exempted by tooling prefixes.
        assert!(!validate_subject("fixup! not conventional", "", false).is_empty());
    }

    #[test]
    fn argument_problem_rules() {
        assert!(argument_problem(None, None, None).is_none());
        assert!(argument_problem(Some("a"), Some("b"), None).is_none());
        assert!(argument_problem(Some("a"), None, None).is_some());
        assert!(argument_problem(None, Some("b"), None).is_some());
        assert!(argument_problem(Some("a"), Some("b"), Some("c")).is_some());
        assert!(argument_problem(None, None, Some("c")).is_none());
    }

    #[test]
    fn commit_self_test_passes() {
        assert_eq!(run_commit_self_test(None), 0);
    }

    #[test]
    fn commit_self_test_invert_fails() {
        assert_eq!(run_commit_self_test(Some("good commit via --single")), 1);
    }

    #[test]
    fn commit_self_test_unknown_invert_fails() {
        assert_eq!(run_commit_self_test(Some("no such case")), 1);
    }
}
