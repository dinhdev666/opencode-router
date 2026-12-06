## What changed

<!-- One paragraph. Link the issue if there is one. -->

## Surface affected

- [ ] Gateway (`/v1/*`) — note the surfaces: chat completions / responses / messages
- [ ] Admin API (`/admin/api/*`)
- [ ] Dashboard (`web/`)
- [ ] Database schema or repositories
- [ ] Docs / CI / tooling only

## Verification

- [ ] `pnpm verify` — the CI-mirroring gate (typecheck → unit tests → docs drift → build → e2e)
- [ ] `pnpm typecheck`
- [ ] `pnpm test`
- [ ] `pnpm check:docs` (env vars, routes, settings **and** `.env.example`/documented defaults)
- [ ] `pnpm check:env-example`
- [ ] `pnpm build`
- [ ] `pnpm test:e2e`
- [ ] Manual check against a real provider (`pnpm test:live`) — or N/A

## Checklist

- [ ] Commit messages and the PR title follow [Conventional Commits](../CONTRIBUTING.md#commit-message-convention)
- [ ] No secrets, API keys, database files or `.env` files are included
- [ ] `docs/SPEC.md` updated when the gateway/admin contract changed
- [ ] `.env.example` updated for any new environment variable (checked by `pnpm check:docs`)
- [ ] Streaming pass-through fidelity preserved (no body reshaping beyond documented `x_opencode` stripping)
- [ ] Dashboard changes keep dark/light parity
- [ ] Enforcement scripts were not weakened (`check:docs`, commit linter, e2e single-log-row assertions)