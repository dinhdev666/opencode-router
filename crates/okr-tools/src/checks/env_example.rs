use super::docs::{
    collect_config_defaults, collect_documented_defaults, collect_env_var_usage,
    MIN_DOCUMENTED_DEFAULTS, RUNTIME_ONLY_ENV_KEYS,
};
use super::{
    expectation_failure, registration_failures, report_self_test, unknown_invert_failure,
    SelfTestOutcome,
};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

pub const ENV_EXAMPLE_FILE: &str = ".env.example";

#[derive(Debug, Clone, Default)]
pub struct EnvExample {
    pub keys: BTreeMap<String, String>,
    pub error: Option<String>,
}

/// Parses the `KEY=value` lines of a `.env.example` file; commented-out assignments
/// still document the key.
pub fn parse_env_example(text: &str) -> BTreeMap<String, String> {
    let mut keys = BTreeMap::new();
    let re = regex::Regex::new(r"^([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$").expect("env key regex");
    for line in text.split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let body = if let Some(rest) = trimmed.strip_prefix('#') {
            rest.trim_start_matches('#').trim_start()
        } else {
            trimmed
        };
        let Some(caps) = re.captures(body) else {
            continue;
        };
        let name = caps.get(1).map(|m| m.as_str()).unwrap_or("").to_string();
        let value = caps
            .get(2)
            .map(|m| m.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        keys.entry(name).or_insert(value);
    }
    keys
}

pub fn load_env_example(root: &Path) -> EnvExample {
    let path = root.join(ENV_EXAMPLE_FILE);
    match std::fs::read_to_string(&path) {
        Ok(text) => EnvExample {
            keys: parse_env_example(&text),
            error: None,
        },
        Err(err) => {
            let message = if err.kind() == std::io::ErrorKind::NotFound {
                format!(
                    "ENOENT: no such file or directory, open '{}'",
                    path.display()
                )
            } else {
                err.to_string()
            };
            EnvExample {
                keys: BTreeMap::new(),
                error: Some(message),
            }
        }
    }
}

#[derive(Debug, Clone)]
pub struct Finding {
    pub group: String,
    pub message: String,
}

pub struct EnvParityOptions<'a> {
    pub config_default: &'a dyn Fn(&str) -> Option<String>,
    pub documented_defaults: &'a BTreeMap<String, String>,
    pub require_documented_defaults: usize,
    pub allow_extra_keys: &'a HashSet<String>,
}

pub struct EnvParityResult {
    pub findings: Vec<Finding>,
    pub compared: usize,
}

/// Compares the template, the code and the documented defaults.
pub fn check_env_example_parity(
    env_example: &EnvExample,
    env_vars: impl Iterator<Item = String>,
    options: &EnvParityOptions<'_>,
) -> EnvParityResult {
    let mut findings = Vec::new();
    if let Some(error) = &env_example.error {
        findings.push(Finding {
            group: "env example".to_string(),
            message: format!("{ENV_EXAMPLE_FILE} could not be parsed: {error}"),
        });
        return EnvParityResult {
            findings,
            compared: 0,
        };
    }

    let code_vars: Vec<String> = env_vars.collect();
    for name in &code_vars {
        if !env_example.keys.contains_key(name) {
            findings.push(Finding {
                group: "env example".to_string(),
                message: format!(
                    "{name} is read by the server but missing from {ENV_EXAMPLE_FILE}"
                ),
            });
        }
    }
    for name in env_example.keys.keys() {
        if !code_vars.contains(name) && !options.allow_extra_keys.contains(name) {
            findings.push(Finding {
                group: "env example".to_string(),
                message: format!(
                    "{name} is set in {ENV_EXAMPLE_FILE} but no server crate reads it"
                ),
            });
        }
    }

    let mut compared = 0;
    for (name, documented) in options.documented_defaults {
        let Some(code_default) = (options.config_default)(name) else {
            continue;
        };
        if code_default.is_empty() {
            continue;
        }
        compared += 1;
        if &code_default != documented {
            findings.push(Finding {
                group: "documented defaults".to_string(),
                message: format!(
                    "{name} is documented with default \"{documented}\" but the code default is \"{code_default}\""
                ),
            });
        }
    }
    for name in &code_vars {
        let Some(code_default) = (options.config_default)(name) else {
            continue;
        };
        if code_default.is_empty() {
            continue;
        }
        if !options.documented_defaults.contains_key(name) {
            findings.push(Finding {
                group: "documented defaults".to_string(),
                message: format!(
                    "{name} has code default \"{code_default}\" but docs/SPEC.md documents no default for it"
                ),
            });
        }
    }
    if compared < options.require_documented_defaults {
        findings.push(Finding {
            group: "documented defaults".to_string(),
            message: format!(
                "only {compared} env default(s) could be compared with docs/SPEC.md (expected at least {}); the documented-default table may have been renamed or reflowed",
                options.require_documented_defaults
            ),
        });
    }

    EnvParityResult { findings, compared }
}

