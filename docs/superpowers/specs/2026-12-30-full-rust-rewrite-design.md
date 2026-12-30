# Full Rust Rewrite — Design

Date: 2026-12-30
Status: proposed (awaiting user approval)

## Intent

Rewrite OpenCode Router completely in Rust while preserving observable behavior. The
production system, dashboard, test harnesses, operational scripts and container build must
no longer require Node.js or pnpm. The existing TypeScript implementation is the behavioral
oracle and stays in the tree until parity gates pass, then is removed in the same final
change that publishes the Rust implementation.

## Why

The operator wants one language and one toolchain for the gateway and dashboard. A full Rust
build removes the Node runtime and dependency tree, produces a single native server binary
plus static browser assets, and keeps the existing HTTP, SQLite and UI contracts.

## Goals

- Axum/Tokio backend implementing every existing `/v1/*`, `/admin/api/*`, `/health`, `/ready`,
  `/metrics`, `/login`, `/dashboard/*` and static asset behavior described by `docs/SPEC.md`.
- Leptos CSR dashboard compiled to WebAssembly, replacing React while preserving routes,
  visible copy (English), layout, Tailwind design tokens, light/dark/system themes, keyboard
  and accessibility behavior, and API interactions.
- Same SQLite file format: schema generation 5, table/index/column names, PRAGMAs, seeded
  settings, migrations, audits, FTS fallback behavior and `PRAGMA user_version` handling.
- Same environment variables, defaults, validation, boot failures and port 20125.
- Same security properties: gateway key auth, HMAC sessions, brute-force guards, CSRF checks,
  SSRF guard, secret masking, response security headers, body caps and pass-through fidelity.
- Rust-only build, test, backup, mock-upstream, smoke, e2e, live-check and release checks.
- Docker image builds from Rust stages and runs without Node.

## Non-goals

- No API redesign, new features, setting names, database migration or UI copy changes.
- No change to gateway pass-through payloads or SSE frames.
- No SQLite file incompatibility: an existing data directory must open in the Rust server and
  remain readable by the old Node build during migration testing.
- No desktop/mobile app; the browser UI remains a SPA served from `web/dist`.
- No requirement for byte-identical log lines or internal module names; log levels, absence
  of secrets and documented audit rows remain contractual.

## Resolved Planning Calls (builder check)

The builder check raised five points; all are settled from the repository's existing
contracts, and recorded here so the plan makes no hidden assumptions.

- **Platforms:** preserve the current support matrix — Linux (including `linux/amd64` and
  `linux/arm64` images), macOS local development and the `windows-latest` CI leg. Rust code,
  paths, secret-file permissions (best-effort mode bits on Unix; Windows relies on user-profile
  ACLs/defaults), process signals (SIGTERM/SIGINT plus console Ctrl-C), child-process cleanup
  and the e2e harness must be portable across them. Docker remains Linux-only.
- **Oracle baseline:** the TypeScript implementation at commit `51f8121` (current `main`,
  2026-12-30) is frozen as the parity baseline. No new features are added during the rewrite.
  If a TS fix lands later, it is rebased into the Rust branch and covered by a parity test;
  otherwise the change waits until after cutover.
- **Delivery/merge:** implementation proceeds on a dedicated `feat/full-rust-rewrite` branch
  (shared workspace for agents), with incremental commits there. Existing TS checks stay green
  on the branch while both stacks coexist. The final cutover PR removes TS and switches CI,
  docs and the default binary together; no partially migrated stack is merged to `main`.
- **Authority when TS and prose disagree:** observable behavior of the baseline TS binary is
  authoritative; capture it in a test/fixture first, then port it and update `docs/SPEC.md` at
  cutover. The golden security invariants in `AGENTS.md` (auth, secret masking, pass-through
  fidelity, one log row per request) are never knowingly weakened; if the baseline conflicts
  with one, stop and ask the user before changing behavior.
- **Dashboard acceptance bar:** semantic and interaction parity, not pixel-perfect identity.
  Required: identical routes/copy/API calls/UI states, unchanged Tailwind tokens and visual
  composition, light/dark/system parity, desktop/mobile layouts, keyboard/focus/overlay/toast
  behavior, reduced motion, no console errors, and CSP working with WASM. Screenshots at
  desktop/mobile are reviewed side by side; no golden-pixel diff gate (Leptos DOM differs from
  React while the rendered result must match visually).

## Chosen Approach

**Axum + Leptos CSR + Trunk + rust-only tooling** (user selected option 1 on 2026-12-30).

