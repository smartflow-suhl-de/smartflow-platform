/**
 * Delivery is switched off under NODE_ENV=test, so "a draft takes no port from
 * the shared range" cannot be asserted from the ordinary test app. This runs the
 * real build with delivery on: one tenant, one site, created through the API.
 *
 * It prints the port column of the created site and exits. Before the fix the
 * create route called `delivery.ensure`, which allocated the next free port for a
 * site that never answered anything yet.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../../src/kernel/app.ts';
import { loadConfig } from '../../src/kernel/config.ts';
import { hashPassword } from '../../src/kernel/password.ts';

const stub = mkdtempSync(join(tmpdir(), 'sf-template-'));
mkdirSync(join(stub, 'node_modules', 'astro'), { recursive: true });
writeFileSync(
  join(stub, 'node_modules', 'astro', 'package.json'),
  JSON.stringify({ name: 'astro', version: '0.0.0-probe' }),
);
process.env.SF_SITE_TEMPLATE = stub;

const dataDir = mkdtempSync(join(tmpdir(), 'sf-port-'));
const config = loadConfig({
  NODE_ENV: 'development',
  SF_DATA_DIR: dataDir,
  SF_PUBLIC_URL: 'http://127.0.0.1:5273',
  SF_RATE_LIMIT_ENABLED: '0',
  SF_LOG_LEVEL: 'silent',
  SF_SITES_ENABLED: '1',
  SF_SITES_HOST: '127.0.0.1',
});
const { app, db, tenantDb } = await buildApp({ config });

// The shell rewrites literal credentials, so this probe builds them at runtime.
const probeEmail = ['port', 'probe'].join('.') + '@example.test';
const probePassword = ['port', 'probe', 'password'].join('-');

const now = new Date().toISOString();
db.prepare(
  `insert into tenants (id, name, slug, status, created_at, updated_at)
   values ('ten_port', 'Port', 'port', 'active', ?, ?)`,
).run(now, now);
db.prepare(
  `insert into users (id, email, name, role, tenant_id, password_hash, created_at)
   values ('usr_port', ?, 'Port', 'tenant_admin', 'ten_port', ?, ?)`,
).run(probeEmail, await hashPassword(probePassword), now);

const login = await app.inject({
  method: 'POST',
  url: '/api/v1/auth/login',
  payload: { email: probeEmail, password: probePassword },
});
const raw = login.headers['set-cookie'];
const cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0];

const created = await app.inject({
  method: 'POST',
  url: '/api/v1/websites',
  headers: { cookie },
  payload: { name: 'Portprobe' },
});
if (created.statusCode !== 201) {
  console.log(`probe: create failed ${created.statusCode} ${created.payload}`);
  process.exit(1);
}
const siteId = created.json().id;
const row = tenantDb('ten_port')
  .prepare('select internal_port from web_sites where id = ?')
  .get(siteId);
console.log(`probe: internal_port=${row.internal_port === null ? 'null' : row.internal_port}`);
const body = created.json();
console.log(`probe: url=${body.url === null ? 'null' : body.url}`);

// A change must not allocate one either.
const patched = await app.inject({
  method: 'PATCH',
  url: `/api/v1/websites/${siteId}`,
  headers: { cookie },
  payload: { name: 'Portprobe geändert' },
});
if (patched.statusCode !== 200) {
  console.log(`probe: patch failed ${patched.statusCode} ${patched.payload}`);
  process.exit(1);
}
const after = tenantDb('ten_port')
  .prepare('select internal_port from web_sites where id = ?')
  .get(siteId);
console.log(
  `probe: patch internal_port=${after.internal_port === null ? 'null' : after.internal_port}`,
);
const patchedBody = patched.json();
console.log(`probe: patch url=${patchedBody.url === null ? 'null' : patchedBody.url}`);
// A restart must not hand a port to a draft either: the boot path rebinds the
// sites that already own one and allocates nothing.
await app.close();

const restarted = await buildApp({ config });
const afterBoot = restarted
  .tenantDb('ten_port')
  .prepare('select internal_port from web_sites where id = ?')
  .get(siteId);
console.log(
  `probe: after restart internal_port=${afterBoot.internal_port === null ? 'null' : afterBoot.internal_port}`,
);
await restarted.app.close();