/* ---------------------------------------------------------------------- self-test */

const FIXTURE_ENV_EXAMPLE: &str =
    "FIXTURE_FLAG=false\nFIXTURE_PORT=1234\nFIXTURE_SECRET=\nNODE_ENV=production\n";

const FIXTURE_CODE_VARS: [&str; 3] = ["FIXTURE_FLAG", "FIXTURE_PORT", "FIXTURE_SECRET"];

pub fn env_self_test_case_names() -> Vec<&'static str> {
    vec![
        "consistent template",
        "env var missing from the template",
        "template key no code reads",
        "documented default contradicts the code",
        "documented default row missing for a code default",
        "commented-out key still counts as documented",
        "stale key no code reads",
    ]
}

pub const MIN_ENV_SELF_TEST_CASES: usize = 7;

struct EnvFixture {
    name: &'static str,
    expect_clean: bool,
    mutate: fn(&mut String, &mut BTreeMap<String, String>),
}

fn fixture_consistent(_files: &mut String, _defaults: &mut BTreeMap<String, String>) {}
fn fixture_missing_from_template(files: &mut String, _defaults: &mut BTreeMap<String, String>) {
    *files = files.replacen("FIXTURE_FLAG=false\n", "", 1);
}
fn fixture_template_key_unread(files: &mut String, _defaults: &mut BTreeMap<String, String>) {
    *files = files.replacen(
        "FIXTURE_SECRET=\n",
        "FIXTURE_SECRET=\nNOT_READ_BY_CODE=1\n",
        1,
    );
}
fn fixture_default_contradicts(_files: &mut String, defaults: &mut BTreeMap<String, String>) {
    defaults.insert("FIXTURE_PORT".to_string(), "4321".to_string());
}
fn fixture_default_row_missing(_files: &mut String, defaults: &mut BTreeMap<String, String>) {
    defaults.remove("FIXTURE_PORT");
}
fn fixture_commented_key(files: &mut String, _defaults: &mut BTreeMap<String, String>) {
    *files = files.replacen("FIXTURE_SECRET=\n", "# FIXTURE_SECRET=\n", 1);
}
fn fixture_stale_key(files: &mut String, _defaults: &mut BTreeMap<String, String>) {
    *files = files.replacen("FIXTURE_SECRET=\n", "FIXTURE_SECRET=\nSTALE_KEY=1\n", 1);
}

fn create_env_example_fixtures() -> Vec<EnvFixture> {
    vec![
        EnvFixture {
            name: "consistent template",
            expect_clean: true,
            mutate: fixture_consistent,
        },
        EnvFixture {
            name: "env var missing from the template",
            expect_clean: false,
            mutate: fixture_missing_from_template,
        },
        EnvFixture {
            name: "template key no code reads",
            expect_clean: false,
            mutate: fixture_template_key_unread,
        },
        EnvFixture {
            name: "documented default contradicts the code",
            expect_clean: false,
            mutate: fixture_default_contradicts,
        },
        EnvFixture {
            name: "documented default row missing for a code default",
            expect_clean: false,
            mutate: fixture_default_row_missing,
        },
        EnvFixture {
            name: "commented-out key still counts as documented",
            expect_clean: true,
            mutate: fixture_commented_key,
        },
        EnvFixture {
            name: "stale key no code reads",
            expect_clean: false,
            mutate: fixture_stale_key,
        },
    ]
}

