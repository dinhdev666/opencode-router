# Contributing to OpenCode Router

Thanks for taking the time to contribute. This document covers the development setup,
coding standards, the commit-message convention enforced by CI, and the pull-request flow.

## Development setup

Requirements:

- Node.js **≥ 22.13** (the gateway uses the built-in `node:sqlite` module without an experimental flag;
  `.nvmrc` pins the CI major, the required `Lint & test` job runs the fast gate on the 22.13 floor, a
  separate informational `Node 24 checks` job runs the same fast gate on Node 24, and the full `Build & e2e`
  gate runs on Node 22)
- pnpm **10+** (the repo pins `pnpm@10.18.0` through `packageManager`; CI uses pnpm 10)
- A reachable OpenAI/Anthropic-compatible provider for manual testing (optional — the
  e2e suite ships deterministic mock upstreams)

```bash
git clone https://github.com/dinhdev666/opencode-router.git
cd opencode-router
pnpm install
pnpm build          # cleans dist/, compiles only src/** via tsconfig.build.json, and builds web/dist
pnpm start          # http://127.0.0.1:20125
```

For day-to-day work:

```bash
pnpm dev        # API with watch mode
pnpm dev:web    # dashboard dev server, proxies /admin, /v1 and /health to :20125
```

Default dashboard password is `123456` (change it in Settings → Security).

## Project layout

