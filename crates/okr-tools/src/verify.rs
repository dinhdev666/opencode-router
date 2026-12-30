use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

pub const STAGE_KILL_GRACE_MS: u64 = 5_000;

#[derive(Debug, Clone)]
pub struct VerifyStage {
    pub id: &'static str,
    pub label: &'static str,
    pub slow: bool,
    pub timeout_ms: u64,
    /// Each entry is one command: program token ("cargo" or "__self__") plus args.
    pub commands: Vec<Vec<String>>,
}

fn command(program: &str, args: &[&str]) -> Vec<String> {
    let mut entry = vec![program.to_string()];
    entry.extend(args.iter().map(|s| s.to_string()));
    entry
}

pub fn verify_stages() -> Vec<VerifyStage> {
    vec![
        VerifyStage {
            id: "fmt",
            label: "rustfmt",
            slow: false,
            timeout_ms: 5 * 60_000,
            commands: vec![command("cargo", &["fmt", "--all", "--", "--check"])],
        },
        VerifyStage {
            id: "clippy",
            label: "clippy",
            slow: false,
            timeout_ms: 15 * 60_000,
            commands: vec![command(
                "cargo",
                &[
                    "clippy",
                    "--workspace",
                    "--all-targets",
                    "--",
                    "-D",
                    "warnings",
                ],
            )],
        },
        VerifyStage {
            id: "test",
            label: "unit tests",
            slow: false,
            timeout_ms: 15 * 60_000,
            commands: vec![command("cargo", &["test", "--workspace"])],
        },
        VerifyStage {
            id: "check-docs",
            label: "documentation drift",
            slow: false,
            timeout_ms: 3 * 60_000,
            commands: vec![command("__self__", &["check-docs"])],
        },
        VerifyStage {
            id: "check-env-example",
            label: "env template parity",
            slow: false,
            timeout_ms: 3 * 60_000,
            commands: vec![command("__self__", &["check-env-example"])],
        },
        VerifyStage {
            id: "check-workflows",
            label: "workflow action pins",
            slow: false,
            timeout_ms: 3 * 60_000,
            commands: vec![command("__self__", &["check-workflows"])],
        },
        VerifyStage {
            id: "self-test-docs",
            label: "checker self-tests (docs)",
            slow: false,
            timeout_ms: 3 * 60_000,
            commands: vec![
                command("__self__", &["check-docs", "--self-test"]),
                command("__self__", &["check-env-example", "--self-test"]),
            ],
        },
        VerifyStage {
            id: "self-test-commits",
            label: "checker self-tests (commits)",
            slow: false,
            timeout_ms: 5 * 60_000,
            commands: vec![command("__self__", &["check-commits", "--self-test"])],
        },
        VerifyStage {
            id: "lint-commits",
            label: "commit-message lint",
            slow: false,
            timeout_ms: 3 * 60_000,
            commands: vec![command("__self__", &["check-commits"])],
        },
        VerifyStage {
            id: "build",
            label: "build",
            slow: true,
            timeout_ms: 20 * 60_000,
            commands: vec![command("__self__", &["build"])],
        },
        VerifyStage {
            id: "smoke",
            label: "server boot smoke",
            slow: false,
            timeout_ms: 3 * 60_000,
            commands: vec![command("__self__", &["smoke"])],
        },
        VerifyStage {
            id: "e2e",
            label: "end-to-end acceptance",
            slow: true,
            timeout_ms: 25 * 60_000,
            commands: vec![command(
                "cargo",
                &["run", "-p", "okr-e2e", "--bin", "okr-e2e", "--"],
            )],
        },
    ]
}

pub fn plan_stages(fast: bool) -> Vec<VerifyStage> {
    verify_stages()
        .into_iter()
        .filter(|stage| !fast || !stage.slow)
        .collect()
}

fn describe(stage: &VerifyStage) -> String {
    stage
        .commands
        .iter()
        .map(|cmd| cmd.join(" "))
        .collect::<Vec<_>>()
        .join(" && ")
}

#[cfg(unix)]
fn configure_process_group(command: &mut Command) {
    use std::os::unix::process::CommandExt;
    command.process_group(0);
}

