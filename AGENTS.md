# AGENTS.md

Guidance for AI coding agents (and humans acting like one) working on this repository.
Read this together with `CONTRIBUTING.md` and `docs/SPEC.md` before editing code.

## What this project is

**OpenCode Router** — a self-hosted multi-provider LLM gateway. Clients speak OpenAI
(`/v1/chat/completions`, `/v1/responses`) or Anthropic (`/v1/messages`) and the gateway
forwards each request to one of several interchangeable providers using round-robin
rotation with failover, so a rate-limited provider never stops traffic. A Leptos CSR
dashboard (compiled to WebAssembly) manages providers, models, API keys, logs and settings.

Stack: Rust (toolchain pinned in `rust-toolchain.toml`), Axum 0.8 + Tokio, rusqlite
(bundled SQLite), Leptos 0.8 CSR + Trunk v0.22.3 + standalone Tailwind CSS v4.1.14.
No Node.js or pnpm anywhere. Default port **20125**. Single native binary `okr` plus static
`web/dist`.

## Golden rules

1. **Frozen contracts.** `crates/okr-core/src/{types,settings,config,crypto,errors,models,validation}.rs`,
   `crates/okr-db/src/*`, `crates/okr-gateway/src/*`,
   `crates/okr-admin/src/*`, `crates/okr-server/src/*` and `crates/okr-web/src/*` are the shared
   contract. Changing observable behavior requires updating `docs/SPEC.md` in the same PR and
   re-running the full verification suite (`cargo xtask verify`).
2. **Pass-through fidelity.** The gateway must forward request/response bodies
   byte-for-byte (streaming frames included) except for the documented `x_opencode` stripping
   and reasoning-effort normalization. Do not "clean up", re-serialize or drop fields in
   chat/responses/messages payloads.
3. **One log row per client request.** Any new gateway path must log through the
   existing helpers and must not duplicate `request_logs` rows (the documented CORS-preflight
   and auth-failure-throttle exceptions stay exceptions).
4. **Secrets never leave the server.** Provider API keys are masked in every admin
   response; gateway keys are stored as SHA-256 hashes and returned in plaintext
   exactly once at creation. Never log raw keys.
5. **No new dependencies without justification.** Prefer the Rust standard library and
   workspace dependencies already in `Cargo.toml`. If a dependency is unavoidable, pin it
   and explain why in the PR.
6. **Never weaken auth.** Gateway API-key auth, dashboard HMAC sessions, CSRF checks, the
   brute-force guard, the SSRF guard and the server-side `/dashboard` gate are mandatory.
7. **CSP delta is deliberate.** WASM requires `'wasm-unsafe-eval'` in `script-src` alongside the
   inline-script hashes. That is the only intentional contract delta of the Rust rewrite and the
   only allowed security-header change; never add `'unsafe-eval'` or remote origins.

## Commands

```bash
cargo xtask build          # release build of workspace binaries, standalone Tailwind, Trunk -> web/dist
cargo run -p okr-server    # run the debug server (port 20125, serves web/dist); binary target/debug/okr
target/release/okr         # run the release server
cargo test --workspace     # all workspace unit/integration tests (including okr-web)
cargo xtask verify         # one local gate mirroring CI (fmt -> clippy -> test -> check-docs -> check-env-example -> check-workflows -> self-tests -> commit lint -> build -> smoke -> e2e)
cargo xtask verify --fast  # same gate without build + e2e (pre-commit loop; smoke prints SKIP without a binary and is skipped when the okr binary is older than its sources)
cargo xtask verify --list  # print ordered stages and their commands
cargo fmt --all -- --check # rustfmt
cargo clippy --workspace --all-targets -- -D warnings
cargo xtask check-docs     # doc-drift check: env vars, routes, settings vs docs/SPEC.md + docs/API.md + .env.example
cargo xtask check-env-example  # .env.example <-> server config env parity + documented-default comparison
cargo xtask check-workflows    # enforce full commit-SHA pins on external GitHub Actions
cargo xtask check-commits      # Conventional Commits linter (origin/main..HEAD; SKIPs without that ref)
cargo xtask smoke          # boot the built okr binary on a free port: /health, /dashboard -> /login, clean SIGTERM
cargo xtask backup         # verified online SQLite backup into <DATA_DIR>/backups (keeps newest 14)
cargo xtask live-check     # smoke test a real provider (skips on upstream 429)
cargo xtask screenshots --strict   # headless Chrome UI check; fails (not SKIP) without Chrome
cargo run -p okr-e2e       # full acceptance: real okr binary + deterministic in-process mock upstreams
cargo run -p okr-e2e -- mock-upstream   # standalone mock upstream
```

