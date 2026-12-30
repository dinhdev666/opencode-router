use std::process::Command;

fn bin() -> Command {
    Command::new(env!("CARGO_BIN_EXE_okr-tools"))
}

#[test]
fn docs_self_test_and_invert_cli() {
    let output = bin().args(["check-docs", "--self-test"]).output().unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("check-docs self-test passed (20 fixture(s))."));

    let output = bin()
        .args(["check-docs", "--self-test-invert", "undocumented env var"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("[inverted expectation]"), "{stderr}");

    let output = bin()
        .args(["check-docs", "--self-test-invert", "typo"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("unknown --self-test-invert fixture"));
    assert!(stderr.contains("clean fixture tree"));
}

#[test]
fn env_self_test_and_invert_cli() {
    let output = bin()
        .args(["check-env-example", "--self-test"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("check-env-example self-test passed (7 fixture(s))."));

    let output = bin()
        .args([
            "check-env-example",
            "--self-test-invert",
            "consistent template",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("[inverted expectation]"), "{stderr}");
}

#[test]
fn commit_self_test_and_invert_cli() {
    let output = bin()
        .args(["check-commits", "--self-test"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("commit-message self-test passed (13 case(s))."));

    let output = bin()
        .args([
            "check-commits",
            "--self-test-invert",
            "bad type via --single",
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("[inverted expectation]"), "{stdout}");

    let output = bin()
        .args(["check-commits", "--self-test-invert", "no such case"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("unknown --self-test-invert case"));
}

#[test]
fn check_workflows_cli_passes_on_workspace() {
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let output = bin()
        .args(["check-workflows"])
        .current_dir(root)
        .output()
        .unwrap();
    assert!(output.status.success(), "{:?}", output);
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(
        stdout.contains("Workflow action pins: all external actions use full commit SHAs."),
        "{stdout}"
    );
}

#[test]
fn semver_cli() {
    assert!(bin()
        .args(["strict-semver", "1.2.3-rc.1"])
        .output()
        .unwrap()
        .status
        .success());
    let output = bin()
        .args(["strict-semver", "1.2.3+build"])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("not strict SemVer"));
}
