/// <reference types="node" />
/**
 * Strict SemVer 2.0.0 core/prerelease validator for release tags. Build metadata is
 * rejected because `+` is not a legal Docker tag character.
 */
const CORE = '(0|[1-9][0-9]*)';
const PRE_ID = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const STRICT_SEMVER = new RegExp(`^${CORE}\\.${CORE}\\.${CORE}(?:-${PRE_ID}(?:\\.${PRE_ID})*)?$`);

/** @param {unknown} value @returns {boolean} */
export function isStrictSemver(value) {
  return typeof value === 'string' && STRICT_SEMVER.test(value);
}

const isDirectRun =
  process.argv[1] !== undefined && new URL(process.argv[1], 'file:').href === import.meta.url;

if (isDirectRun) {
  const value = process.argv[2] ?? '';
  if (!isStrictSemver(value)) {
    console.error(`'${value}' is not strict SemVer (expected <major>.<minor>.<patch>[-prerelease])`);
    process.exitCode = 1;
  }
}
