# Contributing to OpenCode Router

Thanks for taking the time to contribute. This document covers the development setup,
coding standards, the commit-message convention enforced by CI, and the pull-request flow.

## Development setup

Requirements:

- **Rust** toolchain pinned by `rust-toolchain.toml` (channel `1.100.1`, components `rustfmt` + `clippy`,
  target `wasm32-unknown-unknown`); `rustup` installs the pinned toolchain and target on first use inside the
  repository.
- **Trunk** `v0.22.3` on `PATH` (prebuilt release archive or `cargo install trunk --locked`), or `TRUNK_BIN`
  pointing at the binary.
- **Tailwind CSS standalone CLI** `v4.1.14` (or newer v4.1) on `PATH` as `tailwindcss`, or `TAILWIND_BIN`.
  No Node.js or pnpm is required.
- A reachable OpenAI/Anthropic-compatible provider for manual testing (optional — the
  e2e suite ships deterministic mock upstreams).
- Chrome/Chromium only for `cargo xtask screenshots`; Docker only for the container image.

Supported platforms: Linux (`x86_64` and `aarch64`, including the `linux/amd64` and
`linux/arm64` container images), macOS for local development, and Windows via the
`windows-latest` CI leg. Docker is Linux-only.

```bash
git clone https://github.com/dinhdev666/opencode-router.git
cd opencode-router
cargo xtask build   # release build of okr + okr-tools, Tailwind CSS, Trunk dashboard -> web/dist
target/release/okr  # http://127.0.0.1:20125
```

For day-to-day work:

```bash
cargo run -p okr-server   # debug build, serves web/dist on :20125 (run cargo xtask build first for assets)
cargo test --workspace    # all workspace tests (including okr-web)

# dashboard-only rebuild while the server is running
tailwindcss -i crates/okr-web/styles.css -o crates/okr-web/public/styles.css --minify
trunk build --release --config crates/okr-web/Trunk.toml
```

Default dashboard password is `123456` (change it in Settings → Security).

## Project layout

