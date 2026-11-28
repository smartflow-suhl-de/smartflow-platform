import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

/**
 * Delivery is off under `NODE_ENV=test`, so the three things that decide whether
 * a listener exists at all — the boot path, a `deploy_target` change, and port
 * allocation — can only be asserted by booting the real app with delivery on.
 *
 * The probe writes to a port of its own range, so the tests do not fight over one.
 */
const apiRoot = fileURLToPath(new URL('../..', import.meta.url));
const probe = (name: string): string =>
  fileURLToPath(new URL(`../probes/${name}`, import.meta.url));

async function freePortBase(after: number): Promise<number> {
  for (let base = after; base < after + 200; base += 10) {
    const free = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.once('listening', () => server.close(() => resolve(true)));
      server.listen(base, '127.0.0.1');
    });
    if (free) return base;
  }
  throw new Error('no free port range');
}

function run(
  script: string,
  env: Record<string, string>,
): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', script], {
      cwd: apiRoot,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffer = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
    });
    const killer = setTimeout(() => child.kill('SIGKILL'), 90_000);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, out: buffer });
    });
  });
}

test('a target change moves the listener instead of only the column', async () => {
  const base = await freePortBase(8821);
  const { code, out } = await run(probe('target-switch.mjs'), {
    SF_SITES_PORT_BASE: String(base),
  });
  assert.equal(code, 0, out.slice(-2_000));
  assert.match(out, /probe: boot=200:switch/, out.slice(-2_000));
  // `tailscale -> static`: the preview must stop answering, not only lose its URL.
  assert.match(out, /probe: to_static_url=null/, out.slice(-2_000));
  assert.match(out, /probe: to_static_listener=refused/, out.slice(-2_000));
  // `static -> tailscale`: the listener comes back on the port it kept.
  assert.match(out, /probe: to_tailnet_listener=200:switch/, out.slice(-2_000));
});

test('a restart hands no port to a draft and a create allocates none', async () => {
  const base = await freePortBase(8841);
  const { code, out } = await run(probe('port-budget.mjs'), {
    SF_SITES_PORT_BASE: String(base),
  });
  assert.equal(code, 0, out.slice(-2_000));
  assert.match(out, /probe: internal_port=null/, out.slice(-2_000));
  assert.match(out, /probe: patch internal_port=null/, out.slice(-2_000));
  assert.match(out, /probe: after restart internal_port=null/, out.slice(-2_000));
});
