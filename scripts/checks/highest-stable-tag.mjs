/// <reference types="node" />
/**
 * B-27: resolves the highest stable release tag merged into `origin/main`.
 *
 * `publish.yml` uses this in two places:
 *   - the `version` job decides whether a publish is allowed to move `latest`;
 *   - the `latest` job re-fetches the tags and runs it again immediately before retagging,
 *     so a slow older release that finishes after a newer stable release cannot move
 *     `latest` backwards.
 *
 * The selection compares numeric major/minor/patch (not lexicographic order: v1.10.0 must
 * outrank v1.9.0), ignores pre-releases and malformed tags, and only considers tags that
 * are merged into `origin/main`. A tag kept on an unmerged branch must not be able to
 * freeze `latest` on an older release.
 *
 * Usage: node scripts/checks/highest-stable-tag.mjs
 * Prints the tag (for example `v1.10.0`) or nothing when no stable tag is merged into main.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Strict stable `v<major>.<minor>.<patch>`; pre-releases and build metadata do not match. */
const STABLE_TAG_PATTERN = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

/**
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 * @returns {number} positive when `a` is a newer version than `b`
 */
function compareVersions(a, b) {
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Pure selection over a tag list. Exported so unit tests can cover version sorting,
 * pre-release exclusion and malformed tags without a git repository.
 * @param {readonly string[]} tags
 * @returns {string | null} highest stable tag, or `null` when there is none
 */
export function selectHighestStableTag(tags) {
  /** @type {string | null} */
  let best = null;
  /** @type {[number, number, number] | null} */
  let bestParts = null;
  for (const raw of tags) {
    const tag = raw.trim();
    const match = STABLE_TAG_PATTERN.exec(tag);
    if (match === null) continue;
    /** @type {[number, number, number]} */
    const parts = [Number(match[1]), Number(match[2]), Number(match[3])];
    if (best === null || bestParts === null || compareVersions(parts, bestParts) > 0) {
      best = tag;
      bestParts = parts;
    }
  }
  return best;
}

/**
 * True only when `newest` is exactly the `v`-prefixed `version` being published.
 * @param {string} version version without the leading `v` (for example `1.10.0`)
 * @param {string} newest result of `selectHighestStableTag` / the CLI (may be empty)
 * @returns {boolean}
 */
export function shouldMoveLatest(version, newest) {
  const trimmed = version.trim();
  return trimmed.length > 0 && newest.trim() === `v${trimmed}`;
}

/**
 * Reads the stable tags that are merged into `origin/main` in `cwd` and returns the
 * highest one, or an empty string when there is none.
 * @param {string} [cwd]
 * @returns {string}
 */
export function highestStableTag(cwd = process.cwd()) {
  const output = execFileSync('git', ['tag', '--list', '--merged', 'origin/main', 'v*'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return selectHighestStableTag(output.split('\n')) ?? '';
}

export const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  const newest = highestStableTag();
  if (newest.length > 0) console.log(newest);
}
