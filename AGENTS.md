# AGENTS.md

Guidance for AI coding agents (and humans acting like one) working on this repository.
Read this together with `CONTRIBUTING.md` and `docs/SPEC.md` before editing code.

## What this project is

**OpenCode Router** — a self-hosted multi-provider LLM gateway. Clients speak OpenAI
(`/v1/chat/completions`, `/v1/responses`) or Anthropic (`/v1/messages`) and the gateway
forwards each request to one of several interchangeable providers using round-robin
rotation with failover, so a rate-limited provider never stops traffic. A React
dashboard manages providers, models, API keys, logs and settings.

Stack: Node.js ≥ 22.13 (flag-free `node:sqlite`), Fastify 5, TypeScript ESM, pnpm 10, Vite +
React 19 + Tailwind CSS 4. Default port **20125**.

## Golden rules

1. **Frozen contracts.** `src/types.ts`, `src/db/schema.ts`, `src/db/repos.ts`,
   `src/core/*`, `src/util/*`, `src/server.ts` and `src/index.ts` are the shared
   contract. Changing them requires updating `docs/SPEC.md` in the same PR and
   re-running the full verification suite.
2. **Pass-through fidelity.** The gateway must forward request/response bodies
   byte-for-byte (streaming frames included) except for the documented
   `x_opencode` stripping and reasoning-effort normalization. Do not "clean up",
   re-serialize or drop fields in chat/responses/messages payloads.
3. **One log row per client request.** Any new gateway path must log through the
   existing helpers and must not duplicate `request_logs` rows.
4. **Secrets never leave the server.** Provider API keys are masked in every admin
   response; gateway keys are stored as SHA-256 hashes and returned in plaintext
   exactly once at creation. Never log raw keys.
5. **No new dependencies without justification.** Prefer Node built-ins and what is
   already installed. If a dependency is unavoidable, pin it and explain why in the PR.
6. **Never weaken auth.** Gateway API-key auth, dashboard HMAC sessions, the
   brute-force guard and the server-side `/dashboard` gate are mandatory.

## Commands

```bash
pnpm install               # install dependencies (Node 22+, pnpm 10+; see .nvmrc)
pnpm dev                   # API with watch (port 20125, serves web/dist)
pnpm dev:web               # dashboard dev server (proxies /admin, /v1 and /health)
pnpm verify                # one local gate mirroring CI (typecheck → test → check:docs → check:env-example → self-tests → lint:commits → build → smoke → test:e2e)
pnpm verify --fast         # same gate without build + test:e2e (pre-commit loop; `smoke` prints SKIP without dist/ and is skipped when dist/ is older than src/)
pnpm typecheck             # server + web + tests/scripts type checks (tsconfig.test.json)
pnpm test                  # vitest unit suite
pnpm check:docs            # doc-drift check: env vars, routes, settings vs docs/SPEC.md + docs/API.md + .env.example
pnpm check:env-example     # .env.example ↔ every env var read under src/** parity + documented-default comparison
pnpm test:e2e              # full acceptance: real server + deterministic mock upstreams (pretest:e2e builds the dashboard first)
pnpm test:live             # smoke test against a real provider (skips on upstream 429)
pnpm build                 # clean dist/, tsc -p tsconfig.build.json (src/** only) -> dist/, vite -> web/dist/
pnpm start                 # run the compiled server (node dist/src/index.js)
pnpm smoke                 # boot dist/src/index.js on a free port: /health, /dashboard → /login, clean SIGTERM
pnpm backup                # verified online SQLite backup into <DATA_DIR>/backups (keeps newest 14)
pnpm check:workflows       # enforce full commit-SHA pins on external GitHub Actions
pnpm exec tsx scripts/screenshots.ts --strict   # headless Chrome UI check; fails (not SKIP) without Chrome
```

`pnpm verify` spawns each stage as its own process-group leader and forwards `SIGINT`/`SIGTERM` to the whole
group (escalating to `SIGKILL` after a grace period) and keeps that escalation armed after the leader exits
until every process in the group is gone, so Ctrl-C cannot leave an e2e server or a mock upstream on the fixed
ports. In `--fast`, `smoke` is skipped when `dist/src/index.js` is older than any `src/**` file or build config.
The `lint:commits` stage prints an explicit SKIP (exit 0) when the checkout has no `origin/main` ref and fails
on any real violation.