Alternatives rejected: backend-only Rust leaves Node for the dashboard; Axum + Yew has a
heavier WASM/runtime model and less convenient routing/forms; Axum + Dioxus Web has a smaller
stable web ecosystem. A Rust reverse proxy in front of the TS server is not a rewrite.

Browser delivery necessarily includes generated `wasm-bindgen` JS glue; application UI code,
styles and assets are authored in Rust/CSS, and build/test/run tooling uses no Node or pnpm.

## Repository Layout

One Cargo workspace. Server modules keep the TS domain boundaries so behavior is traceable to
the spec and old source.

```text
Cargo.toml                 workspace, release profile
Cargo.lock                 committed
rust-toolchain.toml        pinned stable toolchain + wasm32-unknown-unknown
crates/
  okr-core/                config, domain types, error envelopes, crypto/scrypt/HMAC,
                           model normalization, validation, shared settings registry
  okr-db/                  schema SQL, migrations, Db handle, repositories, transactions
  okr-gateway/             auth/preauth, rotation/failover, affinity, payload rewrite,
                           streaming proxy, logging/usage, CORS, IP throttle, models route
  okr-admin/               admin auth/sessions/CSRF, providers, models, keys, logs,
                           settings, transfer/backup, audit, metrics, diagnostics,
                           scheduler, retention, alerts, SSE events
  okr-server/              Axum app assembly, middleware, static/SPA serving, config/env,
                           boot/shutdown, health/ready, binary entry point `okr`
  okr-tools/               multi-call tool binary or bins for mock upstream, backup,
                           smoke, live check, checks, notifications; `cargo xtask`
  okr-web/                 Leptos CSR crate (compiles to wasm32), trunk config, Tailwind
                           input CSS, icons, fonts, public assets
  okr-e2e/                 Rust acceptance harness with mock upstreams and HTTP/SSE helpers
web/dist/                  generated static dashboard served by `okr-server`
docs/, Dockerfile, docker-compose.yml, scripts removed after cutover
```

`okr-core` is the shared contract and lands first. Other crates depend on it; they do not
duplicate types or SQL. Server crate assembly and integration belong to the lead agent.

## Backend Design

- **Runtime/HTTP:** Axum 0.8 + Tokio + Hyper, `tower-http` only where behavior matches the
  spec. Custom middleware/handlers implement Fastify-equivalent per-route body limits, error
  envelopes, CORS, CSRF, security headers, `TRUST_PROXY` IP resolution and route-specific
  masking. Unsupported/unknown routes return the same envelopes and statuses as today.
- **Database:** `rusqlite` with bundled SQLite, one process-wide `Mutex<Connection>` matching
  today's single synchronous connection ordering. DB operations are synchronous and never
  hold the mutex across `.await`; nested repo transactions join the open transaction as today.
  Repositories own all SQL; handlers never issue ad-hoc SQL. Schema/migration SQL is ported
  verbatim (column names, indexes, triggers/views, PRAGMA order) and idempotent. FTS5 is
  attempted and falls back to LIKE when unavailable.
- **Crypto:** preserve `scrypt$N$r$p$salt$key` base64url format and parameter band using a Rust
  scrypt implementation; preserve sha256 gateway-key hashes, HMAC-SHA256 session signatures,
  AES-256-GCM encrypted snapshots with scrypt-derived keys, constant-time comparisons, random
  formats (`okr-<32 hex>`, UUIDs, `.secret` creation/linking/chmod behavior). Existing DBs and
  snapshots must verify identically. CPU-heavy scrypt runs off async workers.
- **Upstream client:** reqwest/hyper with rustls, streaming bodies and no automatic payload
  rewriting/decompression changes. Pass-through reads/writes raw bytes for all surfaces; only
  documented `x_opencode` stripping and reasoning-effort normalization mutate JSON. Buffered
  body caps and error-body prefix caps enforce while reading, including lying content-length
  and chunked cancellation. Redirects, hop-by-hop headers, timeouts, concurrency bulkheads,
  provider and total deadlines, idle stream timeout and abort behavior match the spec.
- **SSRF guard:** resolve once and validate every candidate address against loopback,
  link-local/private ranges per config before connect, including provider test/sync paths;
  preserve `PROVIDER_ALLOW_PRIVATE_HOSTS`. DNS rebinding protection uses the validated resolved
  addresses for the connection.
- **Realtime admin SSE:** bounded per-client queues with explicit drain/backpressure, ordered
  flushing, session revalidation on heartbeat, 32-stream cap, 3-failure close and shared 1s
  counts memo/cache invalidation.
- **Concurrency/shared state:** atomic active-request counters, config generation counter for
  sync/import race detection, provider switches matching repo semantics, and graceful shutdown
  that stops accepting, drains/closes streams, closes DB and exits on SIGTERM/SIGINT.
