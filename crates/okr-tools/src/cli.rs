use clap::{Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser, Debug)]
#[command(
    name = "okr-tools",
    version,
    about = "OpenCode Router operational tooling"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Build the release server binaries and the dashboard (Trunk + Tailwind).
    Build,
    /// Run the ordered verification gate (mirrors CI).
    Verify {
        #[arg(long)]
        fast: bool,
        #[arg(long)]
        list: bool,
    },
    /// Documentation drift checker with negative self-test.
    CheckDocs {
        #[arg(long)]
        self_test: bool,
        #[arg(long, value_name = "CASE")]
        self_test_invert: Option<String>,
    },
    /// .env.example parity checker with negative self-test.
    CheckEnvExample {
        #[arg(long)]
        self_test: bool,
        #[arg(long, value_name = "CASE")]
        self_test_invert: Option<String>,
    },
    /// Conventional Commits linter (range: [base] [head] [pr-title], --single, --self-test).
    CheckCommits {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<String>,
    },
    /// Enforce full commit-SHA pins on external GitHub Actions.
    CheckWorkflows,
    /// Boot the built server, check /health and /dashboard, and verify SIGTERM shutdown.
    Smoke {
        #[arg(long)]
        bin: Option<PathBuf>,
    },
    /// Verified online SQLite backup (VACUUM INTO + integrity_check + sha256).
    Backup {
        #[arg(long, default_value_t = 14)]
        keep: usize,
    },
    /// Live smoke test against a real provider endpoint.
    LiveCheck {
        #[arg(long)]
        bin: Option<PathBuf>,
    },
    /// Headless Chrome UI check over CDP (captures screenshots + console errors).
    Screenshots {
        #[arg(long)]
        out: Option<PathBuf>,
        #[arg(long)]
        port: Option<String>,
        #[arg(long = "mockPort")]
        mock_port: Option<String>,
        #[arg(long = "cdpPort")]
        cdp_port: Option<String>,
        #[arg(long)]
        strict: bool,
    },
    /// Strict SemVer 2.0.0 release-tag validator.
    StrictSemver { value: String },
    /// Print the highest stable v-tag merged into origin/main.
    HighestStableTag,
}

fn current_root() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn run(args: Vec<String>) -> i32 {
    let cli = match Cli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(err) => {
            let code = err.exit_code();
            let _ = err.print();
            return code;
        }
    };
    let root = current_root();
    match cli.command {
        Commands::Build => crate::build::run_build(&root),
        Commands::Verify { fast, list } => crate::verify::run_verify(&root, fast, list),
        Commands::CheckDocs {
            self_test,
            self_test_invert,
        } => crate::checks::docs::run_cli(&root, self_test, self_test_invert.as_deref()),
        Commands::CheckEnvExample {
            self_test,
            self_test_invert,
        } => crate::checks::env_example::run_cli(&root, self_test, self_test_invert.as_deref()),
        Commands::CheckCommits { args } => crate::checks::commits::run_commit_cli(&args, &root),
        Commands::CheckWorkflows => crate::checks::workflows::run_cli(&root),
        Commands::Smoke { bin } => {
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(err) => {
                    eprintln!("could not start async runtime: {err}");
                    return 1;
                }
            };
            runtime.block_on(crate::smoke::run_smoke_cli(&root, bin))
        }
        Commands::Backup { keep } => crate::backup::run_backup_cli(keep),
        Commands::LiveCheck { bin } => {
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(err) => {
                    eprintln!("could not start async runtime: {err}");
                    return 1;
                }
            };
            let options = crate::live::LiveOptions { root, bin };
            runtime.block_on(crate::live::run_live_cli(&options))
        }
        Commands::Screenshots {
            out,
            port,
            mock_port,
            cdp_port,
            strict,
        } => {
            let mut cli_args: Vec<String> = Vec::new();
            if let Some(out) = out {
                cli_args.push("--out".to_string());
                cli_args.push(out.to_string_lossy().to_string());
            }
            if let Some(port) = port {
                cli_args.push("--port".to_string());
                cli_args.push(port);
            }
            if let Some(mock_port) = mock_port {
                cli_args.push("--mockPort".to_string());
                cli_args.push(mock_port);
            }
            if let Some(cdp_port) = cdp_port {
                cli_args.push("--cdpPort".to_string());
                cli_args.push(cdp_port);
            }
            if strict {
                cli_args.push("--strict".to_string());
            }
            let options = match crate::screenshots::parse_screenshot_args(&root, &cli_args) {
                Ok(options) => options,
                Err(err) => {
                    eprintln!("{err}");
                    return 1;
                }
            };
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(err) => {
                    eprintln!("could not start async runtime: {err}");
                    return 1;
                }
            };
            runtime.block_on(crate::screenshots::run_screenshots_cli(&options))
        }
        Commands::StrictSemver { value } => crate::checks::semver::strict_semver_cli(&value),
        Commands::HighestStableTag => crate::checks::semver::highest_stable_tag_cli(&root),
    }
}

pub fn main_entry() {
    let code = run(std::env::args().collect());
    std::process::exit(code);
}
