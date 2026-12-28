# syntax=docker/dockerfile:1
#
# OpenCode Router — production image.
#
# Three stages keep the runtime layer free of dev dependencies and build tooling:
#   builder  → installs the full workspace, type-checks the server and builds the dashboard
#   prod-deps→ installs only `dependencies` (no devDependencies, no install scripts)
#   runtime  → non-root Node process with just dist/, web/dist/ and production node_modules
#
# Base image: `node:22-bookworm-slim` tracks the documented floor (engines.node >= 22.13)
# and ships the flag-free `node:sqlite` the gateway stores data with.

# --------------------------------------------------------------------------- builder
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS builder
WORKDIR /app

# pnpm version comes from package.json `packageManager` (pnpm@10.18.0), so the image and
# CI/`pnpm install` can never drift apart. If a future base image drops Corepack, replace
# this line with `RUN npm i -g pnpm@10.18.0` (builder stage only) — the rest is unchanged.
RUN corepack enable

# Lockfile + workspace manifest first: dependency layers stay cached until they change.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# `pnpm-workspace.yaml` declares a patched vitest (worker RPC timeout fix), so the patch
# file must be in the build context or `--frozen-lockfile` cannot apply it.
COPY patches ./patches
# `--frozen-lockfile` fails the build when the lockfile and package.json disagree.
RUN pnpm install --frozen-lockfile

# I-05: the build uses the same server-only project as local `pnpm build` (only `src/**`
# is emitted, never tests or harness scripts), so local/CI and image artifacts match.
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY web ./web
# `pnpm build` cleans dist, runs `tsc -p tsconfig.build.json`, then the Vite dashboard build.
RUN pnpm build

# ------------------------------------------------------------------------- prod deps
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS prod-deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches
# Production tree only: the dashboard is already a static build in web/dist, so the
# React/Vite/Tailwind/vitest/tsx toolchain is build-only and never needed at runtime.
# `--ignore-scripts` is safe here: no runtime dependency needs a build step (the only
# build script in the graph is esbuild, a dev dependency), and it keeps the stage free of
# arbitrary postinstall execution.
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

# --------------------------------------------------------------------------- runtime
FROM node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=20125 \
    DATA_DIR=/data \
    WEB_DIST_DIR=/app/web/dist

# The base image's unprivileged `node` user is already uid/gid 1000 (no extra account
# needed), so an operator bind-mounting a host directory can chown it to 1000:1000
# instead of guessing a random id.
RUN mkdir -p /data \
 && chown 1000:1000 /data

COPY --from=prod-deps --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=builder --chown=1000:1000 /app/dist ./dist
COPY --from=builder --chown=1000:1000 /app/web/dist ./web/dist
COPY --chown=1000:1000 package.json ./

# Declared after the layers above so a fresh named volume mounted here inherits the
# mountpoint's ownership (uid/gid 1000) and the non-root process can write the SQLite
# database, its WAL files and the generated signing secret without any chown step.
VOLUME /data

USER 1000:1000

EXPOSE 20125

# The image ships no curl/wget, so the probe reuses Node's built-in fetch. A non-200
# answer (or a JSON body without status:"ok") fails the check, which is what an
# orchestrator's replace-on-unhealthy policy and compose's `docker compose ps` rely on.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 20125) + '/health').then(async (res) => { const body = await res.json(); if (!res.ok || body.status !== 'ok') { console.error('healthcheck failed: ' + res.status); process.exit(1); } }).catch((error) => { console.error('healthcheck failed: ' + error.message); process.exit(1); })"]

CMD ["node", "dist/src/index.js"]
