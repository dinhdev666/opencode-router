# Full Rust Rewrite Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rewrite OpenCode Router completely in Rust (Axum + Leptos CSR + Rust-only tooling) with observable behavior identical to the TypeScript baseline `51f8121`.

**Architecture:** Cargo workspace split by domain: `okr-core` shared contract, `okr-db` SQLite schema/repos, `okr-gateway` proxy pipeline, `okr-admin` admin/operations, `okr-server` Axum assembly, `okr-web` Leptos WASM dashboard, `okr-tools` operational binaries, `okr-e2e` acceptance harness. The TypeScript implementation remains the oracle until cutover.

**Tech Stack:** Rust stable, Axum 0.8, Tokio, rusqlite (bundled SQLite), reqwest/rustls, Leptos CSR + Trunk + wasm-bindgen/web-sys, Tailwind standalone CLI, serde, scrypt/AES-GCM/HMAC-SHA256.

**Spec:** `docs/superpowers/specs/2026-12-30-full-rust-rewrite-design.md`

## Global Constraints

- Baseline oracle: TypeScript commit `51f8121`; observable TS behavior wins over prose; security invariants in `AGENTS.md` never weakened; ask lead before any behavior change.
- No Node/pnpm in final build/run/test; browser may execute generated wasm-bindgen glue. Only CSP delta: add `'wasm-unsafe-eval'` to `script-src`.
- Same port 20125, env vars/defaults/abort rules, SQLite schema generation 5 and `PRAGMA user_version`, HTTP paths/status/JSON/error envelopes, pass-through bytes/SSE frames, one log row per client request, secret masking.
- Supported hosts: Linux amd64/arm64, macOS local, Windows CI; portable code and harness; Docker Linux-only non-root uid 1000.
- Work on branch `feat/full-rust-rewrite`; agents own disjoint crate paths; lead owns root Cargo/workspace files and integration. Commit Conventional Commits.
- TDD: every non-trivial module carries runnable tests; no new dependency without reason; keep code idiomatic and comments English.

## Review Focus

- Raw request/response/streaming bytes must survive proxy pass-through unchanged except documented rewrites; test SSE chunk boundaries and abort/timeout paths.
- Existing SQLite files and crypto values (scrypt hashes, API-key hashes, session HMACs, encrypted snapshots) must remain valid across TS/Rust both directions; test with TS-generated fixtures.
- Per-route body limits, auth/CSRF/brute-force/quota checks, SSRF private-host blocking and secret masking must hold on every route and error path; test negative cases.
- Leptos dashboard must preserve routes, copy, light/dark/system themes, keyboard/focus/overlay/toast semantics, URL state and one-time-secret flows; test interactions not only rendering.
- Long-running/background work (scheduler, retention, SSE heartbeat, graceful shutdown) must not deadlock the single DB connection or leak tasks/streams; test cancellation/shutdown.

## File Structure / Ownership

| Path | Owner | Responsibility |
| --- | --- | --- |
| `Cargo.toml`, `rust-toolchain.toml`, `.cargo/`, root configs | lead | workspace, aliases, profiles |
| `crates/okr-core/**` | lead | shared types, config, errors, settings registry, crypto, validation, model normalization |
| `crates/okr-db/**` | db agent | schema SQL, migrations, Db handle, Repo methods, transactions |
| `crates/okr-gateway/**` | gateway agent | gateway pipeline and utilities |
| `crates/okr-admin/**` | admin agent | admin routes, operations, scheduler, SSE, transfer |
| `crates/okr-server/**` | lead | Axum assembly, middleware, static/SPA, boot/shutdown, entry binary |
| `crates/okr-web/**` | web agents | Leptos CSR app, CSS/Tailwind, icons, fonts, assets |
| `crates/okr-tools/**`, `crates/okr-e2e/**` | tools agent | tools, mock upstream, checks, e2e, browser harness |
| `Dockerfile`, `.github/workflows/**`, `docker-compose.yml` | tools agent/lead | packaging/CI |
| `docs/**`, `AGENTS.md`, `README.md`, `CONTRIBUTING.md` | lead | docs/cutover |

---

### Task 1: Foundation workspace and shared contract (lead)

**Files:** create `Cargo.toml`, `rust-toolchain.toml`, `.cargo/config.toml`, `crates/okr-core/src/{lib,types,config,errors,settings,crypto,models,validation}.rs`; skeleton manifests/lib.rs for all crates.

**Interfaces (Produces):** `okr_core::types::*` domain structs/enums matching `src/types.ts` and admin payload fields; `AppConfig::from_env()` matching `src/config.ts`; `ApiError` with surface-specific envelopes; `KNOWN_SETTING_KEYS`/`DEFAULT_SETTINGS`; crypto functions (`generate_api_key`, `hash_api_key`, `hash_password`, `verify_password`, `hmac_sign`, `safe_equal`, snapshot encryption); model normalization/capability validators.

- [ ] Create branch `feat/full-rust-rewrite` and workspace manifests with pinned toolchain + wasm target.
- [ ] Port types/config/errors/settings/crypto/models/validation with unit tests covering defaults, strict parsing, hash format/parameter band, constant-time equality and normalization edge cases.
- [ ] Extract TS oracle fixtures (DB file, hashes, snapshots, HTTP payloads) under `tests/fixtures/` or crate test fixtures.
- [ ] Run `cargo test -p okr-core` and commit.

### Task 2: SQLite schema, migrations and repositories (db agent)

