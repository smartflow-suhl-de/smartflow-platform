import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

/**
 * The template audit gate is only worth its CI slot if its "green" cannot be
 * produced by accident. The review found the shape that could: an `npm audit`
 * JSON the script cannot read left `found` empty, every baseline row then looked
 * resolved, and the job passed while checking nothing. These cases feed recorded
 * reports to the script, so they need no registry and no network.
 */
const script = new URL('../../../.github/scripts/template-audit.mjs', import.meta.url);

const advisory = (id: string, overrides: Record<string, unknown> = {}) => ({
  source: 1,
  name: 'astro',
  dependency: 'astro',
  title: `Advisory ${id}`,
  url: `https://github.com/advisories/${id}`,
  severity: 'high',
  range: '<6.0.0',
  ...overrides,
});

const report = (vulnerabilities: Record<string, unknown>, total: number) => ({
  auditReportVersion: 2,
  vulnerabilities,
  metadata: { vulnerabilities: { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total } },
});

function run(
  recorded: unknown,
  baseline: unknown,
): { code: number; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), 'template-audit-'));
  const reportPath = join(dir, 'report.json');
  const baselinePath = join(dir, 'baseline.json');
  writeFileSync(reportPath, JSON.stringify(recorded));
  writeFileSync(baselinePath, JSON.stringify(baseline));
  const result = spawnSync(process.execPath, [script.pathname], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SF_TEMPLATE_AUDIT_REPORT: reportPath,
      SF_TEMPLATE_AUDIT_BASELINE: baselinePath,
    },
  });
  return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr };
}

const knownRow = (id: string) => ({
  id,
  package: 'astro',
  severity: 'high',
  title: `Advisory ${id}`,
  reason: 'Astro 5.x; the fix is the major upgrade, tracked as its own issue.',
});

test('a report the script cannot read never passes as green', () => {
  // The exact drift the review described: entries exist, but nothing yields an
  // advisory id. Silence here would switch the gate off without a sound.
  const drifted = report(
    { astro: { name: 'astro', severity: 'high', via: [{ title: 'moved shape' }] } },
    1,
  );
  const result = run(drifted, { advisories: [knownRow('GHSA-1111-2222-3333')] });
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /no advisory could be read/);
  assert.match(result.stderr, /the gate is off/);
});

test('a parsed report with vulnerabilities is not mistaken for a clean one', () => {
  // Same failure one step later: the count says something is there, the parser
  // found nothing. Exit 2, not "0 advisories".
  const empty = report({}, 5);
  const result = run(empty, { advisories: [] });
  assert.equal(result.code, 2, result.stderr);
  assert.match(result.stderr, /counts 5 affected package\(s\) but no advisory/);
});

test('a chain entry without an advisory of its own is not format drift', () => {
  // `via: ['esbuild']` is normal: esbuild is a link in the chain, astro carries
  // the advisory. This must stay a pass, or every correct report would fail.
  const chained = report(
    {
      astro: { name: 'astro', severity: 'high', via: [advisory('GHSA-1111-2222-3333')] },
      esbuild: { name: 'esbuild', severity: 'high', via: ['astro'] },
    },
    2,
  );
  const result = run(chained, { advisories: [knownRow('GHSA-1111-2222-3333')] });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /1 known advisory, none new/);
});

test('a baseline row without a reason is rejected', () => {
  // The reason is what separates a decision from a suppression; the docs and
  // this script both promise each entry carries one.
  const recorded = report(
    { astro: { name: 'astro', severity: 'high', via: [advisory('GHSA-1111-2222-3333')] } },
    1,
  );
  const { reason, ...withoutReason } = knownRow('GHSA-1111-2222-3333');
  void reason;
  const result = run(recorded, { advisories: [withoutReason] });
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /without a reason/);
});

test('a baseline row that no longer matches the report is rejected', () => {
  // A severity upgrade is the interesting case: the row would otherwise keep
  // describing a state that changed, and nobody would look at it again.
  const recorded = report(
    {
      astro: {
        name: 'astro',
        severity: 'high',
        via: [advisory('GHSA-1111-2222-3333', { severity: 'critical' })],
      },
    },
    1,
  );
  const result = run(recorded, { advisories: [knownRow('GHSA-1111-2222-3333')] });
  assert.equal(result.code, 1, result.stderr);
  assert.match(result.stderr, /no longer match the report/);
  assert.match(result.stderr, /severity is "critical", baseline says "high"/);
});

test('a new advisory still fails, and a resolved one is reported for removal', () => {
  const recorded = report(
    {
      astro: {
        name: 'astro',
        severity: 'high',
        via: [advisory('GHSA-1111-2222-3333'), advisory('GHSA-4444-5555-6666', { title: 'Fresh' })],
      },
    },
    1,
  );
  const fresh = run(recorded, { advisories: [knownRow('GHSA-1111-2222-3333')] });
  assert.equal(fresh.code, 1, fresh.stderr);
  assert.match(fresh.stderr, /1 new advisory/);
  assert.match(fresh.stderr, /GHSA-4444-5555-6666/);

  const resolved = run(report({}, 0), {
    advisories: [knownRow('GHSA-1111-2222-3333')],
  });
  assert.equal(resolved.code, 0, resolved.stderr);
  assert.match(resolved.stdout, /resolved GHSA-1111-2222-3333/);
});
