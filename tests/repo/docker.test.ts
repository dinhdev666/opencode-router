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
 * tests/repo/tooling.test.ts).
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
const publishWorkflow = readRepoFile('.github/workflows/publish.yml');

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
    expect(dockerfile).toMatch(/^FROM node:22-bookworm-slim@sha256:[0-9a-f]{64}(?: AS \w+)?$/m);
    // Both the builder and the runtime stay on that single documented tag.
    expect(dockerfile.match(/^FROM node:22-bookworm-slim@sha256:/mg)?.length).toBe(3);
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

  it('publishes the gateway port on loopback only and persists /data in a named volume', () => {
    // P10: a bare "20125:20125" binds every interface, contradicting the README's
    // "publish the port on 127.0.0.1" guidance.
    expect(compose).toMatch(/^      - "127\.0\.0\.1:20125:20125"$/m);
    expect(compose).not.toMatch(/^      - "20125:20125"$/m);
    expect(compose).toMatch(/^      - router-data:\/data$/m);
    expect(compose).toMatch(/^volumes:\n  router-data:$/m);
  });

  it('P1: documents the loopback publish form in the README and the SPEC', () => {
    // The README's "Exposure" bullet says to publish on 127.0.0.1, and compose does exactly
    // that, but both `docker run` examples and the SPEC sentence used to show the bare
    // publish form (which binds every interface). Keep them source-consistent. The bare form
    // is assembled at runtime so this assertion's own source cannot satisfy or trip it.
    const bare = `20125${':'}20125`;
    const loopback = `127.0.0.1${':'}${bare}`;
    // A bare publish form is the mapping with no host prefix; the loopback form contains
    // the same digits, so the check has to anchor on the start of the token.
    const barePublish = new RegExp(`(^|[\\s"'])${bare}(?=[\\s"'\\\\]|$)`);
    for (const [label, text] of [
      ['README.md', readRepoFile('README.md')],
      ['docs/SPEC.md', readRepoFile('docs/SPEC.md')],
    ] as const) {
      expect(text, `${label} must not publish the bare ${bare} form`).not.toMatch(barePublish);
      expect(text, `${label} must document the loopback form`).toContain(loopback);
    }
    // Both README `docker run` examples carry the loopback mapping.
    const runMappings = [...readRepoFile('README.md').matchAll(/-p (\S+)/g)].map((match) => match[1]);
    expect(runMappings.length).toBeGreaterThanOrEqual(2);
    for (const mapping of runMappings) expect(mapping).toBe(loopback);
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
    // P6: a compose file a real parser rejects must not pass on text assertions alone.
    expect(job).toContain('docker compose config -q');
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
    // A host-side /health probe stays green even when the image HEALTHCHECK is broken, so
    // the job must also poll Docker's own health status and fail on unhealthy/timeout.
    expect(job).toContain('docker inspect --format');
    expect(job).toContain('{{.State.Health.Status}}');
    expect(job).toContain('healthy)');
    expect(job).toContain('unhealthy)');
    expect(job).toContain('never reported healthy');
    // The container and its volume are always torn down, even when the smoke test fails.
    expect(job).toMatch(/if: always\(\)/);
    expect(job).toContain('docker rm -f');
    expect(job).toContain('docker volume rm');
  });

  it('P6: boots the compiled entry point on the Windows leg after building it', () => {
    // `pnpm build` succeeding is not proof `dist/src/index.js` starts on Windows, which is
    // the platform whose spawn/path behaviour Linux-only CI cannot see.
    const job = workflow.slice(workflow.indexOf('name: Windows checks'));
    expect(job).toContain('pnpm build');
    expect(job).toContain('pnpm smoke');
    expect(job.indexOf('pnpm smoke')).toBeGreaterThan(job.indexOf('pnpm build'));
  });
});