**Files:** `crates/okr-db/src/{lib,schema,migrations,repos}.rs` (+ focused repo submodules allowed).

**Interfaces:** consumes `okr-core` types; produces `Db`/`Repo` with every method in `src/db/repos.ts` (settings, providers, models, api keys, logs, attempts, archive, stats, sessions, audit, usage, schema meta, transactions) returning `okr_core`/rusqlite errors.

- [ ] Port `SCHEMA_SQL`/`LOG_FTS_SQL`/`SCHEMA_VERSION=5` verbatim and idempotent migrations/PRAGMAs/secret handling.
- [ ] Implement Repo methods and synchronous re-entrant transaction semantics; FTS5 best-effort fallback.
- [ ] Tests: fresh DB schema equality vs TS, open TS-created DB fixture, all repo behaviors/edge cases, cross-process busy_timeout, log archive/delete/stats, key limits/usage.
- [ ] Run `cargo test -p okr-db`; commit.

### Task 3: Gateway pipeline (gateway agent)

**Files:** `crates/okr-gateway/src/*` mirroring `src/gateway/*` + `src/util/{upstream,sse,models}` as needed.

**Interfaces:** consumes `okr-core`, `okr-db::Repo`; produces Axum router/handlers or request-processing API mounted by `okr-server`; exposes gateway error envelopes and logging helpers.

- [ ] Port auth/preauth/key limits/provider limits/ip throttle/CORS/security headers/forward headers/not-found/models route.
- [ ] Port rotation/failover/affinity/payload rewrite/normalization/usage/logging and full proxy pipeline for chat/responses/messages/embeddings/completions/moderations/images.
- [ ] Preserve byte pass-through, SSE streaming/idle timeout, buffered caps, total timeout, concurrency bulkhead, SSRF guard, error body caps, upstream request IDs.
- [ ] Tests: unit tests for rewrite/normalize/rotation/auth/limits + streaming/caps/abort fixtures; commit.

### Task 4: Admin API and operations (admin agent)

**Files:** `crates/okr-admin/src/*` mirroring `src/admin/*` and `src/core/{seed,retention,events}.ts`.

**Interfaces:** consumes `okr-core`, `okr-db::Repo`, gateway helpers where needed; produces Axum router/handlers for all `/admin/api/*`, `/metrics` helpers, scheduler, retention, SSE event bus, snapshot export/import.

- [ ] Port auth/session/CSRF/login throttle/password change/secret rotation.
- [ ] Port bootstrap/stats/activity/diagnostics/providers/models/keys/logs/settings/audit/alerts/metrics/transfer endpoints with exact validation, caps, envelopes and audit rows.
- [ ] Port SSE events with backpressure/session revalidation/stream cap/heartbeat memo and stats cache invalidation.
- [ ] Port scheduler, retention/archive sweeps, seed/default/legacy migrations and alerts; unit/integration tests; commit.

### Task 5: Leptos dashboard (web agents)

**Files:** `crates/okr-web/**` (`Cargo.toml`, `Trunk.toml`, `index.html`, `src/main.rs`, `src/lib.rs`, `src/app.rs`, `src/pages/*`, `src/components/*`, `src/lib/*`, `styles.css`, vendored font/icons).

**Interfaces:** consumes `/admin/api/*` contract from SPEC/old `web/src/lib/types.ts`; produces static `web/dist` with routes `/`, `/login`, `/dashboard/{overview,keys,providers,models,logs,settings}` and same UI behavior.

- [ ] Port shared libs (api/auth/theme/format/hooks/realtime/forms/filters) + UI primitives/layout/charts with Tailwind v4 standalone build.
- [ ] Port Login, Overview, Keys, Providers, Models, Logs, Settings pages with identical copy/state/accessibility behavior.
- [ ] Browser verification at desktop/mobile + light/dark; CSP works with WASM; commit.

### Task 6: Tooling, e2e and packaging (tools agent)

**Files:** `crates/okr-tools/**`, `crates/okr-e2e/**`, `Dockerfile`, `docker-compose.yml`, `.github/workflows/**`, xtask.

**Interfaces:** consumes HTTP contract/SPEC and built `okr` binary; produces Rust commands for mock upstream, backup, smoke, live-check, checks, screenshots, e2e.

- [ ] Port mock upstream and e2e harness with all existing assertions/scenarios and single-log-row checks.
- [ ] Port backup, smoke, live-check, docs/env/commit/workflow checks and screenshot/CDP harness; preserve env knobs/exit codes.
- [ ] Rust multi-stage Dockerfile + healthcheck subcommand + compose/CI updates; test smoke/e2e; commit.

### Task 7: Integration and parity gates (lead)

- [ ] Wire `okr-server` (middleware/routes/static/boot/shutdown/entry) to all crates; compile and fix integration issues.
- [ ] Run unit tests + Rust e2e + differential fixtures (HTTP bodies/SSE/DB/crypto/snapshots) + browser checks; fix gaps.
- [ ] Verify security headers/CSP, secret masking, SSRF, body limits, graceful shutdown, Docker non-root smoke.

### Task 8: Cutover and cleanup (lead + review agent)

- [ ] Remove TS sources, Vite/React/Tailwind-node configs, package.json/pnpm lockfile/patches, TS scripts.
- [ ] Update README/AGENTS/CONTRIBUTING/SPEC/API/.env.example/CI for Rust commands and CSP note.
- [ ] Clean-environment verification without Node/pnpm; fresh reviewer audit; final Conventional Commit(s).
