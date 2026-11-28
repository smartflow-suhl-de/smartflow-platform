/**
 * Builds the API in-process, suspends one tenant that owns a queued build, and
 * keeps a healthy tenant next to it. Then it waits long enough for the worker to
 * walk the tenant list several times.
 *
 * Exits 0 only when the process is still alive at the end. Before the fix the
 * scan opened the suspended database, `tenantDb` threw, the rejection left
 * `drain` unhandled and Node ended with exit code 1 - in the pending check, in the
 * timer, and in the child's `close` callback.
 *
 * The template is a stub with only `node_modules/astro`, so the worker counts as
 * ready and really scans, while no build is ever spawned: the queued build belongs
 * to the suspended tenant and must stay untouched.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../src/kernel/app.ts';
import { loadConfig } from '../../src/kernel/config.ts';
import { newId } from '../../src/kernel/ids.ts';

const stub = mkdtempSync(join(tmpdir(), 'sf-template-'));
mkdirSync(join(stub, 'node_modules', 'astro'), { recursive: true });
writeFileSync(
  join(stub, 'node_modules', 'astro', 'package.json'),
  JSON.stringify({ name: 'astro', version: '0.0.0-probe' }),
);
process.env.SF_SITE_TEMPLATE = stub;

const dataDir = mkdtempSync(join(tmpdir(), 'sf-probe-'));
mkdirSync(dataDir, { recursive: true });
const config = loadConfig({
  NODE_ENV: 'test',
  SF_DATA_DIR: dataDir,
  SF_PUBLIC_URL: 'http://127.0.0.1:5273',
  SF_RATE_LIMIT_ENABLED: '0',
  SF_LOG_LEVEL: 'silent',
});
const { app, db, tenantDb } = await buildApp({ config });

const now = new Date().toISOString();
for (const id of ['ten_alpha', 'ten_beta']) {
  db.prepare(
    `insert into tenants (id, name, slug, status, created_at, updated_at)
     values (?, ?, ?, ?, ?, ?)`,
  ).run(id, id, id, 'active', now, now);
}

// The queued build belongs to the suspended tenant: it must never run, and
// looking for it must not throw.
const database = tenantDb('ten_beta');
const siteId = newId('site');
const buildId = newId('bld');
database
  .prepare(
    `insert into web_sites (id, client_id, name, slug, status, astro_version, repo, branch,
       deploy_target, domain, created_by, created_at, updated_at)
     values (?, null, 'Beta', 'beta', 'draft', '4.16.0', null, null, 'tailscale', null,
       'probe', ?, ?)`,
  )
  .run(siteId, now, now);
database
  .prepare(
    `insert into web_builds (id, site_id, design_spec_id, trigger, status, created_at)
     values (?, ?, null, 'manual', 'queued', ?)`,
  )
  .run(buildId, siteId, now);

// Suspend only now: the row has to be written while the database is open, which
// is exactly the state the API is in when a tenant is suspended during a build.
db.prepare("update tenants set status = 'suspended', updated_at = ? where id = ?").run(
  now,
  'ten_beta',
);

// Death by unhandled rejection is an *earlier* event than the check below: it
// ends the process and the exit code says so. A surviving process is proof that
// the lookup that throws for a suspended tenant never escaped the worker loop.
await new Promise((resolve) => setTimeout(resolve, 4_000));
const left = database.prepare('select status from web_builds where id = ?').get(buildId);
console.log(`probe: alive (build ${left.status})`);
await app.close();
