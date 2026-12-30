# okr-tools

Operational tooling for OpenCode Router: the `xtask` build/verification driver and the
`okr-tools` multi-call binary. Rust only — no Node or pnpm in the build, test or release path.

## Binaries

Both binaries expose the same clap command surface:

- `cargo xtask <command>` (alias in `.cargo/config.toml` → `okr-tools --bin xtask`)
- `cargo run -p okr-tools --bin okr-tools -- <command>` or the built `target/release/okr-tools`

## Commands

| Command | Purpose |
| --- | --- |
| `build` | `cargo build --release`, standalone `tailwindcss` build of `crates/okr-web/styles.css` → `crates/okr-web/public/styles.css`, then `trunk build --release --config crates/okr-web/Trunk.toml` → `web/dist`. |
| `verify [--fast] [--list]` | Ordered gate mirroring CI: `cargo fmt --all -- --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, docs drift, env parity, docs/env/commit self-tests, commit lint (SKIP without `origin/main`), build, boot smoke, e2e. `--fast` skips build + e2e and skips smoke when the `okr` binary is older than its sources. |
| `check-docs [--self-test] [--self-test-invert <case>]` | Documentation drift checker against the Rust tree: env vars read by the server crates (`std::env::var` + `env_bool`/`env_int`/`env_nonempty`), settings keys/defaults from `crates/okr-core/src/settings.rs` (`DEFAULT_SETTINGS_ENTRIES` + known bookkeeping keys), routes from Axum `.route(...)` registrations across `crates/{okr-core,okr-gateway,okr-admin,okr-server}/src` plus the gateway proxy table / `known_methods_for` paths, and `.env.example` parity; 20-fixture negative self-test. |
| `check-env-example [--self-test] [--self-test-invert <case>]` | `.env.example` ↔ config parity with the 7-fixture self-test. |
| `check-commits [<base> <head> [<pr-title>]]` | Conventional Commits linter. Also `--single <sha>`, `--self-test` (13 cases), `--self-test-invert <case>`. Reads `PR_TITLE`/`PR_BODY`; prints SKIP without `origin/main` when no range is supplied. |
| `check-workflows` | Enforces full 40-char commit-SHA pins on every external GitHub Actions `uses:`. |
| `smoke [--bin <path>]` | Boots the `okr` binary on a free loopback port with a throw-away data dir: `/health` 200 with `"status":"ok"`, `/dashboard` 302 → `/login`, clean SIGTERM. SKIPs when no binary exists. |
| `backup [--keep 14]` | `VACUUM INTO` + `PRAGMA integrity_check` + SHA-256, stored under `<DATA_DIR>/backups`, newest 14 kept. Loads `.env` and `DATA_DIR`/`PORT`/`HOST` via `okr-core::config`. |
| `live-check [--bin <path>]` | Boots `okr` and exercises a real provider: provider test, model sync, key creation, chat (stream/non-stream), responses, messages, tools, vision, `GET /v1/models`. Upstream 429 → SKIP, other failures → exit 1. |
| `screenshots [--out DIR] [--port 20193] [--mockPort 20192] [--cdpPort 9333] [--strict]` | Boots `okr` + `okr-e2e mock-upstream`, seeds demo data, drives headless Chrome over CDP (manual WebSocket client), captures login + dashboard tabs in dark/light, writes `ui-report.json`, fails on missing expected copy, wrong light theme or console errors. `--strict` fails when Chrome is unusable (otherwise SKIP). |
| `strict-semver <version>` | Strict SemVer 2.0.0 validator used by the publish workflow (rejects build metadata). |
| `highest-stable-tag` | Prints the highest stable `v<major>.<minor>.<patch>` tag merged into `origin/main` (numeric comparison, pre-releases ignored). |

## Environment knobs

- `OKR_BIN` — path to the `okr` server binary (default: `target/release/okr` or `target/debug/okr`).
- `OKR_E2E_BIN` — path to `okr-e2e` for the mock upstream (default: target dir).
- `TRUNK_BIN` / `TAILWIND_BIN` — override the standalone Trunk / Tailwind CLI executables.
- `CHROME_PATH` — Chrome/Chromium binary for `screenshots` (default: macOS Google Chrome path).
- `LIVE_PORT` (20194), `LIVE_UPSTREAM` (fallback `E2E_UPSTREAM`, default `http://127.0.0.1:20123/v1`), `LIVE_KEY` (fallback `E2E_UPSTREAM_KEY`, default `sk-dummy-123`), `LIVE_MODEL` (`opencode/flint-40b-free`), `LIVE_VISION_MODEL` (`opencode/hy4-flash-free`), `LIVE_REQUEST_TIMEOUT_MS` (60000; non-positive/non-numeric falls back to the default).
- `MOCK_PORT` (20196), `MOCK_NAME` (`mock`), `MOCK_KEY` (`sk-dummy-123`) — read by `okr-e2e mock-upstream`.
- `PR_TITLE`, `PR_BODY` — read by `check-commits` when no positional title is given.
- Harness-spawned servers always get the documented server env keys stripped, then pinned `DASHBOARD_PASSWORD=123456`, `TRUST_PROXY=false`, `ROUTER_SECRET=`, then the harness overrides; the child runs from a throw-away data dir so a repository `.env` cannot leak in.

## Self-test floors

The negative self-tests refuse to pass vacuously: `check-docs` requires 20 registered fixtures,
`check-env-example` 7, and `check-commits` 13; every expected case name must register and run.
`--self-test-invert <case>` flips one expectation and must exit non-zero with
`[inverted expectation]`; an unknown case name fails and lists the valid names.

## Build prerequisites (no Node)

- Rust toolchain from `rust-toolchain.toml` (includes `wasm32-unknown-unknown`, `rustfmt`, `clippy`).
- `trunk` v0.22.3 (prebuilt release archive; `cargo install trunk --locked` also works).
- Pinned standalone Tailwind CLI v4.1.14 on `PATH` as `tailwindcss`
  (`tailwindcss-linux-x64` / `tailwindcss-linux-arm64` / `tailwindcss-windows-x64.exe`).
- `git` for the commit linter and `highest-stable-tag`.
- Chrome/Chromium only for `screenshots`; `okr-e2e` only for the mock upstream.

The checkers scan the Rust tree only: server env reads in `crates/okr-core/src/config.rs` (plus
`crates/okr-server/src/logging.rs` and any other server-crate `.rs` file), settings in
`crates/okr-core/src/settings.rs`, Axum routes in the server crates (with the gateway's
`PROXY_ROUTES` / `known_methods_for` concrete `/v1/*` paths), `.env.example`, `docs/SPEC.md`
and `docs/API.md`. Tooling/harness env knobs (`LIVE_*`, `MOCK_*`, `E2E_*`, `OKR_BIN`,
`CHROME_PATH`, `HEALTHCHECK_HOST`, `PR_TITLE`/`PR_BODY`, …) are documented in README/AGENTS
and are intentionally out of the server env parity check.