See [AGENTS.md](AGENTS.md#layout) for the full map. The important boundaries:

- `src/gateway/` — the public API surface (`/v1/*`), provider rotation, pass-through.
- `src/admin/` — the dashboard API (`/admin/api/*`), sessions, scheduler.
- `src/db/` — all persistence goes through `Repo` in `src/db/repos.ts`.
- `web/` — React dashboard; builds to `web/dist` which the server serves.
- `docs/SPEC.md` — frozen contract; update it when behaviour changes.

## Coding standards

- **TypeScript strict**, ESM, explicit `.js` extensions in imports.
- Keep `src/util/*` pure and dependency-light; no Fastify types there.
- Gateway must remain a faithful proxy: do not reshape streaming frames or JSON bodies
  except for the documented `x_opencode` stripping and reasoning normalization.
- Never log secrets (provider keys, gateway keys, session cookies).
- Dashboard: reuse the existing design tokens/components; maintain dark/light parity.
- Add unit tests for pure logic (`tests/`) and extend `scripts/e2e.ts` for behaviour that
  touches the HTTP surface.

## Commit message convention

CI enforces [Conventional Commits](https://www.conventionalcommits.org/). Every commit
on a pull request **and the pull request title** must match:

```
<type>(<scope>)!: <description>
```

| Part | Rules |
| --- | --- |
| `type` | one of `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert` |
| `scope` | optional; matches `[a-z0-9][a-z0-9._/-]*`, short noun such as `gateway`, `admin`, `web`, `db`, `ci`, `docs`, `repo` |
| `!` | optional; marks a breaking change (add a `BREAKING CHANGE:` / `BREAKING-CHANGE:` footer to the commit body; for a breaking PR title the footer must be in the **PR body**) |
| `description` | starts with a lowercase letter (Unicode-aware), imperative, no trailing period, whole subject ≤ 100 chars |

Valid examples:

```
feat(gateway): rotate providers on 429 with cooldown
fix(admin): keep session cookie secure flag behind https proxies
docs(api): document reasoning effort normalization
test: cover streaming usage extraction for responses API
chore(ci): cache pnpm store between runs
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
pnpm lint:commits                                                   # origin/main..HEAD
node scripts/checks/check-commit-messages.mjs origin/main HEAD "feat(gateway): my change"
node scripts/checks/check-commit-messages.mjs --single "$(git rev-parse HEAD)"   # lint one commit
node scripts/checks/check-commit-messages.mjs --self-test                  # prove the rules still reject bad input
```

## Pull request flow

`main` is protected: **direct pushes are rejected** and all changes must land through a
pull request that passes the required checks.

1. Branch from `main` using a descriptive name, e.g. `feat/provider-rotation`,
   `fix/dashboard-session`, `docs/api-reference`.
2. Make focused commits (the linter checks each one; keep history clean).
3. Run the full verification locally — `pnpm verify` runs exactly these stages in order
   and stops at the first failure (`pnpm verify --fast` skips `build` + `test:e2e`; the
   `smoke` stage still runs for fresh output, prints SKIP while `dist/` is absent, and `--fast` skips it when
   `dist/src/index.js` is older than any `src/**` file or build config):
   ```bash
   pnpm verify
   # equivalent one-by-one (`pnpm check:docs` already embeds `pnpm check:env-example`):
   pnpm typecheck
   pnpm test
   pnpm check:docs          # also checks .env.example and the documented defaults
   pnpm check:env-example   # the same parity check on its own
   pnpm self-test:docs      # check-docs + check-env-example must still reject bad fixtures
   pnpm self-test:commits   # the commit linter must still reject bad messages
   pnpm lint:commits        # Conventional Commits for origin/main..HEAD (SKIPs without that ref)
   pnpm build               # cleans dist/, server-only tsc -p tsconfig.build.json, then Vite
   pnpm smoke               # boot dist/src/index.js (health, /dashboard gate, clean SIGTERM)
   pnpm test:e2e            # pretest:e2e builds web/dist first
   ```
   The enforcement scripts have negative self-tests (`pnpm self-test:docs`,
   `pnpm self-test:commits`, or the `--self-test` flags); they must exit 0 and must exit
   non-zero when a fixture is deliberately broken. Each one also enforces a fixture floor (docs 20, env 7,
   commits 13 cases) and that every expected case name registered and ran, so an emptied or truncated fixture
   list fails instead of reporting success vacuously. `--self-test-invert <case>` deliberately
   flips one case and must fail — that proves the self-test can still detect a regression.
   CI runs them in `Lint & test`, and `pnpm verify` runs them too so a broken checker fails locally.
4. Push the branch and open a PR:
   ```bash
   git push -u origin feat/provider-rotation
   gh pr create --fill
   ```
5. Wait for CI to go green. Required checks:
   - **Commit messages** — Conventional Commits validation (commits + PR title, and `BREAKING CHANGE:` footer in
     the PR body for a breaking title; also linted on pushes to `main`)
   - **Lint & test** — the fast `pnpm verify` gate (typecheck, unit tests, doc drift, self-tests, commit lint)
     on the documented Node 22.13 floor; the non-required `Node 24 checks` job runs the same gate on Node 24
   - **Build & e2e** — production build, `dist/` boot smoke test and the end-to-end acceptance suite
6. Squash-merge the PR (the squashed commit message is the PR title). Delete the branch.

A PR that changes the gateway contract, the database schema or the admin API must also
update `docs/SPEC.md` and call the change out in the PR description. New env vars, routes or
`DEFAULT_SETTINGS` keys must be documented or `pnpm check:docs` fails — fix the docs, never the checker.
That check also compares `.env.example` with the env vars read under `src/**` and the defaults
documented in `docs/SPEC.md` with the code defaults, so a new variable needs an `.env.example`
entry as well.

`pnpm test:e2e` is hermetic: `pretest:e2e` builds the dashboard, every spawned server runs from its throw-away
`DATA_DIR`, and all documented server env keys are stripped before the harness applies its own pinned values
and deliberate overrides. `pnpm test:live`, the screenshot harness and the compiled `dist/` smoke test use the
same isolation; do not rely on your repository `.env` or shell exports to configure a harness.

The publish workflow has two extra guards for release changes: the tag must equal `package.json` `version`
(the runtime reads its version from that manifest) and the full `pnpm verify` gate must pass on the tagged
commit before an image is pushed. `latest` is re-checked against the highest stable tag merged into `main`
under a shared `publish-latest` concurrency group before it is moved.

## Reporting bugs / requesting features

Open an issue with:

- what you expected vs. what happened,
- reproduction steps (gateway surface and payload shape help),
- relevant log rows from the dashboard **Logs** tab (redact keys),
- version/commit and Node version.

## Security

Do not open public issues for vulnerabilities. Report them privately — see
[SECURITY.md](SECURITY.md) for the GitHub private vulnerability reporting flow, supported
versions and response expectations. Never include real API keys in reports.

## License

By contributing you agree that your contributions are licensed under the
[MIT License](LICENSE).