`cargo xtask verify` stops at the first failing stage, prints a per-stage timing line and exits non-zero. Each
stage runs in its own process group on Unix; on timeout the group receives `SIGTERM`, then `SIGKILL` after a
5 s grace period (Windows uses `taskkill /T /F`). The `lint-commits` stage prints an explicit SKIP (exit 0)
when the checkout has no `origin/main` ref and fails on any real violation. `--fast` skips `build` and
`e2e`; `smoke` stays in the fast gate, prints SKIP when the `okr` binary is absent, and is skipped with a
logged reason when the binary is older than `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` or any
`crates/**/*.rs` / `Cargo.toml`.

Negative self-tests (they build throw-away fixtures and must reject every bad case; CI runs them
in the `Lint & test` job):

```bash
cargo xtask check-docs --self-test             # check-docs fixtures (20 cases)
cargo xtask check-env-example --self-test      # check-env-example fixtures (7 cases)
cargo xtask check-commits --self-test          # commit-linter fixtures (13 cases)
cargo xtask check-docs --self-test-invert "undocumented env var"          # must FAIL
cargo xtask check-env-example --self-test-invert "documented default contradicts the code"
cargo xtask check-commits --self-test-invert "bad type via --single"
```

`--self-test-invert <case>` deliberately flips one case's expectation, so it must exit
non-zero with `[inverted expectation]` in the output — that proves the self-test is able to
fail. An unknown case name (a typo) fails and prints the valid names instead of passing. Fixture floors are
docs 20, env 7 and commits 13 cases; every expected case name must register and run.

Commit linting locally:

```bash
cargo xtask check-commits                              # origin/main..HEAD
cargo xtask check-commits <base-sha> <head-sha> "<pr title>"
cargo xtask check-commits --single <sha>               # lint exactly one commit
cargo xtask check-commits --self-test
```

### Tooling env knobs

Every knob read by a tool or harness (this list is complete; defaults in parentheses):

| Tool | Knob | Meaning |
| --- | --- | --- |
| `okr-tools` | `OKR_BIN` | Path to the `okr` server binary (default: `target/release/okr`, else `target/debug/okr`) |
| `okr-tools` | `OKR_E2E_BIN` | Path to `okr-e2e` for the mock upstream (default: target dir) |
| `okr-tools` | `TRUNK_BIN` / `TAILWIND_BIN` | Override the standalone Trunk / Tailwind CLI executables |
| `okr-tools` | `CHROME_PATH` | Chrome/Chromium binary for `screenshots` (default: the macOS Chrome path) |
| `okr-e2e` | `E2E_PORT` (20197) | Gateway port of the main harness |
| `okr-e2e` | `E2E_MOCK_A_PORT` (20196) | Mock upstream A port |
| `okr-e2e` | `E2E_MOCK_B_PORT` (20195) | Mock upstream B port |
| `okr-e2e` | `E2E_ALT_PORT` | Fixed port for auxiliary servers (SSRF, brute-force, secondary server); default: free ephemeral port (boot failures use ephemeral ports) |
| `okr-e2e` | `E2E_REQUEST_TIMEOUT_MS` (30000) | Per-request deadline applied to every harness HTTP call |
| `okr-e2e` | `OKR_BIN` | Path to the built `okr` binary (default: `$CARGO_TARGET_DIR/{debug,release}/okr`, else `target/{debug,release}/okr`) |
| `okr-e2e` | `E2E_SKIP_MISSING_BINARY` (unset) | `1`/`true` = exit 0 with `SKIP:` when the binary is missing |
| `okr-e2e mock-upstream` | `MOCK_PORT` (20196) | Mock upstream port |
| `okr-e2e mock-upstream` | `MOCK_NAME` (`mock`) | Provider/model name the mock advertises |
| `okr-e2e mock-upstream` | `MOCK_KEY` (`sk-dummy-123`) | API key the mock expects |
| `okr-tools live-check` | `LIVE_PORT` (20194) | Router port for the live check |
| `okr-tools live-check` | `LIVE_UPSTREAM` (fallback `E2E_UPSTREAM`, default `http://127.0.0.1:20123/v1`) | Real provider base URL |
| `okr-tools live-check` | `LIVE_KEY` (fallback `E2E_UPSTREAM_KEY`, default `sk-dummy-123`) | Real provider API key |
| `okr-tools live-check` | `LIVE_MODEL` (`opencode/flint-40b-free`) | Chat/responses model under test |
| `okr-tools live-check` | `LIVE_VISION_MODEL` (`opencode/hy4-flash-free`) | Vision model under test |
| `okr-tools live-check` | `LIVE_REQUEST_TIMEOUT_MS` (60000) | Per-request deadline for the live check |
| `okr-tools check-commits` | `PR_TITLE` (unset) | PR title linted alongside the commits (set by CI from `github.event.pull_request.title`) |
| `okr-tools check-commits` | `PR_BODY` (unset) | PR body checked for a `BREAKING CHANGE:`/`BREAKING-CHANGE:` footer when the PR title uses `!`; a missing body counts as no footer (set by CI from `github.event.pull_request.body`) |