See [AGENTS.md](AGENTS.md#layout) for the full map. The important boundaries:

- `crates/okr-gateway/` — the public API surface (`/v1/*`), provider rotation, pass-through.
- `crates/okr-admin/` — the dashboard API (`/admin/api/*`), sessions, scheduler, retention.
- `crates/okr-db/` — all persistence goes through `Repo` in `crates/okr-db/src/repos.rs`.
- `crates/okr-server/` — Axum app assembly, static/SPA serving, binary `okr`.
- `crates/okr-web/` — Leptos CSR dashboard; builds to `web/dist` which the server serves.
- `crates/okr-tools/` and `crates/okr-e2e/` — build/verification tooling and the acceptance harness.
- `docs/SPEC.md` — frozen contract; update it when behaviour changes.

## Coding standards

- **Rust** 2021 edition; `cargo fmt` clean and `cargo clippy --all-targets -- -D warnings` clean.
- Keep pure helpers in `okr-core` / `okr-gateway` free of handler and framework types.
- Gateway must remain a faithful proxy: do not reshape streaming frames or JSON bodies
  except for the documented `x_opencode` stripping and reasoning normalization.
- Never log secrets (provider keys, gateway keys, session cookies).
- DB access goes through `okr_db::Repo` (or the gateway's `GatewayRepo`); transactions are synchronous and
  must not hold the DB lock across `.await`.
- Dashboard: reuse the existing design tokens/components; maintain dark/light parity; keep UI copy English.
- Add unit/integration tests in the relevant crate's `tests/` (or `#[cfg(test)]` modules) and extend
  `crates/okr-e2e` for behaviour that touches the HTTP surface.

## Commit message convention

CI enforces [Conventional Commits](https://www.conventionalcommits.org/). Every commit
on a pull request **and the pull request title** must match:

```
<type>(<scope>)!: <description>
```

| Part | Rules |
| --- | --- |
| `type` | one of `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert` |
| `scope` | optional; matches `[a-z0-9][a-z0-9._/-]*`, short noun such as `gateway`, `admin`, `web`, `db`, `core`, `server`, `tools`, `ci`, `docs`, `repo` |
| `!` | optional; marks a breaking change (add a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer to the commit body; for a breaking PR title the footer must be in the **PR body**) |
| `description` | starts with a lowercase letter (Unicode-aware), imperative, no trailing period, whole subject ≤ 100 chars |

Valid examples:

```
feat(gateway): rotate providers on 429 with cooldown
fix(admin): keep session cookie secure flag behind https proxies
docs(api): document reasoning effort normalization
test: cover streaming usage extraction for responses API
chore(ci): cache cargo registry between runs
refactor(db)!: move log queries behind Repo
```

Invalid examples (CI will reject):

```
update stuff
Fix: Some Thing.
feat: ✨ add sparkles          # must start with a lowercase letter
feat: 修正 bug                 # caseless/uppercase first letters are rejected
feat: Add a very long subject ...
feature(gateway): unsupported type
```

Real merge commits are excluded via `git log --no-merges`; a normal commit whose subject merely starts with
`Merge ` is still linted. `fixup!`/`squash!`/`amend!` and `Revert "…"`/`Initial commit` subjects are skipped
because tooling generates them. The linter fails when an explicitly supplied base/head range contains zero
commits (an empty check must not pass), and CI lints pushes to `main` in addition to pull requests. Squash
merges use the title and body of the PR, which is why the title must follow the same format and why CI passes
`PR_BODY` to the linter: a breaking `feat!:`/`fix!:` PR title without a `BREAKING CHANGE:` footer in the PR
body is rejected before merge instead of failing the post-merge lint on `main`. A missing or empty body counts
as no footer.

Optional local helpers:

```bash
cargo xtask check-commits                                                   # origin/main..HEAD
cargo xtask check-commits origin/main HEAD "feat(gateway): my change"
cargo xtask check-commits --single "$(git rev-parse HEAD)"                 # lint one commit
cargo xtask check-commits --self-test                                      # prove the rules still reject bad input
```

`cargo xtask check-commits` is an alias for `cargo run -p okr-tools --bin okr-tools -- check-commits`; the built
`target/release/okr-tools check-commits` exposes the same surface.

## Pull request flow

`main` is protected: **direct pushes are rejected** and all changes must land through a
pull request that passes the required checks.

1. Branch from `main` using a descriptive name, e.g. `feat/provider-rotation`,
   `fix/dashboard-session`, `docs/api-reference`.
2. Make focused commits (the linter checks each one; keep history clean).
3. Run the full verification locally — `cargo xtask verify` runs exactly these stages in order
   and stops at the first failure (`cargo xtask verify --fast` skips `build` + `e2e`; the
   `smoke` stage still runs, prints SKIP while the `okr` binary is absent, and `--fast` skips it when the
   binary is older than `Cargo.toml`, `Cargo.lock`, `rust-toolchain.toml` or any `crates/**/*.rs` /
   `Cargo.toml`):
   ```bash
   cargo xtask verify
   # equivalent one-by-one:
   cargo fmt --all -- --check
   cargo clippy --workspace --all-targets -- -D warnings
   cargo test --workspace
   cargo xtask check-docs          # also checks .env.example and the documented defaults
   cargo xtask check-env-example   # the same parity check on its own
   cargo xtask check-workflows     # enforce full commit-SHA pins on external GitHub Actions
   cargo xtask check-docs --self-test         # check-docs must still reject bad fixtures
   cargo xtask check-env-example --self-test  # env checker must still reject bad fixtures
   cargo xtask check-commits --self-test      # the commit linter must still reject bad messages
   cargo xtask check-commits                  # Conventional Commits for origin/main..HEAD (SKIPs without that ref)
   cargo xtask build               # release binaries + standalone Tailwind + Trunk -> web/dist
   cargo xtask smoke               # boot target/release/okr (health, /dashboard gate, clean SIGTERM)
   cargo run -p okr-e2e            # full acceptance suite (needs the built okr binary)
   ```
   The checkers have negative self-tests (`--self-test` flags); they must exit 0 and must exit
   non-zero when a fixture is deliberately broken. Each one also enforces a fixture floor (docs 20, env 7,
   commits 13 cases) and that every expected case name registered and ran, so an emptied or truncated fixture
   list fails instead of reporting success vacuously. `--self-test-invert <case>` deliberately
   flips one case and must fail — that proves the self-test can still detect a regression.
   CI runs them in `Lint & test`, and `cargo xtask verify` runs them too so a broken checker fails locally.
   `cargo xtask verify` now includes the `check-workflows` stage, and both clippy and tests run with
   `--workspace` so `okr-web` is covered by the local gate and `Lint & test` (which also runs
   `check-workflows` separately).
4. Push the branch and open a PR:
   ```bash
   git push -u origin feat/provider-rotation
   gh pr create --fill
   ```
5. Wait for CI to go green. Required checks:
   - **Commit messages** — Conventional Commits validation (commits + PR title, and `BREAKING CHANGE:` footer in
     the PR body for a breaking title; also linted on pushes to `main`)
   - **Lint & test** — the fast `cargo xtask verify --fast` gate (rustfmt, clippy, tests, doc drift, env parity,
     self-tests, commit lint)
   - **Build & e2e** — release build, boot smoke test and the end-to-end acceptance suite
   Non-required jobs: `Windows checks` (same fast gate plus Trunk/Tailwind install, build and smoke on
   `windows-latest`), `Docker image` (compose validation, image build, container smoke and HEALTHCHECK), and
   `Browser UI smoke` (manual `workflow_dispatch` only).
6. Squash-merge the PR (the squashed commit message is the PR title). Delete the branch.

A PR that changes the gateway contract, the database schema or the admin API must also
update `docs/SPEC.md` and call the change out in the PR description. New env vars, routes or
default settings keys must be documented or `cargo xtask check-docs` fails — fix the docs, never the checker.
That check also compares `.env.example` with the env vars read by the server configuration and the defaults
documented in `docs/SPEC.md` with the code defaults, so a new variable needs an `.env.example`
entry as well.

`cargo run -p okr-e2e` is hermetic: every spawned server runs from its throw-away
`DATA_DIR`, and all documented server env keys are stripped before the harness applies its own pinned values
and deliberate overrides. `cargo xtask live-check`, the screenshot harness and `cargo xtask smoke` use the
same isolation; do not rely on your repository `.env` or shell exports to configure a harness.

The publish workflow has two extra guards for release changes: the tag must equal the
`[workspace.package] version` in `Cargo.toml` (the runtime reads its version from that manifest via
`CARGO_PKG_VERSION`) and the full `cargo xtask verify` gate must pass on the tagged commit before an image is
pushed. `latest` is re-checked against the highest stable tag merged into `main` under a shared
`publish-latest` concurrency group before it is moved.

## Reporting bugs / requesting features

Open an issue with:

- what you expected vs. what happened,
- reproduction steps (gateway surface and payload shape help),
- relevant log rows from the dashboard **Logs** tab (redact keys),
- version/commit and Rust toolchain version (`rustc --version`).

## Security

Do not open public issues for vulnerabilities. Report them privately — see
[SECURITY.md](SECURITY.md) for the GitHub private vulnerability reporting flow, supported
versions and response expectations. Never include real API keys in reports.

## License

By contributing you agree that your contributions are licensed under the
[MIT License](LICENSE).
