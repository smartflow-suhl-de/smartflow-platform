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
import { createServer } from 'node:net';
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

// A free port for the healthy tenant's listener: the probe has to fetch the real
// delivery port, and a fixed one would collide with whatever else is running.
const deliveryPort = await new Promise((resolve) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});
process.env.SF_SITES_PORT_BASE = String(deliveryPort);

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
     values ('site_ok', null, 'Gesund', 'gesund', 'live', '4.16.0', null, null,
       'tailscale', null, 'probe', ?, ?)`,
  )
  .run(now, now);
// A site that already owns a port is what the restart rebinds: start() never
// allocates, so without the port there would be no listener to prove.
healthyDb
  .prepare('update web_sites set internal_port = ? where id = ?')
  .run(deliveryPort, 'site_ok');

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
const items = list.json().items ?? [];
console.log(`probe: sites=${JSON.stringify(items.map((site) => site.id))}`);
console.log(`probe: first=${items[0]?.id ?? 'none'}`);

// The healthy tenant is not only readable, it is served: the listener came back
// with the restart. A 404 on an unknown path proves the port answers at all -
// a refused connection would throw here, which is the failure the gate measured.
const delivery = await fetch(`http://127.0.0.1:${deliveryPort}/gibt-es-nicht`, {
  redirect: 'manual',
});
console.log(`probe: delivery=${delivery.status}`);

// The same build must not take the broken tenant's own routes down with it: it
// answers, with a 5xx where a 5xx belongs, instead of killing the process.
const toBroken = await app.inject({
  method: 'POST',
  url: '/api/v1/auth/tenant',
  headers: { cookie },
  payload: { tenantId: broken },
});
console.log(`probe: broken-switch=${toBroken.statusCode}`);
const brokenList = await app.inject({
  method: 'GET',
  url: '/api/v1/websites',
  headers: { cookie },
});
console.log(`probe: broken=${brokenList.statusCode}`);
console.log(`probe: broken-error=${brokenList.json().error?.code ?? 'none'}`);
await app.close();