describe('vitest flake mitigation', () => {
  it('retries at most once, and only on the Windows CI leg', () => {
    const config = readRepoFile('vitest.config.ts');
    // The flake was `[vitest-worker] Timeout calling "onTaskUpdate"` on a slow Windows
    // runner. A bounded retry there must not become a global retry that masks real failures
    // (or grow past one attempt).
    expect(config).toContain("process.platform === 'win32'");
    expect(config).toContain('retry: CI_RETRY');
    expect(config).not.toMatch(/retry:\s*[2-9]/);
  });

  it('keeps the pinned worker-RPC-timeout patch wired into pnpm', () => {
    // The real fix for vitest-dev/vitest#11082: without this patch a loaded Windows runner
    // can still exit 1 after every test passed, so a Dependabot bump that silently drops it
    // must fail here instead of only in CI.
    const patch = readRepoFile('patches/vitest@3.2.7.patch');
    expect(patch).toContain('timeout: 300000');
    expect(readRepoFile('pnpm-workspace.yaml')).toContain(
      'vitest@3.2.7: patches/vitest@3.2.7.patch',
    );
  });

  it('P6: the lockfile really carries the patch record for the pinned vitest version', () => {
    // The text-only guard above stays green when Dependabot bumps vitest: `patchedDependencies`
    // can detach from the installed version (pnpm then silently stops applying the patch) while
    // both files still mention 3.2.7 somewhere. Bind the workspace pin to the lockfile record.
    const workspace = readRepoFile('pnpm-workspace.yaml');
    const pinned = /^\s*(?:'([^']+)'|"([^"]+)"|([^\s:]+))\s*:\s*patches\/[^\s]+\.patch\s*$/m.exec(workspace);
    expect(pinned, 'pnpm-workspace.yaml declares no patchedDependencies entry').not.toBeNull();
    const key = (pinned![1] ?? pinned![2] ?? pinned![3]) as string;
    const version = /^(.*)@([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)$/.exec(key)?.[2];
    expect(version, `patched dependency "${key}" does not pin an exact version`).toBeDefined();

    const lockfile = readRepoFile('pnpm-lock.yaml');
    const record = /^patchedDependencies:\n((?:[ \t]+.*\n|\n)*)/m.exec(lockfile)?.[1] ?? '';
    expect(record, 'pnpm-lock.yaml has no patchedDependencies record').toContain(key);
    expect(record).toMatch(/hash:\s*[0-9a-f]{64}/);
    expect(record).toContain('path: patches/');

    // The installed version carries the patch hash, and it is the version the workspace pins.
    const withPatch = [...lockfile.matchAll(/^\s{2}([^\s:]+@[^\s:(]+)\(patch_hash=([0-9a-f]+)\)/gm)];
    expect(withPatch.length, 'no package in pnpm-lock.yaml carries a (patch_hash=…) suffix').toBeGreaterThan(0);
    const vitest = withPatch.filter((match) => match[1]!.startsWith('vitest@'));
    expect(vitest.map((match) => match[1])).toContain(`vitest@${version}`);
    expect(vitest.some((match) => match[2] === (/(?:^|\s)hash:\s*([0-9a-f]{64})/m.exec(record)?.[1]))).toBe(true);
  });
});

describe('P7: runtime dependencies exclude dashboard-only packages', () => {
  it('keeps the Vite-bundled dashboard packages out of `dependencies`', () => {
    const pkg = JSON.parse(readRepoFile('package.json')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    // `@fontsource-variable/inter` and `react-router-dom` are imported only from
    // `web/src/**` and inlined into `web/dist/` by Vite, so a production install (the
    // Docker `prod-deps` stage) would ship them into the network-facing image for nothing.
    for (const name of ['@fontsource-variable/inter', 'react-router-dom']) {
      expect(Object.keys(pkg.dependencies ?? {}), `${name} must not be a runtime dependency`).not.toContain(name);
      expect(Object.keys(pkg.devDependencies ?? {}), `${name} must stay installed for the build`).toContain(name);
    }
    // `pino-pretty` is only used by the non-production logger transport; production logs JSON.
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('pino-pretty');
    expect(Object.keys(pkg.devDependencies ?? {})).toContain('pino-pretty');
  });
});

/* ------------------------------------------------- Docker Hub publish workflow (tag) */

describe('Publish workflow', () => {
  /** The text of one top-level job: a job body is indented four spaces. */
  function jobBlock(job: string): string {
    const marker = `\n  ${job}:\n`;
    const start = publishWorkflow.indexOf(marker);
    expect(start).toBeGreaterThanOrEqual(0);
    const rest = publishWorkflow.slice(start + marker.length);
    const next = /\n  [a-z][a-z0-9-]*:\n/.exec(rest);
    return next === null ? rest : rest.slice(0, next.index);
  }

  it('is triggered by a version tag push and by a manual dispatch', () => {
    expect(publishWorkflow).toMatch(/^name: Publish image$/m);
    expect(publishWorkflow).toMatch(/^  push:\n(?:.*\n)*?    tags: \['v\*\.\*\.\*'\]$/m);
    expect(publishWorkflow).toMatch(/^  workflow_dispatch:$/m);
    expect(publishWorkflow).toMatch(/^        type: string$/m);
    // A publish must never be cancelled mid-push: half a tag list is worse than a queue.
    // The requested tag is part of the key because a dispatch's ref is the dispatch branch,
    // and `ref_name` normalizes a tag push (`refs/tags/v1.0.0`) with a dispatch (`v1.0.0`)
    // so the same version cannot run twice concurrently.
    expect(publishWorkflow).toMatch(
      /^concurrency:\n  group: publish-\$\{\{ inputs\.tag \|\| github\.ref_name \}\}\n  cancel-in-progress: false$/m,
    );
    expect(publishWorkflow).toMatch(/^permissions:\n  contents: read$/m);
    // Every action runs on the Node 24 runtime: Node 20 was removed from the runners.
    expect(publishWorkflow).toContain('uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1');
    expect(publishWorkflow).not.toMatch(/uses: actions\/[a-z-]+@v[1-4]\b/);
  });

  it('never hardcodes Docker Hub credentials', () => {
    expect(publishWorkflow).toContain('${{ secrets.DOCKERHUB_USERNAME }}');
    expect(publishWorkflow).toContain('${{ secrets.DOCKERHUB_TOKEN }}');
    // Every `password:` value must be the secret expression, never a literal token.
    const passwordLines = publishWorkflow
      .split('\n')
      .filter((line) => line.trim().startsWith('password:'));
    expect(passwordLines.length).toBeGreaterThan(0);
    for (const line of passwordLines) {
      expect(line.trim()).toBe('password: ${{ secrets.DOCKERHUB_TOKEN }}');
    }
  });

  it('validates the git tag before deriving the Docker tag from it', () => {
    const resolve = jobBlock('version');
    // A missing `v` would otherwise be silently stripped and pass every later check.
    expect(resolve).toMatch(/case "\$TAG" in\n\s+v\*\)/);
    expect(resolve).toContain("must start with 'v'");
    expect(resolve).toContain('VERSION="${TAG#v}"');
    // Strict semver: `v1.0` and `v01.0.0` must fail instead of publishing a surprising tag.
    expect(resolve).toContain('node scripts/checks/strict-semver.mjs "$VERSION"');
    expect(resolve).toContain('is not v<major>.<minor>.<patch>');
    // A tag off main has never passed the required main-branch gate.
    expect(resolve).toContain('git merge-base --is-ancestor');
    expect(resolve).toContain('origin/main');
    expect(resolve).toContain('MERGED=false');
    // The guards read refs, so they are fetched explicitly instead of trusting checkout.
    expect(publishWorkflow).toContain("'+refs/heads/main:refs/remotes/origin/main'");
    // The tag and its commit are resolved once and reused, never re-derived per job.
    expect(resolve).toContain('echo "tag=${TAG}"');
    expect(resolve).toContain('echo "sha=$(git rev-parse "${TAG}^{commit}")"');
  });

  it('keeps latest for the highest stable release merged into main only', () => {
    const resolve = jobBlock('version');
    // B-27: the selection lives in one tested script shared by the `version` decision and
    // the `latest` job's final re-check. It compares numeric semver (v1.10.0 > v1.9.0),
    // considers only tags merged into origin/main, and ignores pre-releases/malformed tags.
    expect(resolve).toContain('NEWEST="$(node scripts/checks/highest-stable-tag.mjs)"');
    expect(resolve).toContain('NEWEST');
    const selector = readRepoFile('scripts/checks/highest-stable-tag.mjs');
    expect(selector).toContain("'tag', '--list', '--merged', 'origin/main', 'v*'");
    expect(selector).toMatch(/\^v\(0\|\[1-9\]\[0-9\]\*\)\\\./);
    // A pre-release never becomes latest.
    expect(resolve).toMatch(/case "\$VERSION" in\n\s+\*-\*\)/);
    // The version tag is the only tag pushed by the build job; latest is moved later.
    expect(resolve).toContain('TAGS="${IMAGE}:${VERSION}"');
    expect(resolve).toContain('UPDATE_LATEST=true');
    expect(resolve).toContain('echo "update_latest=${UPDATE_LATEST}"');
    // An unmerged tag forced through with allow_unmerged may never claim latest.
    expect(resolve).toContain("if [ \"$MERGED\" != 'true' ]; then");
    // Both architectures are always built: a per-run override could replace a published
    // multi-arch tag with a single-arch index, so the list lives in the workflow env.
    expect(publishWorkflow).toMatch(/^env:\n(?:.*\n)*?  PLATFORMS: linux\/amd64,linux\/arm64$/m);
    expect(publishWorkflow).not.toContain('default: linux/amd64');
    expect(resolve).not.toContain('INPUT_PLATFORMS');
    // The smoke job runs on amd64, so a list without it is rejected up front regardless.
    expect(resolve).toContain('TARGET_PLATFORMS="${PLATFORMS:-linux/amd64,linux/arm64}"');
    expect(resolve).toContain('case ",${TARGET_PLATFORMS}," in');
    expect(resolve).toContain('*,linux/amd64,*)');
  });

  it('B-26: verifies the tagged commit with the full gate before publish depends on it', () => {
    const verify = jobBlock('verify');
    const publish = jobBlock('publish');
    expect(verify).toContain('name: Verify tagged commit');
    expect(verify).toContain('needs: version');
    // Runs on the resolved tag's commit, exactly like the build job, and asserts it.
    expect(verify).toContain('ref: refs/tags/${{ needs.version.outputs.tag }}');
    expect(verify).toContain('EXPECTED_SHA: ${{ needs.version.outputs.sha }}');
    expect(verify).toContain('run: test "$(git rev-parse HEAD)" = "$EXPECTED_SHA"');
    // Same pinned toolchain as the required CI jobs.
    expect(verify).toContain('uses: pnpm/action-setup@b906affcce14559ad1aafd4ab0e942779e9f58b1');
    expect(verify).toContain('uses: actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444');
    expect(verify).toContain("node-version: '22.13'");
    expect(verify).toContain('pnpm install --frozen-lockfile');
    // The full gate (not `--fast`): typecheck, tests, docs, self-tests, build, smoke, e2e.
    expect(verify).toMatch(/^\s+run: pnpm verify$/m);
    expect(verify).not.toContain('pnpm verify --fast');
    // Publishing now waits for the verification job as well as the resolver.
    expect(publish).toContain('needs: [version, verify]');
    expect(publishWorkflow.indexOf('\n  verify:\n')).toBeLessThan(publishWorkflow.indexOf('\n  publish:\n'));
    expect(publishWorkflow.indexOf('\n  verify:\n')).toBeGreaterThan(publishWorkflow.indexOf('\n  version:\n'));
  });

  it('builds and pushes a multi-arch image through buildx', () => {
    const publish = jobBlock('publish');
    // A dispatch defaults to the dispatch branch, so the build is pinned to the tag...
    expect(publish).toContain('ref: refs/tags/${{ needs.version.outputs.tag }}');
    // ...and the checkout is checked against the resolver's commit before anything is pushed.
    expect(publish).toContain('run: test "$(git rev-parse HEAD)" = "$EXPECTED_SHA"');
    expect(publish).toContain('docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1');
    expect(publish).toContain('docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069');
    expect(publish).toContain('docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550');
    expect(publish).toContain('docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc');
    expect(publish).toMatch(/^          push: true$/m);
    // The image reference is rebuilt from the namespace secret plus the repo name the resolver
    // exports: a job output carrying the namespace is dropped by GitHub as secret-bearing.
    expect(publish).toContain('needs.version.outputs.image_repo');
    expect(publish).toContain('needs.version.outputs.version');
    expect(publish).toContain('vars.DOCKERHUB_NAMESPACE || secrets.DOCKERHUB_USERNAME');
    expect(publish).not.toContain('needs.version.outputs.tags');
    expect(publish).toContain('needs.version.outputs.platforms');
    // Attestation/SBOM manifests break older Docker and Portainer clients.
    expect(publish).toMatch(/^          provenance: false$/m);
    // The OCI revision is the tagged commit, not the dispatch branch head.
    expect(publish).toContain('org.opencontainers.image.revision=${{ needs.version.outputs.sha }}');
    // An image that has not been smoked yet must never be the default pull tag.
    expect(publish).not.toContain(':latest');
  });

  it('smoke-tests the image it just pushed and always cleans up', () => {
    const smoke = jobBlock('smoke');
    expect(smoke).toContain('needs: [version, publish]');
    expect(smoke).toContain('docker pull');
    // The published tag is pulled back, so the registry artifact is what gets booted.
    expect(smoke).toContain('needs.version.outputs.version');
    // Booting is not enough: the image must carry the revision of the tag it claims.
    expect(smoke).toContain('org.opencontainers.image.revision');
    expect(smoke).toContain('EXPECTED_SHA');
    expect(smoke).toContain('/health');
    expect(smoke).toContain('"status":"ok"');
    expect(smoke).toContain("test \"$status\" = '302'");
    expect(smoke).toContain("test \"$location\" = '/login'");
    expect(smoke).toMatch(/if: always\(\)/);
    expect(smoke).toContain('docker rm -f');
    expect(smoke).toContain('docker volume rm');
  });

  it('moves latest only after the smoke job passed', () => {
    const latest = jobBlock('latest');
    expect(latest).toContain('needs: [version, smoke]');
    expect(latest).toContain("if: needs.version.outputs.update_latest == 'true'");
    // Retagging the pushed manifest list needs no second build.
    expect(latest).toContain('docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069');
    expect(latest).toContain('docker/login-action@8aa5831fb8d48d8f76594c7ddde61ae58019f550');
    expect(latest).toContain('docker buildx imagetools create -t "${IMAGE}:latest" "${IMAGE}:${VERSION}"');
    expect(publishWorkflow.indexOf('\n  smoke:\n')).toBeLessThan(publishWorkflow.indexOf('\n  latest:\n'));
  });

  it('B-27: re-checks the highest stable tag under a shared latest concurrency group before retagging', () => {
    const latest = jobBlock('latest');
    // Serializes every latest update across runs while keeping per-tag runs independent.
    expect(latest).toMatch(
      /^    concurrency:\n      group: publish-latest-\$\{\{ github\.repository \}\}\n      cancel-in-progress: false$/m,
    );
    // Fetches fresh tags/main right before deciding, instead of trusting the start-of-run answer.
    expect(latest).toContain("'+refs/tags/*:refs/tags/*'");
    expect(latest).toContain("'+refs/heads/main:refs/remotes/origin/main'");
    expect(latest).toContain('git fetch --quiet --prune origin');
    // Recomputes with the same tested selector the resolver used.
    expect(latest).toContain('NEWEST="$(node scripts/checks/highest-stable-tag.mjs)"');
    expect(latest).toContain('if [ "${NEWEST#v}" = "$VERSION" ]; then');
    expect(latest).toContain('echo "should_move=true" >> "$GITHUB_OUTPUT"');
    expect(latest).toContain('echo "should_move=false" >> "$GITHUB_OUTPUT"');
    expect(latest).toContain('is no longer the highest stable tag on main');
    // The retag (and its login/setup) only runs when the re-check still says so, and the
    // re-check/fetch steps come before the retag.
    expect(latest).toContain("if: steps.guard.outputs.should_move == 'true'");
    expect(latest.indexOf('Recompute the highest stable tag on main')).toBeLessThan(
      latest.indexOf('Point latest at the smoked version'),
    );
    expect(latest.indexOf('Re-fetch the refs the latest guard reads')).toBeLessThan(
      latest.indexOf('Recompute the highest stable tag on main'),
    );
    // A stale run skips successfully instead of failing the release.
    expect(latest).not.toContain('exit 1');
  });

  it('never interpolates dispatch input straight into a run script', () => {
    // `platforms` is free-text input; interpolating it into shell source would execute it.
    expect(publishWorkflow).toContain('TAGS: ${{ steps.resolve.outputs.tags }}');
    expect(publishWorkflow).toContain('PLATFORMS: ${{ steps.resolve.outputs.platforms }}');
    expect(publishWorkflow).not.toContain('echo "${{');
  });

  it('never exports the secret-derived namespace through a job output', () => {
    const version = jobBlock('version');
    const outputs = version.slice(0, version.indexOf('\n    steps:'));
    // GitHub refuses to pass a job output whose value contains a secret, and the namespace *is*
    // the DOCKERHUB_USERNAME secret. Exporting `<namespace>/opencode-router` as `tags` emptied
    // that output, so buildx failed with "tag is needed when pushing to registry" and the image
    // was never published. Only the non-secret repository name may cross a job boundary.
    expect(outputs).not.toMatch(/^\s+(image|tags):/m);
    expect(outputs).toContain('image_repo:');
    // Each consumer therefore rebuilds `<namespace>/<repo>` from the secret/variable it may read.
    for (const job of ['publish', 'smoke', 'latest']) {
      expect(jobBlock(job)).toContain('${{ vars.DOCKERHUB_NAMESPACE || secrets.DOCKERHUB_USERNAME }}');
    }
  });
});
