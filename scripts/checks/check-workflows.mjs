/// <reference types="node" />
/** Enforces immutable SHA pins for every external GitHub Actions `uses:` reference. */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

/** @param {string} text @param {string} [name] @returns {string[]} */
export function checkWorkflowText(text, name = 'workflow') {
  const findings = [];
  for (const [index, line] of text.split('\n').entries()) {
    const match = /^\s*(?:-\s*)?uses:\s*['"]?([^\s'"#]+)/.exec(line);
    if (!match) continue;
    const target = match[1];
    if (target.startsWith('./') || target.startsWith('docker://')) continue;
    if (!/@[0-9a-f]{40}$/.test(target)) {
      findings.push(`${name}:${index + 1}: action "${target}" is not pinned to a full commit SHA`);
    }
  }
  return findings;
}

export function checkWorkflows(root = ROOT) {
  const dir = join(root, '.github', 'workflows');
  const findings = [];
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    findings.push(...checkWorkflowText(readFileSync(join(dir, file), 'utf8'), file));
  }
  return findings;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = checkWorkflows();
  if (findings.length > 0) {
    for (const finding of findings) console.error(finding);
    process.exitCode = 1;
  } else {
    console.log('Workflow action pins: all external actions use full commit SHAs.');
  }
}
