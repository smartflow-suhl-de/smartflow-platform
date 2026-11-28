import assert from 'node:assert/strict';
import test from 'node:test';
import { scanActiveTenants } from '../../src/plugins/websites/build-worker.ts';
import type { Db } from '../../src/kernel/db.ts';

/**
 * The build worker and the port allocator loop over every tenant database in the
 * platform. Since the own workspace joined `ctx.tenants()`, a suspended tenant is
 * part of that list, and opening its database throws `tenant_suspended`.
 *
 * Before the fix that throw left `drain()` as an unhandled rejection - at the
 * pending check outside the `try`, and on every `void drain()` - which ends the
 * Node process. `scanActiveTenants` is that loop, extracted so the failure mode is
 * provable without spawning a real `astro build`.
 */
const quietLog = {
  errors: [] as unknown[],
  error(bindings: Record<string, unknown>, message: string): void {
    this.errors.push({ bindings, message });
  },
};

function reset(): typeof quietLog {
  quietLog.errors = [];
  return quietLog;
}

test('a suspended tenant is skipped instead of breaking the scan', () => {
  const opened: string[] = [];
  const log = reset();
  const tenants = [
    { id: 'ten_suspended', status: 'suspended' },
    { id: 'ten_active', status: 'active' },
  ];
  const found = scanActiveTenants(
    tenants,
    (id) => {
      opened.push(id);
      return {} as Db;
    },
    () => 'build',
    log,
  );
  assert.equal(found, 'build');
  // The suspended database is never opened, so it cannot throw in the first place.
  assert.deepEqual(opened, ['ten_active']);
  assert.equal(log.errors.length, 0);
});

test('a database that still refuses to open is logged and the scan continues', () => {
  const log = reset();
  const tenants = [
    { id: 'ten_broken', status: 'active' },
    { id: 'ten_healthy', status: 'active' },
  ];
  const found = scanActiveTenants(
    tenants,
    (id) => {
      if (id === 'ten_broken') throw new Error('tenant_suspended');
      return {} as Db;
    },
    (tenantId) => (tenantId === 'ten_healthy' ? 'job' : null),
    log,
  );
  // Before the fix this throw escaped the loop and became an unhandled rejection.
  assert.equal(found, 'job');
  assert.equal(log.errors.length, 1);
});

test('a scan over nothing but suspended tenants finds nothing and stays quiet', () => {
  const log = reset();
  const found = scanActiveTenants(
    [
      { id: 'ten_a', status: 'suspended' },
      { id: 'ten_b', status: 'archived' },
    ],
    () => {
      throw new Error('must not be opened');
    },
    () => ({ id: 'never' }) as unknown as null,
    log,
  );
  assert.equal(found, null);
  assert.equal(log.errors.length, 0);
});
