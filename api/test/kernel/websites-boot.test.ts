import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

/**
 * A broken tenant database must not decide whether the platform starts.
 *
 * `delivery.start()` runs while the websites plugin registers, and `buildApp()`
 * is awaited by `serve-api.ts` before it listens. Before the fix an unreadable
 * tenant file threw from there, the process ended with `file is not a database`
 * or `SQLITE_CANTOPEN`, and with `restart: unless-stopped` that became a loop:
 * panel, auth and every healthy tenant went with it.
 *
 * Delivery is off under `NODE_ENV=test`, so this runs the real build in a child
 * with delivery on. The probe builds the app twice: once to prepare two tenants,
 * then again with one of their files damaged - exactly the state the server finds
 * on its next start.
 */
const probe = fileURLToPath(new URL('../probes/broken-tenant.mjs', import.meta.url));
const apiRoot = fileURLToPath(new URL('../..', import.meta.url));

function runProbe(mode: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', probe, mode], {
      cwd: apiRoot,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    const killer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, out });
    });
  });
}

// A file that is not a database, and a database file replaced by a directory:
// the two shapes the gate measured.
for (const mode of ['garbage', 'directory']) {
  test(`a broken tenant database does not stop the platform (${mode})`, async () => {
    const { code, out } = await runProbe(mode);
    assert.equal(code, 0, out.slice(-2_000));
    // The healthy tenant is usable, and it is *that* tenant: the operator signs
    // in, switches the session into the customer tenant, and sees the site that
    // lives in its database. Reading the own workspace would answer 200 as well
    // (with an empty list) and prove nothing about the tenant whose neighbour was
    // damaged.
    const tail = out.slice(-2_000);
    assert.match(out, /probe: login=200/, tail);
    assert.match(out, /probe: switch=200/, tail);
    assert.match(out, /probe: websites=200/, tail);
    assert.match(out, /probe: first=site_ok/, tail);
    // The listener for that tenant came back with the restart: an unknown path is
    // a 404, not a refused connection. This is what "still served" means - the
    // site port is the part a broken neighbour used to take down with it.
    assert.match(out, /probe: delivery=404/, tail);
    // And the broken tenant answers for itself instead of killing the process:
    // 500 where a 500 belongs, which also proves the switch took effect.
    assert.match(out, /probe: broken-switch=200/, tail);
    assert.match(out, /probe: broken=500/, tail);
    assert.match(out, /probe: broken-error=internal_error/, tail);
  });
}
