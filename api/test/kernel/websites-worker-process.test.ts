import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

/**
 * The crash the worker had is a process-level fact: an unhandled rejection in a
 * timer or an exit handler ends Node with exit code 1. It cannot be asserted from
 * inside the same process, so this runs the real API build in a child and looks at
 * its exit code.
 *
 * The probe creates two tenants, suspends one of them, queues a build in the other
 * and then waits. Delivery is switched on and off: the port scan runs from the
 * same callbacks, so the crash was reachable with `SF_SITES_ENABLED=0` too.
 */
const probe = fileURLToPath(new URL('../probes/suspended-tenant.mjs', import.meta.url));
const apiRoot = fileURLToPath(new URL('../..', import.meta.url));

function runProbe(env: Record<string, string>): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', probe], {
      cwd: apiRoot,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      out += chunk.toString();
    });
    const killer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, out });
    });
  });
}

for (const delivery of ['1', '0']) {
  test(`a suspended tenant does not end the process (SF_SITES_ENABLED=${delivery})`, async () => {
    const { code, out } = await runProbe({ SF_SITES_ENABLED: delivery, SF_BUILD_WORKER: '1' });
    assert.equal(code, 0, out.slice(-2_000));
    // The probe only prints this after the worker loop has run several times.
    assert.match(out, /probe: alive/, out.slice(-2_000));
  });
}