/// Runs every fixture through the parity checker and reports unexpected behaviour.
pub fn run_env_self_test(invert_case: Option<&str>) -> SelfTestOutcome {
    let mut failures = Vec::new();
    let fixtures = create_env_example_fixtures();
    let names: Vec<&str> = fixtures.iter().map(|f| f.name).collect();
    failures.extend(registration_failures(
        &names,
        MIN_ENV_SELF_TEST_CASES,
        &env_self_test_case_names(),
    ));
    if let Some(unknown) = unknown_invert_failure(&names, invert_case, "fixture") {
        failures.push(unknown);
        return SelfTestOutcome {
            failures,
            cases: fixtures.len(),
        };
    }
    let allow_extra: HashSet<String> = RUNTIME_ONLY_ENV_KEYS
        .iter()
        .map(|k| k.to_string())
        .collect();
    for fixture in &fixtures {
        let mut files = FIXTURE_ENV_EXAMPLE.to_string();
        let mut defaults: BTreeMap<String, String> =
            [("FIXTURE_FLAG", "false"), ("FIXTURE_PORT", "1234")]
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
        (fixture.mutate)(&mut files, &mut defaults);
        let env_example = EnvExample {
            keys: parse_env_example(&files),
            error: None,
        };
        let code_defaults: BTreeMap<String, String> =
            [("FIXTURE_FLAG", "false"), ("FIXTURE_PORT", "1234")]
                .iter()
                .map(|(k, v)| (k.to_string(), v.to_string()))
                .collect();
        let config_default = |name: &str| code_defaults.get(name).cloned();
        let options = EnvParityOptions {
            config_default: &config_default,
            documented_defaults: &defaults,
            require_documented_defaults: 2,
            allow_extra_keys: &allow_extra,
        };
        let result = check_env_example_parity(
            &env_example,
            FIXTURE_CODE_VARS.iter().map(|name| name.to_string()),
            &options,
        );
        let clean = result.findings.is_empty();
        let inverted = invert_case == Some(fixture.name);
        let expected_clean = if inverted {
            !fixture.expect_clean
        } else {
            fixture.expect_clean
        };
        if let Some(failure) = expectation_failure(
            fixture.name,
            expected_clean,
            clean,
            invert_case,
            Some("drift"),
        ) {
            failures.push(failure);
        }
    }
    SelfTestOutcome {
        failures,
        cases: fixtures.len(),
    }
}

/// CLI entry point; returns the process exit code.
pub fn run_cli(root: &Path, self_test: bool, invert: Option<&str>) -> i32 {
    if self_test || invert.is_some() {
        let outcome = run_env_self_test(invert);
        return report_self_test("check-env-example", &outcome);
    }

    let env_example = load_env_example(root);
    let docs: String = super::docs::DOC_FILES
        .iter()
        .filter_map(|file| std::fs::read_to_string(root.join(file)).ok())
        .collect::<Vec<_>>()
        .join("\n");
    let usage = collect_env_var_usage(root);
    let config_defaults = match collect_config_defaults(root) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("{err}");
            return 1;
        }
    };
    let documented_defaults = collect_documented_defaults(&docs);
    let allow_extra: HashSet<String> = RUNTIME_ONLY_ENV_KEYS
        .iter()
        .map(|k| k.to_string())
        .collect();
    let config_default = |name: &str| config_defaults.get(name).cloned();
    let options = EnvParityOptions {
        config_default: &config_default,
        documented_defaults: &documented_defaults,
        require_documented_defaults: MIN_DOCUMENTED_DEFAULTS,
        allow_extra_keys: &allow_extra,
    };
    let crate::checks::env_example::EnvParityResult { findings, compared } =
        check_env_example_parity(&env_example, usage.keys().cloned(), &options);
    println!("{ENV_EXAMPLE_FILE} ↔ config parity check\n");
    println!(
        "Checked {} template key(s), {} env var(s) and {} documented default(s).\n",
        env_example.keys.len(),
        usage.len(),
        compared
    );
    if findings.is_empty() {
        println!("No drift found.");
        return 0;
    }
    for finding in &findings {
        println!("  - {}", finding.message);
    }
    eprintln!("\n{} env parity drift item(s) found.", findings.len());
    1
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_self_test_passes() {
        let outcome = run_env_self_test(None);
        assert!(outcome.failures.is_empty(), "{:?}", outcome.failures);
        assert_eq!(outcome.cases, 7);
    }

    #[test]
    fn env_self_test_inverted_expectation_fails() {
        let outcome = run_env_self_test(Some("consistent template"));
        assert_eq!(outcome.failures.len(), 1);
        assert!(outcome.failures[0].contains("[inverted expectation]"));
    }

    #[test]
    fn env_self_test_rejects_unknown_invert() {
        let outcome = run_env_self_test(Some("no such case"));
        assert!(outcome.failures[0].contains("unknown --self-test-invert"));
    }

    #[test]
    fn parse_env_example_counts_comments_and_first_wins() {
        let keys = parse_env_example("# COMMENTED=1\nKEY=a\nKEY=b\n# HASHED = x y\nnot a line\n");
        assert_eq!(keys.get("COMMENTED").map(String::as_str), Some("1"));
        assert_eq!(keys.get("KEY").map(String::as_str), Some("a"));
        assert_eq!(keys.get("HASHED").map(String::as_str), Some("x y"));
        assert_eq!(keys.len(), 3);
    }
}
