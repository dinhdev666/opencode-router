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
pnpm install               # install dependencies
pnpm dev                   # API with watch (port 20125, serves web/dist)
pnpm dev:web               # dashboard dev server (proxies /admin and /v1)
pnpm typecheck             # server + web type checks
pnpm test                  # vitest unit suite
pnpm test:e2e              # full acceptance: real server + deterministic mock upstreams
pnpm test:live             # smoke test against a real provider (skips on 429)
pnpm build                 # tsc -> dist/ and vite -> web/dist/
pnpm start                 # run the compiled server (node dist/src/index.js)
pnpm exec tsx scripts/screenshots.ts   # headless Chrome UI check + screenshots (skips if Chrome absent)
```

Before opening a PR run at least: `pnpm typecheck && pnpm test && pnpm build && pnpm test:e2e`.

## Layout

| Path | What lives there |
| --- | --- |
| `src/config.ts` | environment configuration (port, data dir, secrets) |
| `src/types.ts` | shared domain types |
| `src/db/` | SQLite schema, repositories (`repos.ts` is the only DB access layer) |
| `src/core/` | app context, event bus, first-run seeding |
| `src/util/` | crypto, errors, upstream fetch, SSE, model normalization |
| `src/gateway/` | `/v1/*` auth, rotation, pass-through proxy, `/v1/models` |
| `src/admin/` | `/admin/api/*` (auth, providers, models, keys, logs, settings), scheduler |
| `web/` | React 19 + Tailwind dashboard (Vite root, builds to `web/dist`) |
| `scripts/` | e2e, live check, mock upstream, commit-message linter, screenshots |
| `tests/` | vitest unit tests |
| `docs/` | `SPEC.md` (contract), `API.md` (gateway reference), screenshots |
| `.github/workflows/` | CI |

## Code conventions

- TypeScript strict, ESM with explicit `.js` import extensions, no `any` unless unavoidable.
- Keep Fastify handlers small; push reusable logic into `src/util/*` or the relevant module.
- Errors returned to clients must use the surface-appropriate shape
  (`ApiError.toJSON(surface)`); never leak stack traces.
- UI: follow the existing glassmorphism design system (Tailwind tokens in
  `web/src/styles.css`), Lucide icons, Inter font, dark/light parity. Keep UI copy and
  code comments in English.
- Comments explain *why*, not *what*.

## Commit messages

[Conventional Commits](https://www.conventionalcommits.org/) are enforced by CI
(`scripts/check-commit-messages.mjs`) and by branch protection:

```
<type>(<scope>)!: <description>
```

Allowed types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.
Scopes are optional (examples: `gateway`, `admin`, `web`, `db`, `ci`, `docs`, `repo`).
The PR title is linted too because squash merges use it verbatim.

## PR workflow

`main` is protected: direct pushes are rejected. Create a branch, open a PR, wait for
the required checks (`Commit messages`, `Lint & test`, `Build & e2e`), then squash-merge.

## What to avoid

- Editing `dist/`, `web/dist/`, `data/` or `tmp/` (generated, git-ignored).
- Committing `.env`, database files, provider keys or dashboard session secrets.
- Bypassing the repository layer with ad-hoc SQL outside `src/admin`-level read helpers.
- Adding Chinese/Japanese/Vietnamese comments or UI copy to code that is otherwise English.
- Force-pushing `main` (blocked by protection) or disabling CI checks to merge.