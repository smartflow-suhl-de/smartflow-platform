#!/usr/bin/env node
/**
 * Audits the site template's dependency tree and fails only on *new* advisories.
 *
 * The template installs from its own lockfile, so its tree never appears in the
 * root `npm audit`. It carries known debt: the Astro version in use is affected
 * by several advisories, and the fix is a breaking major upgrade tracked as its
 * own issue. A gate that simply ran `npm audit` would be red from the first day
 * and everyone would learn to ignore it — so the known advisories are recorded
 * in `template-audit-baseline.json` and anything outside that list fails the job.
 *
 * The baseline is a decision log, not a suppression list: an entry that is no
 * longer reported is printed so it can be removed. See
 * `docs/deployment.md` ("Template-Audit") for how to update it.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const template = join(root, 'templates', 'astro-site');
const baselineFile = join(root, '.github', 'template-audit-baseline.json');

const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
const known = new Set(baseline.advisories.map((entry) => entry.id));

const audit = spawnSync('npm', ['audit', '--omit=dev', '--json'], {
  cwd: template,
  encoding: 'utf8',
  // `npm audit` exits non-zero as soon as it finds anything; the JSON is the
  // input here, the verdict is this script's job.
  shell: process.platform === 'win32',
});

let report;
try {
  report = JSON.parse(audit.stdout ?? '');
} catch {
  console.error('template-audit: npm audit did not return JSON');
  console.error(audit.stdout?.slice(-2_000) ?? '');
  console.error(audit.stderr?.slice(-2_000) ?? '');
  process.exit(2);
}

if (report.error) {
  // A registry failure must never look like a clean tree.
  console.error(`template-audit: ${report.error.summary ?? 'audit failed'}`);
  process.exit(2);
}

const found = new Map();
for (const [name, entry] of Object.entries(report.vulnerabilities ?? {})) {
  for (const via of entry.via ?? []) {
    if (typeof via !== 'object' || via === null) continue;
    const id = /GHSA-[a-z0-9-]+/i.exec(via.url ?? '')?.[0];
    if (!id) continue;
    const packageName = via.name ?? name;
    found.set(id, `${id} (${packageName}, ${via.severity ?? 'unknown'}): ${via.title ?? ''}`);
  }
}

const fresh = [...found.keys()].filter((id) => !known.has(id)).sort();
const gone = [...known].filter((id) => !found.has(id)).sort();

for (const id of [...known].filter((id) => found.has(id)).sort()) {
  console.log(`known    ${found.get(id)}`);
}
for (const id of gone) {
  console.log(`resolved ${id} — remove it from template-audit-baseline.json`);
}

if (fresh.length > 0) {
  console.error('');
  console.error(`template-audit: ${fresh.length} new advisor${fresh.length === 1 ? 'y' : 'ies'}`);
  for (const id of fresh) console.error(`  new ${found.get(id)}`);
  console.error('');
  console.error('Fix the dependency, or record the advisory in');
  console.error('.github/template-audit-baseline.json with a reason in the same commit.');
  console.error('How to update the baseline: docs/deployment.md, section "Template-Audit".');
  process.exit(1);
}

console.log(
  `template-audit: ${found.size} known advisor${found.size === 1 ? 'y' : 'ies'}, none new`,
);
