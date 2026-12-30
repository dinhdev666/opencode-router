# Security Policy

OpenCode Router is a self-hosted Rust gateway that terminates gateway API keys, dashboard
sessions and provider credentials, so security reports are taken seriously and handled
privately first.

## Supported versions

| Version | Supported |
| --- | --- |
| `main` (latest commit) | :white_check_mark: |
| Latest tagged release | :white_check_mark: |
| Older releases / forks | :x: — please reproduce on `main` first |

Only the current `main` branch and the newest release receive security fixes. Fixes are
usually published as a new release plus a note in the GitHub Security Advisory.

## Supported platforms and toolchain

Security fixes cover the supported build matrix: Linux (`x86_64` and `aarch64`, including the
`linux/amd64` and `linux/arm64` container images), macOS for local development, and the
`windows-latest` CI leg. The Rust toolchain and `wasm32-unknown-unknown` target are pinned in
`rust-toolchain.toml`; the server binary `okr` and static `web/dist` are built with Trunk
`v0.22.3` and standalone Tailwind CSS `v4.1.14` (no Node.js or pnpm).

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a vulnerability.**

Use GitHub's private reporting flow instead:

1. Open the **Security** tab of this repository.
2. Click **Report a vulnerability** (GitHub private vulnerability reporting / draft
   advisory). This opens a private thread visible only to you and the maintainers.

If private reporting is unavailable, contact the maintainer directly — Phạm Văn Định —
through the contact details on their GitHub profile, and say that the report is a security
issue.

Please include:

- affected version or commit, and the Rust toolchain version (`rustc --version`),
- whether the gateway was exposed directly or behind a proxy (`TRUST_PROXY`,
  `PROVIDER_ALLOW_PRIVATE_HOSTS`, `PUBLIC_URL`),
- a minimal reproduction (request shape, configuration, relevant log rows **with keys
  redacted**).

Never include real provider API keys, gateway keys, dashboard session cookies or
`ROUTER_SECRET` values in a report. Redact them; a maintainer can ask for a throw-away
credential if it is needed to reproduce.

## What to expect

- Acknowledgement of the report within **3 working days**.
- An initial assessment (accepted / needs more information / out of scope) within
  **7 working days**.
- Credit in the advisory when the report is accepted, unless you ask to stay anonymous.

## Scope

In scope (examples):

- authentication or authorization bypass on `/v1/*` or `/admin/api/*`,
- dashboard session forgery, fixation or replay (HMAC signing, `Secure`/`HttpOnly` flags,
  the `/dashboard` gate, the login brute-force guard),
- server-side request forgery through provider configuration (base URL / model sync),
- secret disclosure through an API response, log row or export,
- remote denial of service that a single authenticated request can trigger.

Out of scope:

- findings that require an already-compromised host, shell access or the database file,
- missing hardening headers or best-practice nits without a demonstrated impact,
- reports produced only by a scanner without a working proof of concept,
- issues in dependencies that are already fixed upstream (report those to the upstream
  project; `dependabot.yml` tracks them here).

The security invariants the project commits to are documented in
[AGENTS.md](AGENTS.md) (golden rules) and [docs/SPEC.md](docs/SPEC.md).
