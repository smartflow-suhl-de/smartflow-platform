#!/usr/bin/env node
/**
 * Audits the site template's dependency tree and fails on anything it cannot
 * account for.
 *
 * The template installs from its own lockfile, so its tree never appears in the
 * root `npm audit`. It carries known debt: the Astro version in use is affected
 * by several advisories, and every one of them is closed by the same breaking
 * major upgrade, tracked as its own issue. A gate that simply ran `npm audit`
 * would be red from the first day and everyone would learn to ignore it — so the
 * known advisories live in `template-audit-baseline.json`, each with a reason,
 * and this script compares the two.
 *
 * Three outcomes matter, and only one of them is "pass":
 *   - a new advisory                     -> exit 1
 *   - a baseline row that no longer
 *     matches or has no reason           -> exit 1
 *   - the audit could not be understood  -> exit 2
 *
 * Exit 2 is the important one: a changed `npm audit` JSON shape would make every
 * baseline row look "resolved" and the gate silently disappear. Any report that
 * claims vulnerabilities while this script can parse none of them ends there.
 *
 * How to update the baseline: docs/deployment.md, section "Template-Audit".
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const template = join(root, 'templates', 'astro-site');
// Two overrides exist for the test that checks this script's verdicts without
// reaching the registry: a recorded report to re-evaluate, and a baseline file.
const baselineFile = process.env.SF_TEMPLATE_AUDIT_BASELINE
  ? resolve(process.env.SF_TEMPLATE_AUDIT_BASELINE)
  : join(root, '.github', 'template-audit-baseline.json');
const reportFile = process.env.SF_TEMPLATE_AUDIT_REPORT
  ? resolve(process.env.SF_TEMPLATE_AUDIT_REPORT)
  : null;

/** `npm audit` counts affected packages here, not advisories. */
const reportTotal = (report) =>
  Object.values(report.metadata?.vulnerabilities ?? {}).reduce(
    (sum, count) => sum + (typeof count === 'number' ? count : 0),
    0,
  );

const baseline = JSON.parse(readFileSync(baselineFile, 'utf8'));
const known = new Map();
const baselineProblems = [];
for (const entry of baseline.advisories ?? []) {
  if (typeof entry.reason !== 'string' || entry.reason.trim() === '') {
    baselineProblems.push(`${entry.id ?? '(no id)'} has no reason`);
    continue;
  }
  known.set(entry.id, entry);
}

let rawOutput;
if (reportFile !== null) {
  try {
    rawOutput = readFileSync(reportFile, 'utf8');
  } catch (error) {
    console.error(`template-audit: cannot read ${reportFile}: ${error.message}`);
    process.exit(2);
  }
} else {
  const audit = spawnSync('npm', ['audit', '--omit=dev', '--json'], {
    cwd: template,
    encoding: 'utf8',
    // `npm audit` exits non-zero as soon as it finds anything; the JSON is the
    // input here, the verdict is this script's job.
    shell: process.platform === 'win32',
  });
  rawOutput = audit.stdout ?? '';
}

let report;
try {
  report = JSON.parse(rawOutput);
} catch {
  console.error('template-audit: npm audit did not return JSON');
  console.error(rawOutput.slice(-2_000));
  process.exit(2);
}

if (report.error) {
  // A registry failure must never look like a clean tree.
  console.error(`template-audit: ${report.error.summary ?? 'audit failed'}`);
  process.exit(2);
}

const found = new Map();
/** `via` entries without an advisory of their own: the vulnerable package is a
 *  link in a chain, and its parent carries the advisory. Expected, not a gap. */
const chainOnly = [];
/** `via` objects this script could not read at all. This is the format drift. */
const unreadable = [];