- **Logging:** `tracing` JSON logger preserving `LOG_LEVEL`, production JSON mode keyed by
  `NODE_ENV`, request/attempt/audit records, no raw keys/secrets, and server-side detail masking.

## Configuration and Compatibility

Port every env var and default from `src/config.ts` with the same strict parsing and abort-boot
rules (`PORT`, `BODY_LIMIT`, `SESSION_TTL_MS`, `TRUST_PROXY` booleans/CIDRs, `PUBLIC_URL`,
`GATEWAY_CORS_ORIGINS`, `ROUTER_SECRET` trimming, etc.). Keep env names unchanged, including
`NODE_ENV` for log mode. Startup order matches: config validation → DB open/schema/migrations →
secret load/create → seed defaults/legacy migrations/cleanup → server bind → scheduler/retention.

HTTP compatibility is verified with black-box tests, not assumed: status codes, headers,
cookie flags, JSON field names/nulls, error envelopes/codes, auth/CSRF/rate-limit behavior,
export CSV/NDJSON formatting, and byte-identical proxied bodies and stream frames.

## Dashboard Design (Leptos CSR)

- **Stack:** Leptos (latest stable at implementation start) CSR compiled to
  `wasm32-unknown-unknown`; `leptos_router` history routes matching `/`, `/login`,
  `/dashboard/overview|keys|providers|models|logs|settings` and catch-all redirects; Trunk
  builds/packages into `web/dist`. `wasm-bindgen`/`web-sys` provide fetch, EventSource/streams,
  clipboard, localStorage, matchMedia, timers, history/query params and downloads.
- **Structure:** port each page (`Login`, `Overview`, `Keys`, `Providers`, `Models`, `Logs`,
  `Settings`) and shared UI (`AppShell`, sidebar/topbar, glass panels, buttons/inputs/modals/
  drawers/toasts, skeletons, charts, error boundaries, auth state, resource loaders) as Leptos
  components/signals/resources. Keep the same component responsibilities and state rules:
  stale payloads never render under a new key, same-tick in-flight guards, one-time key secret
  busy modal, focus trap/scroll lock, route-keyed error boundary, toast pause/eviction, SSE
  reconnect closes old connection, URL-persisted logs filters/time/sort, dirty-only settings
  save, backup/restore typed confirmation.
- **Styling/assets:** keep Tailwind v4 and the existing `styles.css` tokens/glassmorphism visual
  system. Compile CSS with the pinned standalone Tailwind CLI invoked by the Rust build
  (`xtask`/build script), no Node. Self-host Inter Variable (vendored WOFF2 + license). Port
  Lucide icons as selected inline SVG components with their license. Keep `okr-theme` and
  other localStorage keys/early-paint bootstrap behavior. UI copy remains English and identical.
- **CSP:** Rust WASM instantiation requires adding `'wasm-unsafe-eval'` to `script-src`
  alongside `'self'` and the inline bootstrap hash. No `'unsafe-eval'`, no remote origins; all
  other CSP directives, headers and `cache-control` rules stay unchanged. This is the one
  deliberate security-header delta forced by WebAssembly and will be recorded in SPEC.
- **Behavioral parity:** screenshots and DOM-level checks at desktop/mobile + light/dark cover
  the shell, all pages, modals, keyboard focus, reduced motion and empty/error/loading states.
  Existing e2e and browser checks are the source of truth for interactions.

## Tooling, Build and Packaging

- `cargo build --release` (via `cargo xtask build`) builds `okr` and the dashboard; final
  artifact is `okr` + `web/dist`. `cargo xtask verify` mirrors CI stages: fmt, clippy, unit
  tests, e2e, docs/env/commit/workflow checks, release build, smoke, optional browser suite.
- Rewrite operational binaries in Rust under `okr-tools`: mock upstream, backup
  (`VACUUM INTO` + `integrity_check` + sha256 + keep 14), smoke, live check, docs/env/commit/
  workflow checkers, screenshots/CDP check if retained. Preserve env knobs and exit codes.
  Run them via cargo aliases/xtask so documented commands stay discoverable.
- Tests: port the vitest unit suite to `cargo test` unit/integration tests with the same edge
  cases and fixture floors. Port `scripts/e2e.ts` into `okr-e2e` (spawns real `okr`, mock
  upstreams in Rust, fixed/free ports, per-request timeout, single-log-row assertions). Keep
  contract tests for scrypt hashes, snapshot encryption, SSE byte framing, CSV formulas, FTS
  fallback and DB cross-compatibility.