`screenshots` flags: `--out <dir>` (`./tmp/screenshots`), `--port <n>` (20193), `--mockPort <n>` (20192),
`--cdpPort <n>` (9333), `--strict` (fail instead of skipping when Chrome is unusable). The optional
`Browser UI smoke` CI job runs it only on manual `workflow_dispatch`; it is not part of the required PR gate
(see `README.md` -> Verification).

Before opening a PR run `cargo xtask verify` (or at least
`cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace && cargo xtask check-docs && cargo xtask check-workflows && cargo xtask build && cargo run -p okr-e2e`).

## Layout

| Path | What lives there |
| --- | --- |
| `crates/okr-core/src/config.rs` | environment configuration (port, data dir, secrets, dotenv loading) |
| `crates/okr-core/src/types.rs` | shared domain types |
| `crates/okr-core/src/settings.rs` | default settings registry (`DEFAULT_SETTINGS_ENTRIES`) and legacy-default constants |
| `crates/okr-core/src/crypto.rs` | scrypt password hashing, SHA-256 key hashes, HMAC signing, random helpers |
| `crates/okr-db/src/` | SQLite schema (`schema.rs`), migrations, `Repo` repositories (`repos.rs` and domain modules are the only DB access layer) |
| `crates/okr-gateway/src/` | `/v1/*` auth, rotation, pass-through proxy (`proxy.rs`, `payload.rs`, `affinity.rs`), `/v1/models`, CORS, throttles, SSRF, security headers |
| `crates/okr-admin/src/` | `/admin/api/*` (auth, providers, models, keys, logs, settings, transfer, audit, metrics, diagnostics), scheduler, retention, SSE events |
| `crates/okr-server/src/` | Axum app assembly, middleware, static/SPA serving, boot/shutdown, `/health`/`/ready`, `healthcheck` subcommand, binary `okr` |
| `crates/okr-server/src/health.rs` | `APP_VERSION` from `CARGO_PKG_VERSION` (workspace `Cargo.toml`) for `/health`, admin responses and snapshots |
| `crates/okr-core/tests`, `crates/okr-db/tests`, `crates/okr-gateway/tests`, `crates/okr-admin/tests`, `crates/okr-tools/tests`, `crates/okr-e2e/tests` | Rust unit/integration tests per crate (including oracle DB/hash/snapshot parity fixtures) |
| `crates/okr-web/` | Leptos 0.8 CSR dashboard (Trunk root, builds to `web/dist`; `styles.css` Tailwind input; `public/` assets/fonts/licenses) |
| `crates/okr-tools/` | `xtask` + `okr-tools` binaries: build, verify gate, docs/env/commit/workflow checkers, smoke, backup, live-check, screenshots, release-tag helpers |
| `crates/okr-e2e/` | Rust acceptance harness: in-process mock upstreams, recording upstream, SSE/HTTP helpers, 148 named checks |
| `tests/fixtures/` | Oracle SQLite database and encrypted snapshot fixture used by Rust parity tests |
| `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` | workspace, committed lockfile, pinned toolchain + `wasm32-unknown-unknown` |
| `docs/` | `SPEC.md` (contract), `API.md` (gateway reference), screenshots |
| `.github/workflows/` | CI and image publishing |

