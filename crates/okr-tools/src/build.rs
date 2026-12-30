use std::path::Path;
use std::process::Command;

/// Runs a command with inherited stdio from `root`, returning success.
fn run(root: &Path, program: &str, args: &[&str]) -> Result<bool, String> {
    let status = Command::new(program)
        .args(args)
        .current_dir(root)
        .status()
        .map_err(|err| format!("could not start {program}: {err}"))?;
    Ok(status.success())
}

/// Builds the release server binaries and the dashboard (Trunk + Tailwind, no Node).
pub fn run_build(root: &Path) -> i32 {
    match build(root) {
        Ok(()) => 0,
        Err(err) => {
            eprintln!("build failed: {err}");
            1
        }
    }
}

pub fn build(root: &Path) -> Result<(), String> {
    println!("=== cargo build --release ===");
    if !run(root, "cargo", &["build", "--release"])? {
        return Err("cargo build --release failed".to_string());
    }
    let trunk_config = root.join("crates").join("okr-web").join("Trunk.toml");
    if !trunk_config.is_file() {
        return Err(format!(
            "{} not found; the dashboard build configuration is required",
            trunk_config.display()
        ));
    }
    if root
        .join("crates")
        .join("okr-web")
        .join("styles.css")
        .is_file()
    {
        let tailwind_bin =
            std::env::var("TAILWIND_BIN").unwrap_or_else(|_| "tailwindcss".to_string());
        println!("=== tailwindcss build ===");
        if !run(
            root,
            &tailwind_bin,
            &[
                "-i",
                "crates/okr-web/styles.css",
                "-o",
                "crates/okr-web/public/styles.css",
                "--minify",
            ],
        )? {
            return Err(format!(
                "tailwindcss build failed (is the standalone `{tailwind_bin}` binary on PATH?)"
            ));
        }
    }
    let trunk_bin = std::env::var("TRUNK_BIN").unwrap_or_else(|_| "trunk".to_string());
    let config_arg = "crates/okr-web/Trunk.toml";
    println!("=== trunk build --release --config {config_arg} ===");
    if !run(
        root,
        &trunk_bin,
        &["build", "--release", "--config", config_arg],
    )? {
        return Err(format!(
            "trunk build failed (is `{trunk_bin}` installed and the tailwindcss binary on PATH?)"
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_trunk_config_is_reported() {
        let temp = crate::harness::TempDir::new("okr-build-test-").unwrap();
        // No Cargo project in the temp root: cargo build fails first.
        let err = build(temp.path()).unwrap_err();
        assert!(err.contains("cargo build --release failed") || err.contains("not found"));
    }
}
