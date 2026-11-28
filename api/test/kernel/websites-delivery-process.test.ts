import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

/**
 * The shared port range is a process-level fact: delivery is off under
 * `NODE_ENV=test`, so the ordinary test app never allocates a port and could not
 * show that creating a site allocates one.
 *
 * The probe runs the real build with delivery on, creates one site through the
 * API and prints what the site was given. Before the fix the create route called
 * `delivery.ensure`, which handed a draft the next free port out of a block of 20
 * that every tenant shares - so any employee could exhaust it for all tenants by
 * creating empty websites.
 *
 * One probe covers the create path and the PATCH path, because a change must not
 * allocate a port either.
 */
const probe = fileURLToPath(new URL('../probes/port-budget.mjs', import.meta.url));
const apiRoot = fileURLToPath(new URL('../..', import.meta.url));

test('creating and editing a site takes no port from the shared range', async () => {
  const { code, out } = await new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', probe], {
      cwd: apiRoot,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
    });
    const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (exit) => {
      clearTimeout(killer);
      resolve({ code: exit, out: buffer });
    });
  });

  assert.equal(code, 0, out.slice(-2_000));
  // The site exists and answers, but owns neither a port nor an address.
  assert.match(out, /probe: internal_port=null/, out.slice(-2_000));
  assert.match(out, /probe: url=null/, out.slice(-2_000));
  assert.match(out, /probe: patch internal_port=null/, out.slice(-2_000));
  assert.match(out, /probe: patch url=null/, out.slice(-2_000));
});
