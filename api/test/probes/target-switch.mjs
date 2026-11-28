/**
 * A `deploy_target` change has to move the listener, not only a column.
 *
 * The PATCH route used to write `deploy_target` and return, so `tailscale →
 * static` kept serving the preview over the tailnet and `static → tailscale`
 * handed out a tailnet address while the port still listened on loopback. This
 * probe boots the real app with delivery on, gives one site a port and a
 * released build, and watches the port itself: served, refused, served again.
 *
 * The port is read from `SF_SITES_PORT_BASE`, which the caller sets to a range
 * that is free on this machine.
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

const dataDir = mkdtempSync(join(tmpdir(), 'sf-switch-'));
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

const probeEmail = ['switch', 'probe'].join('.') + '@example.test';
const probePassword = ['switch', 'probe', 'password'].join('-');
const now = new Date().toISOString();
db.prepare(
  `insert into tenants (id, name, slug, status, created_at, updated_at)
   values ('ten_switch', 'Switch', 'switch', 'active', ?, ?)`,
).run(now, now);
db.prepare(
  `insert into users (id, email, name, role, tenant_id, password_hash, created_at)
   values ('usr_switch', ?, 'Switch', 'tenant_admin', 'ten_switch', ?, ?)`,
).run(probeEmail, await hashPassword(probePassword), now);

const login = await app.inject({
  method: 'POST',
  url: '/api/v1/auth/login',
  payload: { email: probeEmail, password: probePassword },
});
const raw = login.headers['set-cookie'];
const cookie = (Array.isArray(raw) ? raw[0] : raw).split(';')[0];

// A released site, made without running Astro: the artifact is what delivery
// reads, and the release is what decides which build a visitor sees.
const database = tenantDb('ten_switch');
await app.inject({
  method: 'POST',
  url: '/api/v1/websites',
  headers: { cookie },
  payload: { name: 'Switchprobe' },
});
const siteId = database.prepare('select id from web_sites').get().id;
const artifact = join(dataDir, 'builds', 'ten_switch', 'bld_switch', 'dist');
mkdirSync(artifact, { recursive: true });
writeFileSync(join(artifact, 'index.html'), '<h1>switch</h1>');
database
  .prepare(
    `insert into web_builds (id, site_id, trigger, status, created_at, finished_at)
     values ('bld_switch', ?, 'manual', 'ok', ?, ?)`,
  )
  .run(siteId, now, now);
database
  .prepare(
    `insert into web_build_artifacts (build_id, site_id, artifact_dir, files, bytes, hash, created_at)
     values ('bld_switch', ?, ?, 1, 14, 'hash', ?)`,
  )
  .run(siteId, artifact, now);
database
  .prepare(
    `insert into web_releases (id, site_id, build_id, version, published_by, published_at)
     values ('rel_switch', ?, 'bld_switch', 'v1', 'usr_switch', ?)`,
  )
  .run(siteId, now);
database
  .prepare("update web_sites set status = 'live', internal_port = 0 where id = ?")
  .run(siteId);

// The boot path is what binds, so the port is written first and the app started
// again: that is the code path a deploy takes.
const port = Number.parseInt(process.env.SF_SITES_PORT_BASE ?? '8811', 10);
database.prepare('update web_sites set internal_port = ? where id = ?').run(port, siteId);
await app.close();

const booted = await buildApp({ config });
const bootPort = booted
  .tenantDb('ten_switch')
  .prepare('select internal_port from web_sites')
  .get().internal_port;

const reachable = async () => {
  try {
    const response = await fetch(`http://127.0.0.1:${bootPort}/`, {
      signal: AbortSignal.timeout(2_000),
    });
    const body = await response.text();
    return `${response.status}:${body.includes('switch') ? 'switch' : 'other'}`;
  } catch {
    return 'refused';
  }
};

/** Gives the listener a moment to close or bind; `listen` is asynchronous. */
const poll = async (expected) => {
  let last = '';
  for (let index = 0; index < 40; index += 1) {
    last = await reachable();
    if (last === expected) return last;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return last;
};

console.log(`probe: boot=${await poll('200:switch')}`);

const toStatic = await booted.app.inject({
  method: 'PATCH',
  url: `/api/v1/websites/${siteId}`,
  headers: { cookie },
  payload: { deploy_target: 'static' },
});
console.log(`probe: to_static_http=${toStatic.statusCode}`);
console.log(`probe: to_static_url=${toStatic.json().url === null ? 'null' : 'set'}`);
console.log(`probe: to_static_listener=${await poll('refused')}`);

const toTailnet = await booted.app.inject({
  method: 'PATCH',
  url: `/api/v1/websites/${siteId}`,
  headers: { cookie },
  payload: { deploy_target: 'tailscale' },
});
console.log(`probe: to_tailnet_http=${toTailnet.statusCode}`);
console.log(`probe: to_tailnet_listener=${await poll('200:switch')}`);

await booted.app.close();
process.exit(0);