## Code conventions

- Rust 2021 edition, `cargo fmt` clean, `cargo clippy --workspace --all-targets -- -D warnings` clean.
- Keep Axum handlers small; push reusable logic into `okr-core`, `okr-gateway` or `okr-admin`. DB access
  goes through `okr_db::Repo` (or the gateway's `GatewayRepo` seam); no ad-hoc SQL in handlers.
- DB transactions are synchronous and must never hold the connection lock across `.await`.
- Errors returned to clients must use the surface-appropriate shape (`okr_core::errors::ApiError` and the
  admin `HttpError`); never leak stack traces or raw SQLite/framework messages.
- WebAssembly/browser constraints apply to `okr-web`: `wasm32-unknown-unknown`, no native-only dependencies,
  no Node tooling. UI: follow the existing glassmorphism design system (Tailwind tokens in
  `crates/okr-web/styles.css`), inline Lucide icons (`src/icons.rs`), self-hosted Inter font, system/light/dark
  parity. Keep UI copy and code comments in English.
- Comments explain *why*, not *what*.
- `crates/okr-web/public/styles.css` is generated by the standalone Tailwind CLI; do not hand-edit it.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/) are enforced by CI
(`okr-tools check-commits`) and by branch protection:

```
<type>(<scope>)!: <description>
```

Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
Scopes are optional (examples: `gateway`, `admin`, `web`, `db`, `core`, `server`, `tools`, `ci`, `docs`, `repo`) and must match
`[a-z0-9][a-z0-9._/-]*`. The description must start with a lowercase letter (Unicode-aware: `Ä`, `修正` and
emoji-leading descriptions are rejected), must not end with a period and the whole subject is ≤ 100 chars.
Real merge commits are excluded via `git log --no-merges`; `fixup!`/`squash!`/`amend!` and the tooling's own
`Revert "…"`/`Initial commit` subjects are skipped **for commit records only** — a PR title is user-authored
and is written to `main` verbatim by the squash merge, so it is always linted against the convention. CI lints
pushes to `main` as well as PRs. An explicitly supplied base/head range that contains zero commits fails
instead of passing an empty check, and a lone positional revision is rejected instead of being silently
dropped. Without an `origin/main` ref the no-argument range prints an explicit SKIP (exit 0); `--single`
combined with positional revisions is an error. A `!` subject requires a `BREAKING CHANGE:`/`BREAKING-CHANGE:`
footer in the commit body; for a PR title the footer must be in the PR body (`PR_BODY`), and a missing body
counts as empty.

## PR workflow

`main` is protected: direct pushes are rejected. Create a branch, open a PR, wait for
the required checks (`Commit messages`, `Lint & test`, `Build & e2e`), then squash-merge.
`Lint & test` stays a single job named exactly that (branch protection matches the job name) and runs
`cargo xtask verify --fast`. Non-required jobs: `Windows checks` (fast gate + Trunk/Tailwind install +
build + smoke on `windows-latest`), `Docker image` (compose validation, image build, container smoke and
HEALTHCHECK), and `Browser UI smoke` (manual `workflow_dispatch` only).

## What to avoid

- Editing `target/`, `web/dist/`, `data/`, `tmp/` or generated `crates/okr-web/public/styles.css`.
- Committing `.env`, database files, provider keys or dashboard session secrets.
- Bypassing `okr_db::Repo` with ad-hoc SQL outside `crates/okr-db` (gateway hot path goes through
  `GatewayRepo`).
- Weakening the enforcement checks to make them pass: `cargo xtask check-docs`, `check-env-example`, the
  commit-message linter and the e2e single-log-row assertions must report real problems. Fix the docs/code,
  not the checker.
- Adding Node/pnpm/Vite/React/Fastify/vitest/tsx tooling or instructions; the project is Rust-only.
- Adding `'unsafe-eval'` or remote origins to the CSP; only `'wasm-unsafe-eval'` is allowed.
- Adding Chinese/Japanese/Vietnamese comments or UI copy to code that is otherwise English.
- Force-pushing `main` (blocked by protection) or disabling CI checks to merge.