#[cfg(not(unix))]
fn configure_process_group(_command: &mut Command) {}

fn kill_tree(pid: u32, signal: &str) {
    if cfg!(windows) {
        let _ = Command::new("taskkill")
            .args(["/pid", &pid.to_string(), "/t", "/f"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        return;
    }
    let _ = Command::new("kill")
        .arg(format!("-{signal}"))
        .arg(format!("-{pid}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(unix)]
fn group_alive(pid: u32) -> bool {
    Command::new("kill")
        .arg("-0")
        .arg(format!("-{pid}"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(not(unix))]
fn group_alive(_pid: u32) -> bool {
    false
}

fn resolve_command(root: &Path, entry: &[String], self_exe: &Path) -> (String, Vec<String>) {
    let program = &entry[0];
    let args: Vec<String> = entry.iter().skip(1).cloned().collect();
    if program == "__self__" {
        (self_exe.to_string_lossy().to_string(), args)
    } else {
        let _ = root;
        (program.clone(), args)
    }
}

fn run_one(root: &Path, self_exe: &Path, label: &str, entry: &[String], timeout_ms: u64) -> bool {
    let (program, args) = resolve_command(root, entry, self_exe);
    let mut command = Command::new(&program);
    command.args(&args).current_dir(root).stdin(Stdio::null());
    configure_process_group(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => {
            eprintln!("\n{label}: could not start {program} — {err}");
            return false;
        }
    };
    let pid = child.id();
    let started = Instant::now();
    let budget = Duration::from_millis(timeout_ms);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return status.success();
            }
            Ok(None) => {}
            Err(err) => {
                eprintln!("\n{label}: wait failed — {err}");
                return false;
            }
        }
        if started.elapsed() > budget {
            eprintln!(
                "\n{label}: exceeded its {}s budget; terminating `{}`",
                timeout_ms / 1000,
                entry.join(" ")
            );
            kill_tree(pid, "TERM");
            let grace_deadline = Instant::now() + Duration::from_millis(STAGE_KILL_GRACE_MS);
            loop {
                if let Ok(Some(_)) = child.try_wait() {
                    break;
                }
                if Instant::now() >= grace_deadline {
                    eprintln!("\n{label}: still alive after SIGTERM; sending SIGKILL to its process group");
                    kill_tree(pid, "KILL");
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            // Wait for the whole process group to disappear.
            let tree_deadline = Instant::now() + Duration::from_millis(STAGE_KILL_GRACE_MS);
            while group_alive(pid) && Instant::now() < tree_deadline {
                std::thread::sleep(Duration::from_millis(25));
            }
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Freshness {
    Missing,
    Fresh,
    Stale,
}

fn newest_build_input(root: &Path) -> Option<(String, SystemTime)> {
    let mut newest: Option<(String, SystemTime)> = None;
    let mut consider = |rel: String, path: PathBuf| {
        if let Ok(metadata) = std::fs::metadata(&path) {
            if metadata.is_file() {
                if let Ok(modified) = metadata.modified() {
                    if newest
                        .as_ref()
                        .map(|(_, time)| modified > *time)
                        .unwrap_or(true)
                    {
                        newest = Some((rel, modified));
                    }
                }
            }
        }
    };
    for rel in ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"] {
        consider(rel.to_string(), root.join(rel));
    }
    fn walk(root: &Path, dir: &Path, newest: &mut Option<(String, SystemTime)>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<_> = entries.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if path.is_dir() {
                if name == "target" || name == "node_modules" {
                    continue;
                }
                walk(root, &path, newest);
            } else {
                let is_input = name == "Cargo.toml" || name.ends_with(".rs");
                if is_input {
                    if let Ok(metadata) = std::fs::metadata(&path) {
                        if let Ok(modified) = metadata.modified() {
                            let rel = path
                                .strip_prefix(root)
                                .unwrap_or(&path)
                                .to_string_lossy()
                                .replace('\\', "/");
                            if newest
                                .as_ref()
                                .map(|(_, time)| modified > *time)
                                .unwrap_or(true)
                            {
                                *newest = Some((rel, modified));
                            }
                        }
                    }
                }
            }
        }
    }
    walk(root, &root.join("crates"), &mut newest);
    newest
}

fn binary_freshness(root: &Path) -> (Freshness, Option<String>) {
    let Some(binary) = crate::harness::find_binary(root, "okr") else {
        return (Freshness::Missing, None);
    };
    let Ok(built_at) = std::fs::metadata(&binary).and_then(|meta| meta.modified()) else {
        return (Freshness::Missing, None);
    };
    let Some((rel, newest)) = newest_build_input(root) else {
        return (Freshness::Fresh, None);
    };
    if newest > built_at {
        (
            Freshness::Stale,
            Some(format!(
                "{rel} is newer than the okr binary; run `cargo xtask build` before smoking it"
            )),
        )
    } else {
        (Freshness::Fresh, None)
    }
}

fn format_seconds(duration: Duration) -> String {
    format!("{:.1}s", duration.as_secs_f64())
}

pub fn run_verify(root: &Path, fast: bool, list: bool) -> i32 {
    let self_exe = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("xtask"));
    let stages = plan_stages(fast);
    if list {
        for stage in &stages {
            println!("{} ({})", stage.label, describe(stage));
        }
        return 0;
    }
    println!(
        "verify: running {} stage(s){}\n",
        stages.len(),
        if fast { " (--fast)" } else { "" }
    );
    let mut results: Vec<(&'static str, &'static str, u64)> = Vec::new();
    for stage in &stages {
        let started = Instant::now();
        println!("\n=== {} — {} ===", stage.label, describe(stage));
        if fast && stage.id == "smoke" {
            let (freshness, reason) = binary_freshness(root);
            if freshness == Freshness::Stale {
                let reason = reason.unwrap_or_default();
                println!("--- {}: skipped — {reason}", stage.label);
                results.push((stage.label, "skipped", 0));
                continue;
            }
        }
        let mut passed = true;
        for entry in &stage.commands {
            if !run_one(root, &self_exe, stage.label, entry, stage.timeout_ms) {
                passed = false;
                break;
            }
        }
        let duration = started.elapsed();
        let status = if passed { "passed" } else { "failed" };
        results.push((stage.label, status, duration.as_millis() as u64));
        println!(
            "--- {}: {status} in {}",
            stage.label,
            format_seconds(duration)
        );
        if !passed {
            println!("\nverify summary:");
            for (index, (label, status, ms)) in results.iter().enumerate() {
                println!(
                    "  {}. {label} — {status} ({})",
                    index + 1,
                    format_seconds(Duration::from_millis(*ms))
                );
            }
            println!(
                "\nFAILED at stage {} of {} ({}). Fix it and re-run `cargo xtask verify`.",
                results.len(),
                stages.len(),
                stage.label
            );
            return 1;
        }
    }
    println!("\nverify summary:");
    for (index, (label, status, ms)) in results.iter().enumerate() {
        let suffix = if *status == "skipped" {
            "skipped (see log above)"
        } else {
            *status
        };
        println!(
            "  {}. {label} — {suffix} ({})",
            index + 1,
            format_seconds(Duration::from_millis(*ms))
        );
    }
    println!("\nAll {} stage(s) passed.", results.len());
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stage_floor_and_order() {
        let stages = verify_stages();
        assert!(stages.len() >= 10);
        let ids: Vec<&str> = stages.iter().map(|s| s.id).collect();
        assert_eq!(ids.first().copied(), Some("fmt"));
        assert_eq!(ids.last().copied(), Some("e2e"));
        assert!(ids.contains(&"check-docs"));
        assert!(ids.contains(&"self-test-docs"));
        assert!(ids.contains(&"check-workflows"));
        assert!(ids.contains(&"smoke"));
        let clippy = stages.iter().find(|s| s.id == "clippy").unwrap();
        assert!(clippy.commands[0].iter().any(|arg| arg == "--workspace"));
        let test = stages.iter().find(|s| s.id == "test").unwrap();
        assert!(test.commands[0].iter().any(|arg| arg == "--workspace"));
        let fast = plan_stages(true);
        assert!(fast.iter().all(|stage| !stage.slow || stage.id == "smoke"));
        assert!(!fast
            .iter()
            .any(|stage| stage.id == "build" || stage.id == "e2e"));
    }
}