for (const [name, entry] of Object.entries(report.vulnerabilities ?? {})) {
  for (const via of entry.via ?? []) {
    if (typeof via === 'string') {
      chainOnly.push(`${name} via ${via}`);
      continue;
    }
    if (typeof via !== 'object' || via === null) {
      unreadable.push(`${name}: ${JSON.stringify(via)}`);
      continue;
    }
    // Newer npm versions put a numeric id in `source` and keep the GHSA id in
    // `url`; if `url` ever changes shape, `source` is the fallback so an advisory
    // is never silently dropped.
    const id =
      /GHSA-[a-z0-9-]+/i.exec(via.url ?? '')?.[0] ??
      (via.source === undefined ? undefined : `source:${via.source}`);
    if (!id) {
      unreadable.push(`${name}: ${via.title ?? JSON.stringify(via)}`);
      continue;
    }
    found.set(id, {
      id,
      package: via.name ?? name,
      severity: via.severity ?? 'unknown',
      title: via.title ?? '',
    });
  }
}

const total = reportTotal(report);

for (const line of unreadable) {
  console.error(`template-audit: could not read an advisory entry — ${line}`);
}
if (chainOnly.length > 0) {
  console.log(
    `template-audit: ${chainOnly.length} transitive chain entries (no advisory of their own)`,
  );
}

// The gate itself must not be able to vanish: a report that counts affected
// packages while nothing parses means the JSON shape moved under this script.
if (found.size === 0 && (total > 0 || unreadable.length > 0)) {
  console.error('');
  console.error(
    `template-audit: the report counts ${total} affected package(s) but no advisory could be read`,
  );
  console.error('The npm audit JSON shape probably changed. Fix this script before trusting it.');
  console.error('Until then the gate is off, and that must not pass as green.');
  process.exit(2);
}

/** Strip a leading `source:<id>` back to its bare form for baseline comparison. */
const bare = (id) => id.replace(/^source:/, '');

const fresh = [...found.keys()].filter((id) => !known.has(id) && !known.has(bare(id))).sort();
const resolved = [...known.keys()].filter((id) => !found.has(id)).sort();
const mismatched = [];

for (const id of [...found.keys()].sort()) {
  const record = known.get(id) ?? known.get(bare(id));
  if (!record) continue;
  for (const field of ['package', 'severity', 'title']) {
    if (record[field] !== undefined && record[field] !== found.get(id)[field]) {
      mismatched.push(
        `${id}: ${field} is "${found.get(id)[field]}", baseline says "${record[field]}"`,
      );
    }
  }
}

for (const id of [...known.keys()].filter((key) => found.has(key) || found.has(`source:${key}`))) {
  const record = found.get(id) ?? found.get(`source:${id}`);
  console.log(`known    ${id} (${record.package}, ${record.severity}): ${record.title}`);
}
for (const id of resolved) {
  console.log(`resolved ${id} — remove it from template-audit-baseline.json`);
}

const fail = (lines, hint) => {
  console.error('');
  for (const line of lines) console.error(`  ${line}`);
  if (hint) {
    console.error('');
    for (const line of hint) console.error(line);
  }
  console.error('');
  console.error('How to update the baseline: docs/deployment.md, section "Template-Audit".');
  process.exit(1);
};

if (baselineProblems.length > 0) {
  console.error('');
  console.error(`template-audit: ${baselineProblems.length} baseline row(s) without a reason`);
  fail(baselineProblems, [
    'Every entry needs a `reason`: the baseline records a decision, not a suppression.',
  ]);
}

if (fresh.length > 0) {
  console.error('');
  console.error(`template-audit: ${fresh.length} new advisor${fresh.length === 1 ? 'y' : 'ies'}`);
  fail(
    fresh.map((id) => {
      const record = found.get(id);
      return `new ${id} (${record.package}, ${record.severity}): ${record.title}`;
    }),
    [
      'Fix the dependency, or record the advisory in .github/template-audit-baseline.json',
      'with a reason in the same commit.',
    ],
  );
}

if (mismatched.length > 0) {
  console.error('');
  console.error(`template-audit: ${mismatched.length} baseline row(s) no longer match the report`);
  fail(mismatched, [
    'The baseline describes the report; update the row so it keeps describing it.',
  ]);
}

if (found.size === 0) {
  console.log('template-audit: no advisories at all');
} else {
  console.log(
    `template-audit: ${found.size} known advisor${found.size === 1 ? 'y' : 'ies'}, none new`,
  );
}
