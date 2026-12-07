import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Source-text invariants for the container deployment. The real image is built and booted
 * in the (non-required) CI `Docker image` job; these assertions run in the ordinary unit
 * suite, so a Docker daemon is never required to catch a regressed Dockerfile, ignore file,
 * compose service or workflow job.
 */

/* --------------------------------------------------------------------- fixtures */

/**
 * Git on Windows can check files out with CRLF, so every source-text assertion runs on
 * normalized text and a CRLF working tree can never turn the suite red (same rule as
 * tests/tooling.test.ts).
 */
function normalizeEol(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function readRepoFile(rel: string): string {
  return normalizeEol(readFileSync(join(process.cwd(), rel), 'utf8'));
}

const dockerfile = readRepoFile('Dockerfile');
const dockerignore = readRepoFile('.dockerignore');
const compose = readRepoFile('docker-compose.yml');
const workflow = readRepoFile('.github/workflows/ci.yml');

/** Dockerfile instructions with comments and blank lines removed, one per entry. */
const dockerfileInstructions: string[] = dockerfile
  .split('\n')
  .filter((line) => !line.startsWith('#') && line.trim().length > 0);

/** A single RFC-1123-ish name from `FROM … AS <name>`. */
function stageNames(text: string): string[] {
  return [...text.matchAll(/^FROM\s+\S+\s+AS\s+([a-z0-9][a-z0-9._-]*)\s*$/gim)].map((match) => match[1] as string);
}

/** `.dockerignore` entries, comments stripped. */
const ignorePatterns: string[] = dockerignore
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith('#'));

/* ------------------------------------------------------------------------- tests */