Negative self-tests (they build throw-away fixtures and must reject every bad case; CI runs
them in the `Lint & test` job):

```bash
pnpm self-test:docs                          # check-docs + check-env-example fixtures
pnpm self-test:commits                       # commit-linter fixtures
pnpm exec tsx scripts/checks/check-docs.ts --self-test
pnpm exec tsx scripts/checks/check-env-example.ts --self-test
node scripts/checks/check-commit-messages.mjs --self-test
pnpm exec tsx scripts/checks/check-docs.ts --self-test-invert "undocumented env var"          # must FAIL
pnpm exec tsx scripts/checks/check-env-example.ts --self-test-invert "documented default contradicts the code"
node scripts/checks/check-commit-messages.mjs --self-test-invert "bad type via --single"
```

`--self-test-invert <case>` deliberately flips one case's expectation, so it must exit
non-zero with `[inverted expectation]` in the output — that proves the self-test is able to
fail. An unknown case name (a typo) fails and prints the valid names instead of passing. Fixture floors are
docs 20, env 7 and commits 13 cases; every expected case name must register and run.

Commit linting locally:

```bash
pnpm lint:commits                            # origin/main..HEAD
node scripts/checks/check-commit-messages.mjs <base-sha> <head-sha> "<pr title>"
node scripts/checks/check-commit-messages.mjs --single <sha>   # lint exactly one commit
node scripts/checks/check-commit-messages.mjs --self-test
```

### Script env knobs

Every knob read by a script (this list is complete; defaults in parentheses):

| Script | Knob | Meaning |
| --- | --- | --- |
| `scripts/e2e.ts` | `E2E_PORT` (20197) | Gateway port of the main harness |
| `scripts/e2e.ts` | `E2E_MOCK_A_PORT` (20196) | Mock upstream A port |
| `scripts/e2e.ts` | `E2E_MOCK_B_PORT` (20195) | Mock upstream B port |
| `scripts/e2e.ts` | `E2E_ALT_PORT` | Fixed port for the auxiliary SSRF/brute-force server (default: a free ephemeral port) |
| `scripts/lib/e2e-http.ts` | `E2E_REQUEST_TIMEOUT_MS` (30000) | Per-request deadline applied to every e2e HTTP call (`scripts/e2e.ts`) |
| `scripts/mock-upstream.ts` | `MOCK_PORT` (20196) | Mock upstream port (`pnpm mock`) |
| `scripts/mock-upstream.ts` | `MOCK_NAME` (`mock`) | Provider/model name the mock advertises |
| `scripts/mock-upstream.ts` | `MOCK_KEY` (`sk-dummy-123`) | API key the mock expects |
| `scripts/live-check.ts` | `LIVE_PORT` (20194) | Router port for the live check |
| `scripts/live-check.ts` | `LIVE_UPSTREAM` (fallback `E2E_UPSTREAM`, default `http://127.0.0.1:20123/v1`) | Real provider base URL |
| `scripts/live-check.ts` | `LIVE_KEY` (fallback `E2E_UPSTREAM_KEY`, default `sk-dummy-123`) | Real provider API key |
| `scripts/live-check.ts` | `LIVE_MODEL` (`opencode/flint-40b-free`) | Chat/responses model under test |
| `scripts/live-check.ts` | `LIVE_VISION_MODEL` (`opencode/hy4-flash-free`) | Vision model under test |
| `scripts/live-check.ts` | `LIVE_REQUEST_TIMEOUT_MS` (60000) | Per-request deadline for the live check |
| `scripts/screenshots.ts` | `CHROME_PATH` | Chrome/Chromium binary (default: the macOS Chrome path) |
| `scripts/checks/check-commit-messages.mjs` | `PR_TITLE` (unset) | PR title linted alongside the commits (set by CI from `github.event.pull_request.title`) |
| `scripts/checks/check-commit-messages.mjs` | `PR_BODY` (unset) | PR body checked for a `BREAKING CHANGE:`/`BREAKING-CHANGE:` footer when the PR title uses `!`; a missing body counts as no footer (set by CI from `github.event.pull_request.body`) |
| `web/vite.config.ts` | `OKR_API_TARGET` (`http://127.0.0.1:20125`) | Dev proxy target for `/admin`, `/v1` and `/health`; preview proxies `/admin` and `/v1` (`pnpm dev:web`). Never read by `src/**`, so it is not a server env var and is absent from `.env.example` |

