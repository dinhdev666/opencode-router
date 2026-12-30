//! okr-e2e binary: full acceptance harness (`run`, default) and standalone
//! deterministic mock upstream (`mock-upstream`).

use clap::{Parser, Subcommand};
use okr_e2e::config;
use okr_e2e::harness::{locate_okr_binary, Harness, HarnessConfig};
use okr_e2e::mock::start_mock;
use okr_e2e::report::{completeness_failures, Reporter};

#[derive(Parser, Debug)]
#[command(name = "okr-e2e", about = "OpenCode Router Rust acceptance harness")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// Run the full acceptance harness against the built okr binary (default).
    Run {
        /// Exit 0 with a SKIP message when the okr binary is missing.
        #[arg(long)]
        skip_if_missing: bool,
        /// Only run checks whose name contains this substring (debugging aid).
        #[arg(long)]
        filter: Option<String>,
    },
    /// Run only the deterministic mock upstream (MOCK_PORT/MOCK_NAME/MOCK_KEY).
    #[command(alias = "mock")]
    MockUpstream,
}

fn env_truthy(name: &str) -> bool {
    std::env::var(name)
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes" | "on"
            )
        })
        .unwrap_or(false)
}

async fn run_mock_upstream() -> i32 {
    let port = match config::parse_port(
        "MOCK_PORT",
        std::env::var("MOCK_PORT").ok().as_deref(),
        config::DEFAULT_MOCK_PORT,
    ) {
        Ok(port) => port,
        Err(error) => {
            eprintln!("mock upstream: {error}");
            return 1;
        }
    };
    let name = std::env::var("MOCK_NAME").unwrap_or_else(|_| config::DEFAULT_MOCK_NAME.to_string());
    let key = std::env::var("MOCK_KEY").unwrap_or_else(|_| config::DEFAULT_MOCK_KEY.to_string());
    let handle = match start_mock(port, &name, &key).await {
        Ok(handle) => handle,
        Err(error) => {
            eprintln!("mock upstream: {error}");
            return 1;
        }
    };
    println!(
        "mock upstream \"{name}\" listening on http://127.0.0.1:{}/v1",
        handle.port
    );
    wait_for_shutdown_signal().await;
    handle.shutdown().await;
    0
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut terminate = match signal(SignalKind::terminate()) {
            Ok(stream) => stream,
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {},
            _ = terminate.recv() => {},
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn run_harness(skip_if_missing: bool, filter: Option<String>) -> i32 {
    let binary = match locate_okr_binary() {
        Ok(binary) => binary,
        Err(message) => {
            if skip_if_missing || env_truthy("E2E_SKIP_MISSING_BINARY") {
                println!("SKIP: {message}");
                return 0;
            }
            eprintln!("error: {message}");
            eprintln!("hint: build `okr` first (cargo build -p okr-server), set OKR_BIN, or pass --skip-if-missing");
            return 1;
        }
    };
    let cfg = match HarnessConfig::from_env() {
        Ok(cfg) => cfg,
        Err(error) => {
            eprintln!("error: {error}");
            return 1;
        }
    };
    let shutdown = wait_for_shutdown_signal();
    tokio::pin!(shutdown);
    let harness = tokio::select! {
        result = Harness::start(binary, cfg) => match result {
            Ok(harness) => harness,
            Err(error) => {
                eprintln!("e2e setup failed: {error}");
                return 1;
            }
        },
        _ = &mut shutdown => {
            eprintln!("interrupted during e2e setup; exiting");
            return 130;
        }
    };
    println!(
        "\nOpenCode Router e2e — server {}, mocks {} / {}, data {}\n",
        harness.base,
        harness.mock_a_url(),
        harness.mock_b_url(),
        harness.data_dir.display()
    );
    let mut reporter = Reporter::with_filter(filter);
    // Default signal termination skips Drop, leaving the server child (and its fixed
    // ports) alive; tear the harness down explicitly before exiting.
    tokio::select! {
        _ = okr_e2e::scenarios::run_all(&harness, &mut reporter) => {
            harness.shutdown().await;
        }
        _ = &mut shutdown => {
            println!("\ninterrupted; shutting down e2e harness");
            harness.shutdown().await;
            return 130;
        }
    }

    let failed = reporter.failed();
    let total = reporter.results.len();
    println!("\n{}/{} checks passed", total - failed, total);
    if failed > 0 {
        println!("\nFailures:");
        for result in reporter.results.iter().filter(|result| !result.ok) {
            println!("  - {}: {}", result.name, result.detail);
        }
    }
    if reporter.is_filtered() {
        println!("(filtered run: completeness floor skipped)");
        return if failed > 0 { 1 } else { 0 };
    }
    let completeness = completeness_failures(&reporter.names(), total, failed);
    if !completeness.is_empty() {
        println!("\nIncomplete e2e run:");
        for problem in &completeness {
            println!("  - {problem}");
        }
        return 1;
    }
    println!("All e2e checks passed.");
    0
}

#[tokio::main]
async fn main() {
    let cli = Cli::parse();
    let code = match cli.command.unwrap_or(Command::Run {
        skip_if_missing: false,
        filter: None,
    }) {
        Command::MockUpstream => run_mock_upstream().await,
        Command::Run {
            skip_if_missing,
            filter,
        } => run_harness(skip_if_missing, filter).await,
    };
    std::process::exit(code);
}