describe('Dockerfile', () => {
  it('is pinned to the documented Node 22 base image', () => {
    expect(dockerfile).toMatch(/^FROM node:22-bookworm-slim(?: AS \w+)?$/m);
    // Both the builder and the runtime stay on that single documented tag.
    expect(dockerfile.match(/^FROM node:22-bookworm-slim/mg)?.length).toBe(3);
  });

  it('is a multi-stage build whose runtime stage does not install dependencies', () => {
    expect(stageNames(dockerfile)).toEqual(['builder', 'prod-deps', 'runtime']);
    const runtimeSection = dockerfile.slice(dockerfile.indexOf('AS runtime'));
    expect(runtimeSection).not.toMatch(/^RUN .*\b(?:pnpm|npm|corepack)\b/m);
    expect(runtimeSection).toMatch(/^COPY --from=builder .*\/app\/dist/m);
    expect(runtimeSection).toMatch(/^COPY --from=builder .*\/app\/web\/dist/m);
    expect(runtimeSection).toMatch(/^COPY --from=prod-deps .*\/app\/node_modules/m);
  });

  it('installs with a frozen lockfile and builds in the builder stage', () => {
    expect(dockerfile).toMatch(/RUN pnpm install --frozen-lockfile$/m);
    expect(dockerfile).toMatch(/RUN pnpm build$/m);
    expect(dockerfile).toMatch(/COPY package\.json pnpm-lock\.yaml pnpm-workspace\.yaml \.\//);
    // Runtime dependencies only: no devDependencies, no install scripts.
    expect(dockerfile).toMatch(/RUN pnpm install --prod --frozen-lockfile --ignore-scripts/);
  });

  it('gets pnpm from package.json packageManager via corepack', () => {
    expect(dockerfile).toMatch(/^RUN corepack enable$/m);
    // pnpm is never installed at a floating version — the lockfile owns the version. Only
    // real instructions are checked: the comment documenting the npm fallback is allowed.
    const instructions = dockerfileInstructions.join('\n');
    expect(instructions).not.toMatch(/npm i(?:nstall)? -g pnpm@(?!10\.18\.0)/);
  });

  it('runs as the non-root uid/gid 1000 user with a writable data dir', () => {
    expect(dockerfile).toMatch(/^USER 1000:1000$/m);
    // The mountpoint must exist and be owned by the app user before VOLUME, so a fresh
    // named volume inherits that ownership.
    const chownIndex = dockerfile.search(/chown 1000:1000 \/data/);
    const volumeIndex = dockerfile.search(/^VOLUME /m);
    expect(chownIndex).toBeGreaterThan(-1);
    expect(volumeIndex).toBeGreaterThan(chownIndex);
    expect(dockerfile).toMatch(/^VOLUME \/data$/m);
  });

  it('declares the documented defaults, port, healthcheck and command', () => {
    expect(dockerfile).toMatch(/ENV NODE_ENV=production \\\n\s+HOST=0\.0\.0\.0 \\\n\s+PORT=20125 \\\n\s+DATA_DIR=\/data \\\n\s+WEB_DIST_DIR=\/app\/web\/dist/);
    expect(dockerfile).toMatch(/^EXPOSE 20125$/m);
    expect(dockerfile).toMatch(/^HEALTHCHECK .*\\$/m);
    expect(dockerfile).toContain("'/health'");
    expect(dockerfile).toContain("body.status !== 'ok'");
    expect(dockerfile).toMatch(/^CMD \["node", "dist\/src\/index\.js"\]$/m);
  });

  it('never copies the whole build context into the runtime stage', () => {
    expect(dockerfile).not.toMatch(/^COPY \. \./m);
    expect(dockerfileInstructions.length).toBeGreaterThan(0);
  });
});

describe('.dockerignore', () => {
  it.each([
    ['installed dependencies', 'node_modules'],
    ['the SQLite data dir', 'data'],
    ['the VCS metadata', '.git'],
    ['local secrets', '.env'],
    ['generated build output', 'dist'],
    ['the built dashboard', 'web/dist'],
    ['temporary artifacts', 'tmp'],
    ['CI metadata', '.github'],
  ])('excludes %s (%s)', (_label, pattern) => {
    expect(ignorePatterns).toContain(pattern);
  });

  it('keeps the lockfile and workspace manifest in the context', () => {
    expect(ignorePatterns).not.toContain('pnpm-lock.yaml');
    expect(ignorePatterns).not.toContain('pnpm-workspace.yaml');
    expect(ignorePatterns).not.toContain('package.json');
  });
});

describe('docker-compose.yml', () => {
  it('builds the repository Dockerfile as a single-service stack', () => {
    expect(compose).toMatch(/^services:\n  router:/m);
    expect(compose).toMatch(/^    build:\n      context: \.\n      dockerfile: Dockerfile$/m);
  });

  it('publishes the gateway port and persists /data in a named volume', () => {
    expect(compose).toMatch(/^      - "20125:20125"$/m);
    expect(compose).toMatch(/^      - router-data:\/data$/m);
    expect(compose).toMatch(/^volumes:\n  router-data:$/m);
  });

  it('restarts unless stopped and declares a healthcheck', () => {
    expect(compose).toMatch(/^    restart: unless-stopped$/m);
    expect(compose).toMatch(/^    healthcheck:$/m);
    expect(compose).toMatch(/test:\n\s+\[\n\s+"CMD",/);
    expect(compose).toContain("'/health'");
    expect(compose).toMatch(/^      retries: 3$/m);
  });

  it('documents the optional operator env vars', () => {
    for (const name of ['DASHBOARD_PASSWORD', 'ROUTER_SECRET', 'TRUST_PROXY', 'PUBLIC_URL']) {
      expect(compose).toContain(`${name}:`);
    }
    // A private provider on the Docker host needs the SSRF guard disabled.
    expect(compose).toContain('PROVIDER_ALLOW_PRIVATE_HOSTS');
    expect(compose).toMatch(/^      NODE_ENV: production$/m);
  });
});

describe('CI workflow', () => {
  it('keeps the required job names byte-identical and keeps the quality job single', () => {
    for (const name of ['Commit messages', 'Lint & test', 'Node 24 checks', 'Windows checks', 'Build & e2e']) {
      expect(workflow).toContain(`name: ${name}`);
    }
    // A matrix would report as "Lint & test (<version>)" and silently unrequire the check.
    expect(workflow).not.toMatch(/strategy:\n\s+matrix:/);
  });

  it('adds a non-required Docker image job with a timeout and a real smoke test', () => {
    expect(workflow).toMatch(/^  docker:\n(?:.*\n)*?    name: Docker image$/m);
    const job = workflow.slice(workflow.indexOf('name: Docker image'));
    expect(job).toMatch(/^    runs-on: ubuntu-latest$/m);
    expect(job).toMatch(/^    timeout-minutes: \d+$/m);
    expect(job).toContain('docker build');
    // A fresh named volume at /data and a published port for the health probe.
    expect(job).toContain('docker volume create');
    expect(job).toContain('-v "${VOLUME}:/data"');
    expect(job).toContain('--max-time');
    expect(job).toContain('/health');
    expect(job).toContain('"status":"ok"');
    // Anonymous /dashboard must be a 302 to /login, never the shell.
    expect(job).toContain('/dashboard');
    expect(job).toContain("test \"$status\" = '302'");
    expect(job).toContain("test \"$location\" = '/login'");
    // The container and its volume are always torn down, even when the smoke test fails.
    expect(job).toMatch(/if: always\(\)/);
    expect(job).toContain('docker rm -f');
    expect(job).toContain('docker volume rm');
  });
});