`scripts/screenshots.ts` flags: `--out <dir>` (`./tmp/screenshots`), `--port <n>` (20193),
`--mockPort <n>` (20192), `--cdpPort <n>` (9333), `--strict` (fail instead of skipping when
Chrome is unusable). The optional `Browser UI smoke` CI job runs it only on manual
`workflow_dispatch`; it is not part of the required PR gate (see `README.md` → Verification).

Before opening a PR run `pnpm verify` (or at least
`pnpm typecheck && pnpm test && pnpm check:docs && pnpm build && pnpm test:e2e`).

## Layout

| Path | What lives there |
| --- | --- |
| `src/config.ts` | environment configuration (port, data dir, secrets) |
| `src/types.ts` | shared domain types |
| `src/db/` | SQLite schema, repositories (`repos.ts` is the only DB access layer) |
| `src/core/` | app context, event bus, first-run seeding |
| `src/util/` | crypto, errors, upstream fetch, SSE, model normalization |
| `src/gateway/` | `/v1/*` auth, rotation, pass-through proxy (`proxy.ts`, `payload-rewrite.ts`, `model-affinity.ts`), `/v1/models` |
| `src/admin/` | `/admin/api/*` (auth, providers, models, keys, logs, settings), scheduler |
| `src/version.ts` | `APP_VERSION` read from `package.json` for `/health`, admin responses and snapshots |
| `web/` | React 19 + Tailwind dashboard (Vite root, builds to `web/dist`) |
| `scripts/` | harnesses (`e2e.ts`, `live-check.ts`, `mock-upstream.ts`, `screenshots.ts`, `smoke-dist.ts`, `backup.ts`), the `verify.ts` gate |
| `scripts/lib/` | shared harness/checker helpers (`e2e-http.ts`, `harness.ts`, `self-test.ts`) |
| `scripts/checks/` | the enforcement checkers: doc drift (`check-docs.ts`), `.env.example` parity (`check-env-example.ts`), commit messages (`check-commit-messages.mjs`), release tag selection (`highest-stable-tag.mjs`) |
| `tsconfig.build.json` | server-only build project (`src/**`); used by `pnpm build` and the Dockerfile, while `tsconfig.test.json` still typechecks tests/scripts |
| `tests/` | vitest unit tests grouped by area (`admin/`, `gateway/`, `web/`, `db/`, `util/`, `core/`, `repo/`); shared fixtures in `helpers.ts`, shared harnesses in `support/` |
| `docs/` | `SPEC.md` (contract), `API.md` (gateway reference), screenshots |
| `.github/workflows/` | CI |

## Code conventions

- TypeScript strict, ESM with explicit `.js` import extensions, no `any` unless unavoidable.
- Keep Fastify handlers small; push reusable logic into `src/util/*` or the relevant module.
- Errors returned to clients must use the surface-appropriate shape
  (`ApiError.toJSON(surface)`); never leak stack traces.
- UI: follow the existing glassmorphism design system (Tailwind tokens in
  `web/src/styles.css`), Lucide icons, Inter font, system/light/dark parity. Keep UI copy and
  code comments in English.
- Comments explain *why*, not *what*.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/) are enforced by CI
(`scripts/checks/check-commit-messages.mjs`) and by branch protection:

```
<type>(<scope>)!: <description>
```

Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
Scopes are optional (examples: `gateway`, `admin`, `web`, `db`, `ci`, `docs`, `repo`) and must match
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
`Lint & test` stays a single job (the documented floor, Node 22.13) because branch
protection matches the job name exactly; the extra `Node 24 checks` job runs the same fast
gate on Node 24 without becoming a required context.

## What to avoid

- Editing `dist/`, `web/dist/`, `data/` or `tmp/` (generated, git-ignored).
- Committing `.env`, database files, provider keys or dashboard session secrets.
- Bypassing the repository layer with ad-hoc SQL outside `src/admin`-level read helpers.
- Weakening the enforcement scripts to make them pass: `pnpm check:docs`, the commit-message linter and the
  e2e single-log-row assertions must report real problems. Fix the docs/code, not the checker.
- Adding Chinese/Japanese/Vietnamese comments or UI copy to code that is otherwise English.
- Force-pushing `main` (blocked by protection) or disabling CI checks to merge.
