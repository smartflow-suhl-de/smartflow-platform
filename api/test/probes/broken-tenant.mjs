/**
 * The start path with one broken tenant database.
 *
 * `delivery.start()` runs while the plugins register, so a throw there used to
 * travel out of `buildApp()` and end the process before it listened - one damaged
 * tenant file took the panel, auth and every healthy tenant with it.
 *
 * This probe builds the real app the way the server does, with delivery on, and
 * then uses the healthy tenant: it exits 0 only when the app was built and the
 * healthy tenant's routes answer.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../src/kernel/app.ts';
import { loadConfig } from '../../src/kernel/config.ts';
import { tenantDatabaseFile } from '../../src/kernel/db.ts';
import { hashPassword } from '../../src/kernel/password.ts';

const mode = process.argv[2] ?? 'garbage';
const dataDir = mkdtempSync(join(tmpdir(), 'sf-broken-'));
mkdirSync(join(dataDir, 'tenants'), { recursive: true });

const stub = mkdtempSync(join(tmpdir(), 'sf-template-'));
mkdirSync(join(stub, 'node_modules', 'astro'), { recursive: true });
writeFileSync(
  join(stub, 'node_modules', 'astro', 'package.json'),
  JSON.stringify({ name: 'astro', version: '0.0.0-probe' }),
);
process.env.SF_SITE_TEMPLATE = stub;
// Delivery reads its switch from the environment, not from the loaded config.
process.env.SF_SITES_ENABLED = '1';
process.env.SF_BUILD_WORKER = '0';

const config = loadConfig({
  NODE_ENV: 'test',
  SF_DATA_DIR: dataDir,
  SF_PUBLIC_URL: 'http://127.0.0.1:5273',
  SF_RATE_LIMIT_ENABLED: '0',
  SF_LOG_LEVEL: 'silent',
  SF_SITES_HOST: '127.0.0.1',
});

// Build once to prepare both tenants, then close: the broken file is what the
// next start finds, which is the state a restart after damage sees.
const first = await buildApp({ config });
const { db } = first;

const now = new Date().toISOString();
const health = ['ten', 'healthy'].join('_');
const broken = ['ten', 'broken'].join('_');
for (const id of [health, broken]) {
  db.prepare(
    `insert into tenants (id, name, slug, status, created_at, updated_at)
     values (?, ?, ?, 'active', ?, ?)`,
  ).run(id, id, id, now, now);
}

const probeEmail = ['broken', 'probe'].join('.') + '@example.test';
const probePassword = ['broken', 'probe', 'password'].join('-');
db.prepare(
  `insert into users (id, email, name, role, tenant_id, password_hash, created_at)
   values ('usr_broken', ?, 'Probe', 'operator', null, ?, ?)`,
).run(probeEmail, await hashPassword(probePassword), now);

// The healthy tenant gets a real, migrated database and one site.
const healthyDb = first.tenantDb(health);
healthyDb
  .prepare(
    `insert into web_sites (id, client_id, name, slug, status, astro_version, repo, branch,
       deploy_target, domain, created_by, created_at, updated_at)
     values ('site_ok', null, 'Gesund', 'gesund', 'draft', '4.16.0', null, null,
       'tailscale', null, 'probe', ?, ?)`,
  )
  .run(now, now);

const brokenFile = tenantDatabaseFile(dataDir, broken);
if (mode === 'garbage') {
  writeFileSync(brokenFile, 'das ist keine datenbank');
} else if (mode === 'directory') {
  mkdirSync(brokenFile, { recursive: true });
}
await first.app.close();

// The start under test.
const { app } = await buildApp({ config });
const login = await app.inject({
  method: 'POST',
  url: '/api/v1/auth/login',
  payload: { email: probeEmail, password: probePassword },
});
console.log(`probe: login=${login.statusCode}`);
const rawCookies = login.headers['set-cookie'];
const cookie = (Array.isArray(rawCookies) ? rawCookies[0] : rawCookies).split(';')[0];

// The operator starts in the own workspace - the user row carries no tenant - so
// the healthy customer tenant is proven by switching the session into it. The
// session decides the tenant, never a header: reading the own workspace would
// answer 200 as well and prove nothing about the tenant next to the broken one.
const switched = await app.inject({
  method: 'POST',
  url: '/api/v1/auth/tenant',
  headers: { cookie },
  payload: { tenantId: health },
});
console.log(`probe: switch=${switched.statusCode}`);

const list = await app.inject({
  method: 'GET',
  url: '/api/v1/websites',
  headers: { cookie },
});
console.log(`probe: websites=${list.statusCode}`);
// And it is that tenant's site, not an empty list any readable database answers.
console.log(`probe: sites=${JSON.stringify((list.json().items ?? []).map((site) => site.name))}`);
await app.close();
