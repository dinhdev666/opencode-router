pub mod commits;
pub mod docs;
pub mod env_example;
pub mod semver;
pub mod workflows;

/// Result of a checker's negative self-test.
#[derive(Debug, Clone)]
pub struct SelfTestOutcome {
    pub failures: Vec<String>,
    pub cases: usize,
}

/// Why a fixture list is unable to fail the checker (empty, too small, missing names).
pub fn registration_failures(fixtures: &[&str], minimum: usize, expected: &[&str]) -> Vec<String> {
    let mut failures = Vec::new();
    if fixtures.len() < minimum {
        failures.push(if fixtures.is_empty() {
            format!("no fixtures were registered; the self-test would pass vacuously (expected at least {minimum})")
        } else {
            format!(
                "only {} fixture(s) registered; at least {minimum} are required or the self-test passes vacuously",
                fixtures.len()
            )
        });
    }
    let missing: Vec<&str> = expected
        .iter()
        .copied()
        .filter(|name| !fixtures.contains(name))
        .collect();
    if !missing.is_empty() {
        failures.push(format!(
            "expected case(s) did not run: {}",
            missing.join(", ")
        ));
    }
    failures
}

/// Why a fixture list is unable to fail the commit linter (different noun in the message).
pub fn commit_registration_failures(
    cases: &[&str],
    minimum: usize,
    expected: &[&str],
) -> Vec<String> {
    let mut failures = Vec::new();
    if cases.len() < minimum {
        failures.push(if cases.is_empty() {
            format!("no self-test cases were registered; the self-test would pass vacuously (expected at least {minimum})")
        } else {
            format!(
                "only {} self-test case(s) registered; at least {minimum} are required or the self-test passes vacuously",
                cases.len()
            )
        });
    }
    let missing: Vec<&str> = expected
        .iter()
        .copied()
        .filter(|name| !cases.contains(name))
        .collect();
    if !missing.is_empty() {
        failures.push(format!(
            "expected case(s) did not run: {}",
            missing.join(", ")
        ));
    }
    failures
}

/// Returns the rejection for an unknown invert-case name, or null when valid.
pub fn unknown_invert_failure(names: &[&str], invert: Option<&str>, label: &str) -> Option<String> {
    let invert = invert?;
    if names.contains(&invert) {
        return None;
    }
    Some(format!(
        "unknown --self-test-invert {label} \"{invert}\"; valid {label}(s): {}",
        names.join(", ")
    ))
}

pub fn expectation_failure(
    name: &str,
    expected_clean: bool,
    clean: bool,
    invert_case: Option<&str>,
    actual_detail: Option<&str>,
) -> Option<String> {
    if clean == expected_clean {
        return None;
    }
    let actual = if clean {
        "no drift".to_string()
    } else {
        actual_detail.unwrap_or("drift").to_string()
    };
    let suffix = if invert_case == Some(name) {
        " [inverted expectation]"
    } else {
        ""
    };
    Some(format!(
        "{name}: expected {}, got {actual}{suffix}",
        if expected_clean { "no drift" } else { "drift" }
    ))
}

/// Prints the self-test result and returns the exit code.
pub fn report_self_test(label: &str, result: &SelfTestOutcome) -> i32 {
    for failure in &result.failures {
        eprintln!("FAIL  {failure}");
    }
    if result.failures.is_empty() {
        println!("{label} self-test passed ({} fixture(s)).", result.cases);
        0
    } else {
        eprintln!(
            "{label} self-test failed: {} of {} fixture(s) behaved unexpectedly.",
            result.failures.len(),
            result.cases
        );
        1
    }
}