- **Docker:** multi-stage Rust builder (rust toolchain + wasm target + Trunk + pinned Tailwind
  standalone + wasm-opt if used) produces binary/assets; slim runtime with CA certs, non-root
  uid 1000, `/data` volume, same env/port/volume/ownership. Healthcheck invokes an `okr`
  subcommand (no curl/Node). Compose and CI switch to cargo; CI jobs publish/check the Rust
  image and parity gates.
- **Cutover:** remove TS sources, Vite/React/Tailwind-node configs, package.json/pnpm lockfile,
patches and TS scripts only after all parity gates pass. Update README, AGENTS, CONTRIBUTING,
SPEC, API docs and `.env.example` to describe Rust commands and the CSP note.

## Multi-Agent Delivery Plan

Lead owns shared contracts, integration, final diff review and parity sign-off. Work is split
by disjoint crate write scopes; shared files (`Cargo.toml`, workspace root, docs) are lead-only
unless delegated explicitly.

1. **Foundation (lead):** workspace, toolchain, `okr-core` contract (types/env/errors/settings/
   crypto), skeleton crates, build commands, parity fixture extraction and contract tests.
2. **Parallel implementation (agents):**
   - DB agent: `okr-db` schema/migrations/repositories/tests against a TS-created fixture DB.
   - Gateway agent(s): `okr-gateway` pipeline/auth/rewrite/streaming/rotation/limits/tests.
   - Admin agent(s): `okr-admin` auth/sessions, providers/models/keys, settings/transfer/audit/
     metrics/diagnostics/scheduler/SSE.
   - Web agent(s): `okr-web` shell/auth + pages + shared UI/charts/CSS; split page groups with
     disjoint files, lead integrates router/shared components.
   - Tooling/QA agent: `okr-tools`, `okr-e2e`, mock upstreams, smoke/backup/checks, browser
     harness, Docker/CI, cross-implementation DB/hash fixtures.
3. **Integration (lead):** wire `okr-server`, run e2e against Rust binary, fix contract gaps,
   run old-Node vs Rust differential checks, audit final diff and docs.
4. **Cutover (lead + review agent):** remove TS toolchain after parity, verify clean build
   without Node/pnpm, full verify gate and final review.

## Acceptance / Parity Gates

1. A clean environment with only Rust toolchain + target/browser tools builds the release
   binary/dashboard and runs unit + e2e + checks without Node or pnpm.
2. Existing data directory (TS-created) opens in Rust with identical readable settings/models/
   logs/keys; Rust-created/mutated DB remains readable by TS during migration; snapshot
   export/import and encrypted envelopes round-trip across implementations.
3. Rust `okr-e2e` covers every documented gateway surface, rotation/failover, auth/quotas,
   streaming fidelity, timeouts/caps, admin CRUD/auth/CSRF/throttle, SSE, logs/export,
   settings/import, backup/restore, scheduler/retention, metrics/diagnostics, alerts, CORS.
4. Dashboard parity: all routes/pages render with existing copy/visual system in light/dark/
   system, desktop/mobile; keyboard/focus/overlay/toast/error/empty/loading states and one-time
   secret flows pass; no console errors; CSP works with WASM.
5. Security headers (plus documented `wasm-unsafe-eval`), secret masking, no raw key logging,
   SSRF/private-host guard, body limits and error masking verified by tests.
6. Docker image builds and passes healthcheck/smoke as non-root; backup tool and checks pass.
7. Docs/CI/AGENTS updated; old TS implementation removed; final diff reviewed.

## Risks and Mitigations

- **Pass-through/streaming drift:** byte-level fixtures + differential tests against TS oracle;
  no buffering on streaming paths; explicit timeout/cancel tests.
- **WASM/CSP/UI parity:** add only `wasm-unsafe-eval`; browser screenshots + interaction tests;
  port page by page with shared CSS unchanged; verify focus/scroll-lock/toast behavior.
- **SQLite locking/ordering:** single connection + synchronous short transactions; cross-process
  busy_timeout and migration tests; never await under DB lock.
- **Crypto compatibility:** known-answer vectors generated by TS for scrypt/HMAC/encrypted
  snapshots; verify both directions before removing TS.
- **Scope/toolchain time:** build acceptance harness early; agents work disjoint crates; lead
  owns contracts/integration and cutover only after gates pass.

## Decision Log

- User approved full Rust (not backend-only) on 2026-12-30, choosing Axum + Leptos CSR + Trunk.
- Keep SQLite schema and HTTP/UI contracts unchanged; add only `'wasm-unsafe-eval'` to CSP.
- Keep TS implementation as oracle until parity, then remove it; no dual-runtime release.
