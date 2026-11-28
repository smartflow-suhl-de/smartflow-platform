import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ListResponse, Tenant } from '../../src/shared/contract.ts';
import { createTestApp } from './helpers.ts';
import { openDatabase } from '../../src/kernel/db.ts';

test('tenant list requires an operator session', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());

  const anonymous = await ctx.app.inject({ method: 'GET', url: '/api/v1/tenants' });
  assert.equal(anonymous.statusCode, 401);
  assert.equal((anonymous.json() as { error: { code: string } }).error.code, 'unauthorized');
});

test('create, list and read a tenant', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: { name: 'Alphabuild GmbH', slug: 'alphabuild' },
  });
  assert.equal(created.statusCode, 201);
  const tenant = created.json() as Tenant;
  assert.match(tenant.id, /^ten_[a-z0-9]+$/);
  assert.equal(tenant.name, 'Alphabuild GmbH');
  assert.equal(tenant.slug, 'alphabuild');
  assert.equal(tenant.status, 'active');
  assert.ok(!Number.isNaN(Date.parse(tenant.created_at)));

  const list = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/tenants',
    headers: { cookie },
  });
  assert.equal(list.statusCode, 200);
  const body = list.json() as ListResponse<Tenant>;
  assert.equal(body.total, 1);
  assert.equal(body.nextCursor, null);
  assert.deepEqual(body.items, [tenant]);

  const one = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
  });
  assert.equal(one.statusCode, 200);
  // The detail answer is the same tenant plus the operator-only repair marker.
  assert.deepEqual(one.json(), { ...tenant, profilePending: false });
});

test('the slug is derived from the name and stays unique', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const first = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: { name: 'Mueller Bakery & Sons' },
  });
  assert.equal(first.statusCode, 201);
  assert.equal((first.json() as Tenant).slug, 'mueller-bakery-sons');

  const duplicate = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: { name: 'Mueller Bakery & Sons' },
  });
  assert.equal(duplicate.statusCode, 409);
  const body = duplicate.json() as { error: { code: string; fields: Record<string, string> } };
  assert.equal(body.error.code, 'slug_taken');
  assert.ok(body.error.fields.slug);
});

test('a name that yields no valid slug asks for one', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: { name: '??' },
  });
  assert.equal(response.statusCode, 422);
  const fields = (response.json() as { error: { fields: Record<string, string> } }).error.fields;
  assert.ok(fields.slug, 'the slug error explains what to do');

  const tooShort = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: { name: 'A' },
  });
  assert.equal(tooShort.statusCode, 422);
  assert.ok((tooShort.json() as { error: { fields: { name?: string } } }).error.fields.name);
});

test('suspend and resume are idempotent and emit one event per change', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: { name: 'Northlight' },
  });
  const tenant = created.json() as Tenant;

  const suspended = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  assert.equal(suspended.statusCode, 200);
  assert.equal((suspended.json() as Tenant).status, 'suspended');

  const again = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  assert.equal(again.statusCode, 200);
  assert.equal((again.json() as Tenant).status, 'suspended');

  const resumed = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });
  assert.equal(resumed.statusCode, 200);
  assert.equal((resumed.json() as Tenant).status, 'active');

  const events = ctx.db
    // rowid as tiebreaker: two events can share the same millisecond, and
    // without it the order is whatever the index returns.
    .prepare("select name from events where name like 'tenant.%' order by created_at, rowid")
    .all() as { name: string }[];
  assert.deepEqual(
    events.map((event) => event.name),
    ['tenant.created', 'tenant.suspended', 'tenant.resumed'],
  );
});

test('stats count by status', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  for (const name of ['Eins', 'Zwei', 'Drei']) {
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name },
    });
  }

  const list = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/tenants',
    headers: { cookie },
  });
  const second = (list.json() as ListResponse<Tenant>).items[1] as Tenant;
  await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${second.id}/suspend`,
    headers: { cookie },
  });

  const stats = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/tenants/stats',
    headers: { cookie },
  });
  assert.equal(stats.statusCode, 200);
  assert.deepEqual(stats.json(), { active: 2, suspended: 1, total: 3, profilePending: 0 });
});

test('the list paginates with an opaque cursor', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  for (let index = 0; index < 5; index += 1) {
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: `Tenant ${index}` },
    });
  }

  const first = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/tenants?limit=2',
    headers: { cookie },
  });
  const pageOne = first.json() as ListResponse<Tenant>;
  assert.equal(pageOne.items.length, 2);
  assert.equal(pageOne.total, 5);
  assert.ok(pageOne.nextCursor);

  const second = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/tenants?limit=2&cursor=${encodeURIComponent(pageOne.nextCursor as string)}`,
    headers: { cookie },
  });
  const pageTwo = second.json() as ListResponse<Tenant>;
  assert.equal(pageTwo.items.length, 2);
  const ids = new Set([...pageOne.items, ...pageTwo.items].map((tenant) => tenant.id));
  assert.equal(ids.size, 4, 'pages do not overlap');

  const invalid = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/tenants?cursor=nope',
    headers: { cookie },
  });
  assert.equal(invalid.statusCode, 400);
  assert.equal((invalid.json() as { error: { code: string } }).error.code, 'invalid_cursor');
});

test('search and status filter narrow the list and the total', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  for (const name of ['Alphabuild', 'Northlight', 'Southslope']) {
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name },
    });
  }

  const search = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/tenants?q=north',
    headers: { cookie },
  });
  const result = search.json() as ListResponse<Tenant>;
  assert.equal(result.total, 1);
  assert.equal(result.items[0]?.name, 'Northlight');

  const filter = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/tenants?status=suspended',
    headers: { cookie },
  });
  assert.equal((filter.json() as ListResponse<Tenant>).total, 0);
});

test('every tenant gets its own database file', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const first = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Alpha' },
    })
  ).json() as Tenant;
  const second = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Beta' },
    })
  ).json() as Tenant;

  const dir = join(ctx.dataDir, 'tenants');
  assert.ok(existsSync(dir));
  const files = readdirSync(dir).filter((name) => name.endsWith('.sqlite'));
  assert.deepEqual(files.sort(), [`${first.id}.sqlite`, `${second.id}.sqlite`].sort());

  // Tenant-scoped migrations ran: the profile row is there. The kernel never
  // opens a tenant database without a tenant id from the directory.

  const alpha = openDatabase(join(dir, `${first.id}.sqlite`));
  t.after(() => alpha.close());
  const row = alpha
    .prepare('select display_name from tenant_profile where id = ?')
    .get(first.id) as { display_name: string } | undefined;
  assert.equal(row?.display_name, 'Alpha');
});

test('master data is captured on create and updated partially', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: {
      name: 'Nordwind Logistik GmbH',
      legal_name: 'Nordwind Logistik Gesellschaft mit beschränkter Haftung',
      legal_form: 'GmbH',
      street: 'Hafenstraße 12',
      postal_code: '24103',
      city: 'Kiel',
      country: 'Deutschland',
      contact_name: 'Meike Sörensen',
      contact_role: 'Geschäftsführung',
      contact_email: 'm.soerensen@nordwind.example',
      contact_phone: '+49 431 1234567',
      vat_id: 'DE123456789',
    },
  });
  assert.equal(created.statusCode, 201);
  const tenant = created.json() as Tenant;
  assert.equal(tenant.details.street, 'Hafenstraße 12');
  assert.equal(tenant.details.city, 'Kiel');
  assert.equal(tenant.details.contact_name, 'Meike Sörensen');
  assert.equal(tenant.details.notes, null);

  // A partial update keeps every field it does not mention.
  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { phone: '+49 431 7654321', notes: '  Jahresgespräch im März  ' },
  });
  assert.equal(patched.statusCode, 200);
  const updated = patched.json() as Tenant;
  assert.equal(updated.details.phone, '+49 431 7654321');
  assert.equal(updated.details.notes, 'Jahresgespräch im März');
  assert.equal(updated.details.street, 'Hafenstraße 12');
  assert.equal(updated.details.city, 'Kiel');

  // An empty string clears a field instead of storing whitespace.
  const cleared = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: '   ' },
  });
  assert.equal((cleared.json() as Tenant).details.city, null);

  // The tenant database mirrors the master data for tenant-scoped plugins.

  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);
  const database = openDatabase(file);
  t.after(() => database.close());
  const profile = database
    .prepare('select street, postal_code, city, phone from tenant_profile where id = ?')
    .get(tenant.id) as {
    street: string | null;
    postal_code: string | null;
    city: string | null;
    phone: string | null;
  };
  assert.equal(profile.street, 'Hafenstraße 12');
  assert.equal(profile.postal_code, '24103');
  assert.equal(profile.city, null);
  assert.equal(profile.phone, '+49 431 7654321');
});

test('a master-data patch emits one event with field names only', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Nordlicht GmbH', city: 'Kiel' },
    })
  ).json() as Tenant;

  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Lübeck', vat_id: 'DE999999999' },
  });
  assert.equal(patched.statusCode, 200);

  const events = ctx.db
    .prepare(
      "select name, payload from events where name = 'tenant.updated' order by created_at, rowid",
    )
    .all() as { name: string; payload: string }[];
  assert.equal(events.length, 1);
  const payload = JSON.parse(events[0]?.payload ?? '{}') as {
    tenantId?: string;
    fields?: string[];
  };
  assert.equal(payload.tenantId, tenant.id);
  assert.deepEqual(payload.fields?.sort(), ['city', 'vat_id']);
  // Field names only: the new values must not reach the audit log.
  assert.ok(!events[0]?.payload.includes('Lübeck'));
  assert.ok(!events[0]?.payload.includes('DE999999999'));

  // A patch that changes nothing is not an update.
  const noop = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Lübeck' },
  });
  assert.equal(noop.statusCode, 200);
  const after = ctx.db
    .prepare("select count(*) as count from events where name = 'tenant.updated'")
    .get() as { count: number };
  assert.equal(after.count, 1);
});

test('tenant name and slug are editable; the slug stays unique', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const first = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Alphabuild GmbH', slug: 'alphabuild' },
    })
  ).json() as Tenant;
  const second = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Beta GmbH', slug: 'beta' },
    })
  ).json() as Tenant;

  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${first.id}`,
    headers: { cookie },
    payload: { name: 'Alphabuild Nord GmbH', slug: 'alphabuild-nord' },
  });
  assert.equal(patched.statusCode, 200);
  const updated = patched.json() as Tenant;
  assert.equal(updated.name, 'Alphabuild Nord GmbH');
  assert.equal(updated.slug, 'alphabuild-nord');

  const duplicate = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${second.id}`,
    headers: { cookie },
    payload: { slug: 'alphabuild-nord' },
  });
  assert.equal(duplicate.statusCode, 409);
  const conflict = duplicate.json() as {
    error: { code: string; fields: Record<string, string> };
  };
  assert.equal(conflict.error.code, 'slug_taken');
  assert.ok(conflict.error.fields.slug);

  const invalid = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${first.id}`,
    headers: { cookie },
    payload: { slug: 'Alpha Nord' },
  });
  assert.equal(invalid.statusCode, 422);
  assert.ok((invalid.json() as { error: { fields: Record<string, string> } }).error.fields.slug);
});

test('master data validation rejects bad email and overlong fields', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Alpha' },
    })
  ).json() as Tenant;

  const bad = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { contact_email: 'not-an-email' },
  });
  assert.equal(bad.statusCode, 422);
  const body = bad.json() as { error: { code: string; fields: Record<string, string> } };
  assert.equal(body.error.code, 'validation_failed');
  assert.ok(body.error.fields.contact_email);

  const tooLong = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { legal_form: 'x'.repeat(61) },
  });
  assert.equal(tooLong.statusCode, 422);
  assert.ok(
    (tooLong.json() as { error: { fields: Record<string, string> } }).error.fields.legal_form,
  );
});

test('a suspended tenant keeps its profile in sync after the resume', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Südpark Handel', city: 'Altstadt' },
    })
  ).json() as Tenant;

  const suspended = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  assert.equal(suspended.statusCode, 200);

  // The platform row is editable while suspended; the tenant database is not
  // reachable through tenantDb, so the copy can only be written on resume.
  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  assert.equal(patched.statusCode, 200);
  assert.equal((patched.json() as Tenant).details.city, 'Neustadt');

  const resumed = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });
  assert.equal(resumed.statusCode, 200);

  const database = openDatabase(join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`));
  t.after(() => database.close());
  const profile = database
    .prepare('select display_name, city from tenant_profile where id = ?')
    .get(tenant.id) as { display_name: string | null; city: string | null };
  assert.equal(profile.display_name, 'Südpark Handel');
  assert.equal(profile.city, 'Neustadt');
});

test('a failed profile sync on resume is recorded and healed by the next attempt', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Hafenkante AG', city: 'Altstadt' },
    })
  ).json() as Tenant;
  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);

  await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  assert.equal(patched.statusCode, 200);

  // An unreadable tenant database: the resume cannot write the profile copy.
  writeFileSync(file, 'not a database');
  const failed = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });

  // The transition is committed and recorded. A mirror failure is a debt, not a
  // reason to answer 500 for a status change that really happened.
  assert.equal(failed.statusCode, 200);
  assert.equal((failed.json() as Tenant).status, 'active');
  const resumedEvents = ctx.db
    .prepare("select count(*) as count from events where name = 'tenant.resumed'")
    .get() as { count: number };
  assert.equal(resumedEvents.count, 1);

  // The debt is durable, so the copy is not silently declared up to date.
  const flagged = ctx.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(flagged.profile_pending, 1);

  // Repair the database and resume again: the repeat exits early on the status
  // but still replays the pending copy, so the gap closes.
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
  const repeated = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });
  assert.equal(repeated.statusCode, 200);

  // The repeat is idempotent: it records nothing new.
  const afterRepeat = ctx.db
    .prepare("select count(*) as count from events where name = 'tenant.resumed'")
    .get() as { count: number };
  assert.equal(afterRepeat.count, 1);
  const healed = ctx.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(healed.profile_pending, 0);

  const database = openDatabase(join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`));
  t.after(() => database.close());
  const profile = database
    .prepare('select city from tenant_profile where id = ?')
    .get(tenant.id) as { city: string | null };
  assert.equal(profile.city, 'Neustadt');
});

test('a unique constraint on another column is not reported as a slug clash', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const first = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Nordwind GmbH', legal_name: 'Nordwind GmbH' },
    })
  ).json() as Tenant;
  const second = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Südwind GmbH', legal_name: 'Südwind GmbH' },
    })
  ).json() as Tenant;
  assert.ok(first.id && second.id);

  // A future migration adds a unique index on another master-data column.
  ctx.db.exec('create unique index tenants_legal_name_unique on tenants (legal_name)');

  const clash = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${second.id}`,
    headers: { cookie },
    payload: { legal_name: 'Nordwind GmbH' },
  });
  assert.equal(clash.statusCode, 409);
  const body = clash.json() as { error: { code: string; fields?: Record<string, string> } };
  assert.equal(body.error.code, 'constraint_conflict');
  // Not a slug clash: the slug was never sent.
  assert.equal(body.error.fields?.slug, undefined);
});

test('a suspension takes effect even when the event log cannot be written', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Rho GmbH', city: 'Altstadt', legal_name: 'Rho GmbH' },
    })
  ).json() as Tenant;

  // A tenant session and an open handle: exactly what a suspension has to cut.
  const tenantUser = await ctx.signIn('chef@rho.example', 'tenant_admin');

  const held = ctx.tenantDb(tenant.id);
  held.prepare('select display_name from tenant_profile where id = ?').get(tenant.id);

  ctx.db.exec(
    "create trigger event_blocked before insert on events when new.name like 'tenant.%' begin select raise(abort, 'blocked'); end",
  );

  const suspended = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  assert.equal(suspended.statusCode, 200);
  const events = ctx.db
    .prepare("select count(*) as count from events where name = 'tenant.suspended'")
    .get() as { count: number };
  assert.equal(events.count, 0);

  // The platform row is the truth, the cached handle is not.
  const row = ctx.db.prepare('select status from tenants where id = ?').get(tenant.id) as {
    status: string;
  };
  assert.equal(row.status, 'suspended');
  assert.throws(
    () => ctx.tenantDb(tenant.id),
    (error: Error & { code?: string }) => error.code === 'tenant_suspended',
  );
  // The handle a plugin may still hold was closed, so it cannot keep reading.
  assert.throws(() => held.prepare('select display_name from tenant_profile').all());

  // The session context is state as well, not only the database handle: the
  // review measured this path, where /auth/me kept naming the suspended tenant
  // as the active one because the cleanup lived behind the failed event write.
  const me = await ctx.app.inject({
    method: 'GET',
    url: '/api/v1/auth/me',
    headers: { cookie: tenantUser },
  });
  assert.equal(me.statusCode, 200);
  const meBody = me.json() as { active_tenant_id?: string | null };
  assert.notEqual(meBody.active_tenant_id, tenant.id);

  // A repeat stays a no-op and does not resurrect the tenant.
  const again = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  assert.equal(again.statusCode, 200);
  assert.throws(
    () => ctx.tenantDb(tenant.id),
    (error: Error & { code?: string }) => error.code === 'tenant_suspended',
  );

  ctx.db.exec('drop trigger event_blocked');

  // And a resume works again afterwards.
  const resumed = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });
  assert.equal(resumed.statusCode, 200);
  const healed = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
  });
  assert.equal(healed.statusCode, 200);
});

test('a website that grows while normalising cannot block the form', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Albatros GmbH', city: 'Altstadt' },
    })
  ).json() as Tenant;

  // 52 characters in, 177 out: percent-encoding expands every umlaut to six,
  // so the normalised value crosses the limit the raw one is still under.
  const short = `https://leuchtturm.example/${'ü'.repeat(25)}`;
  assert.ok(short.length <= 160, String(short.length));
  const stored = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { website: short },
  });
  assert.equal(stored.statusCode, 422);
  const fieldError = stored.json() as { error: { fields?: Record<string, string> } };
  assert.match(fieldError.error.fields?.website ?? '', /at most 160 characters/);

  // Whatever the route accepted must be accepted again: the form always sends
  // every field, so one unusable stored value would freeze the whole tenant.
  const fitting = `https://leuchtturm.example/${'ü'.repeat(10)}`;
  assert.equal(
    (
      await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/tenants/${tenant.id}`,
        headers: { cookie },
        payload: { website: fitting },
      })
    ).statusCode,
    200,
  );
  const row = ctx.db.prepare('select website from tenants where id = ?').get(tenant.id) as {
    website: string;
  };
  assert.ok(row.website.length <= 160, `${row.website.length}`);
  const again = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { website: row.website },
  });
  assert.equal(again.statusCode, 200);
});

test('the website field only accepts http and https addresses', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Leuchtturm GmbH' },
    })
  ).json() as Tenant;

  for (const website of [
    'kein url',
    'ftp://x.example',
    'javascript:alert(1)',
    'http://x',
    // Credentials in master data would be echoed back in every answer.
    'https://user:secret@leuchtturm.example',
    // An empty label is not a host.
    'https://leuchtturm..example',
    // A control character must not reach the stored value.
    'https://leuchtturm.example/\u0000',
  ]) {
    const rejected = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/v1/tenants/${tenant.id}`,
      headers: { cookie },
      payload: { website },
    });
    assert.equal(rejected.statusCode, 422, `expected 422 for ${website}`);
    const body = rejected.json() as { error: { code: string; fields: Record<string, string> } };
    assert.equal(body.error.code, 'validation_failed');
    assert.ok(body.error.fields.website, `expected fields.website for ${website}`);
  }

  // A plain http(s) address with a real host is stored, normalised so that the
  // stored value and the answer are the same canonical URL.
  const accepted = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { website: 'https://Leuchtturm.example/impressum' },
  });
  assert.equal(accepted.statusCode, 200);
  assert.equal((accepted.json() as Tenant).details.website, 'https://leuchtturm.example/impressum');

  // Nothing above may have been stored, and empty still clears the field.
  const cleared = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { website: '' },
  });
  assert.equal(cleared.statusCode, 200);
  assert.equal((cleared.json() as Tenant).details.website, null);
});

test('a missing profile row is provisioned on resume', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Kranich Logistik', city: 'Altstadt' },
    })
  ).json() as Tenant;
  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);

  // A missing profile row: `syncProfile` has to insert it, not just update.
  const prepared = openDatabase(file);
  prepared.prepare('delete from tenant_profile where id = ?').run(tenant.id);
  prepared.close();

  await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  assert.equal(patched.statusCode, 200);

  const resumed = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });
  assert.equal(resumed.statusCode, 200);

  const database = openDatabase(file);
  t.after(() => database.close());
  const rows = database
    .prepare('select display_name, city from tenant_profile where id = ?')
    .all(tenant.id) as { display_name: string | null; city: string | null }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.display_name, 'Kranich Logistik');
  assert.equal(rows[0]?.city, 'Neustadt');
});

test('a resume alone recreates a missing profile row with the current master data', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Reiher Systeme', city: 'Altstadt' },
    })
  ).json() as Tenant;
  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);

  // The row is gone while the tenant is still active: only the resume path can
  // notice, because no patch follows to repair it.
  const prepared = openDatabase(file);
  prepared.prepare('delete from tenant_profile where id = ?').run(tenant.id);
  prepared.close();

  await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  const resumed = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });
  assert.equal(resumed.statusCode, 200);

  const database = openDatabase(file);
  t.after(() => database.close());
  const rows = database
    .prepare('select id, display_name, city from tenant_profile where id = ?')
    .all(tenant.id) as { id: string; display_name: string | null; city: string | null }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.display_name, 'Reiher Systeme');
  assert.equal(rows[0]?.city, 'Altstadt');
});

test('a failed profile sync in PATCH keeps the change and the event', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Möwenwerft AG', city: 'Altstadt' },
    })
  ).json() as Tenant;
  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);
  // The plugin holds an open handle, so replacing the file would not fail the
  // write. A trigger inside the tenant database does: the profile write raises.
  const tenantDb = openDatabase(file);
  tenantDb.exec(
    "create trigger profile_locked before update on tenant_profile begin select raise(abort, 'locked'); end",
  );
  t.after(() => tenantDb.close());

  const failed = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  // The platform change is committed, so the answer is not an error: reporting
  // 500 for a stored change is what lost the audit entry before.
  assert.equal(failed.statusCode, 200);
  assert.equal((failed.json() as Tenant).details.city, 'Neustadt');

  const events = ctx.db
    .prepare("select payload from events where name = 'tenant.updated'")
    .all() as { payload: string }[];
  assert.equal(events.length, 1);
  assert.match(events[0]?.payload ?? '', /city/);

  // The mirror is behind, and that is recorded rather than assumed fine.
  const flagged = ctx.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(flagged.profile_pending, 1);

  // Once the database accepts writes, the next patch replays the debt first.
  tenantDb.exec('drop trigger profile_locked');
  const retried = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  assert.equal(retried.statusCode, 200);

  const healed = ctx.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(healed.profile_pending, 0);
  const profile = tenantDb
    .prepare('select city from tenant_profile where id = ?')
    .get(tenant.id) as { city: string | null };
  assert.equal(profile.city, 'Neustadt');
  const tables = tenantDb
    .prepare("select name from sqlite_master where type = 'table' and name = 'web_sites'")
    .get() as { name: string } | undefined;
  assert.equal(tables?.name, 'web_sites');
});

test('a replay at boot opens the tenant database with every plugin migration', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Kormoran GmbH', city: 'Altstadt' },
    })
  ).json() as Tenant;
  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);

  // The tenant database must not exist when the process starts: the replay is
  // then the *first* caller of `tenantDb`, and whatever it caches is what every
  // later request reads. Files are removed while the app is still open, so the
  // restart sees a directory it has to create.
  ctx.db.prepare('update tenants set profile_pending = 1 where id = ?').run(tenant.id);
  await ctx.app.close();
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });

  const restarted = await createTestApp({}, { dataDir: ctx.dataDir });
  t.after(() => restarted.close());
  await restarted.app.ready();

  const healed = restarted.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(healed.profile_pending, 0);

  // Opened by the replay: the handle is cached, so a missing migration here
  // would stay missing for the whole life of the process.
  const tenantDb = openDatabase(file);
  t.after(() => tenantDb.close());
  const tables = tenantDb
    .prepare("select name from sqlite_master where type = 'table' order by name")
    .all() as Array<{ name: string }>;
  const names = tables.map((row) => row.name);
  assert.ok(names.includes('tenant_profile'), names.join(','));
  assert.ok(names.includes('web_sites'), names.join(','));
});

test('a boot replay hands the event loop back instead of freezing startup', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Yielding GmbH', city: 'Altstadt' },
    })
  ).json() as Tenant;

  // Past the batch size, so the replay has to reach a yield point. The tenant
  // row alone is enough: the replay filters on `profile_pending`.
  const insert = ctx.db.prepare(
    `insert into tenants (id, name, slug, status, created_at, updated_at, profile_pending)
     values (?, ?, ?, 'active', ?, ?, 1)`,
  );
  const now = new Date().toISOString();
  const total = 60;
  for (let index = 0; index < total; index += 1) {
    insert.run(`ten_yield_${index}`, `Yield ${index} GmbH`, `yield-${index}`, now, now);
  }
  ctx.db.prepare('update tenants set profile_pending = 1 where id = ?').run(tenant.id);
  await ctx.app.close();

  const restarted = await createTestApp({}, { dataDir: ctx.dataDir });
  t.after(() => restarted.close());

  // A timer scheduled before `ready()` resolves must get a turn. Without the
  // yield the whole replay runs inside `onReady` and the timer only fires
  // afterwards, which is what made a 300-tenant backlog block 7.4 s of startup.
  let fired = false;
  const timer = new Promise<void>((resolve) => {
    setTimeout(() => {
      fired = true;
      resolve();
    }, 0);
  });
  await Promise.race([restarted.app.ready(), timer]);
  assert.equal(fired, true, 'a timer was starved by the boot replay');
  await restarted.app.ready();
});

test('the tenant detail reports the pending profile sync and the stats count it', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Kormoran Handel', city: 'Altstadt' },
    })
  ).json() as Tenant;
  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);
  const tenantDb = openDatabase(file);
  t.after(() => tenantDb.close());

  const stats = async () =>
    (
      await ctx.app.inject({ method: 'GET', url: '/api/v1/tenants/stats', headers: { cookie } })
    ).json() as { profilePending: number };
  const detail = async () =>
    (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/tenants/${tenant.id}`,
        headers: { cookie },
      })
    ).json() as { profilePending: boolean };

  // A tenant that is in sync says so instead of omitting the field.
  assert.equal((await detail()).profilePending, false);
  assert.equal((await stats()).profilePending, 0);

  tenantDb.exec(
    "create trigger profile_locked before update on tenant_profile begin select raise(abort, 'locked'); end",
  );
  await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });

  // The gap is visible without opening the tenant database.
  assert.equal((await detail()).profilePending, true);
  assert.equal((await stats()).profilePending, 1);

  // Healing the mirror and resuming clears both the flag and the counter.
  tenantDb.exec('drop trigger profile_locked');
  await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  const resumed = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });
  assert.equal(resumed.statusCode, 200);
  assert.equal((await detail()).profilePending, false);
  assert.equal((await stats()).profilePending, 0);
});

test('a tenant whose provisioning failed is marked and healed by the resume', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  // The tenant directory is read-only, so provisioning cannot create the new
  // database file; the tenant row is committed before that happens.
  const tenantsDir = join(ctx.dataDir, 'tenants');
  mkdirSync(tenantsDir, { recursive: true });
  chmodSync(tenantsDir, 0o500);
  // The data directory is removed with the app, so restoring the mode has
  // to tolerate it being gone already.
  t.after(() => {
    if (existsSync(tenantsDir)) chmodSync(tenantsDir, 0o700);
  });

  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: { name: 'Eisvogel Technik', city: 'Altstadt' },
  });
  assert.equal(created.statusCode, 201);
  const tenant = created.json() as Tenant;

  const flagged = ctx.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(flagged.profile_pending, 1);

  // Remove the obstacle, then resume: the missing row is provisioned.
  chmodSync(tenantsDir, 0o700);
  await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/suspend`,
    headers: { cookie },
  });
  const resumed = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/tenants/${tenant.id}/resume`,
    headers: { cookie },
  });
  assert.equal(resumed.statusCode, 200);

  const healed = ctx.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(healed.profile_pending, 0);
  const tenantDb = openDatabase(join(tenantsDir, `${tenant.id}.sqlite`));
  t.after(() => tenantDb.close());
  const rows = tenantDb
    .prepare('select display_name, city from tenant_profile where id = ?')
    .all(tenant.id) as { display_name: string | null; city: string | null }[];
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.city, 'Altstadt');
});

test('a failure while marking the backlog does not turn a stored patch into a 500', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Tölpel Logistik', city: 'Altstadt' },
    })
  ).json() as Tenant;

  // The mirror is blocked (so the marker write is reached) and the marker write
  // itself fails: a plain 500 here would report a stored change as an error.
  const tenantDb = openDatabase(join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`));
  t.after(() => tenantDb.close());
  tenantDb.exec(
    "create trigger profile_locked before update on tenant_profile begin select raise(abort, 'locked'); end",
  );
  // Only the marker write sets the column, so the platform update of the patch
  // itself still succeeds and the failure hits exactly the marker.
  ctx.db.exec(
    "create trigger marker_locked before update on tenants when new.profile_pending = 1 begin select raise(abort, 'locked'); end",
  );

  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  assert.equal(patched.statusCode, 200);
  assert.equal((patched.json() as Tenant).details.city, 'Neustadt');

  // The audit entry survives, because it is written before the mirror.
  const events = ctx.db
    .prepare("select payload from events where name = 'tenant.updated'")
    .all() as { payload: string }[];
  assert.equal(events.length, 1);

  // The row keeps the value; the marker could not record the gap, which the
  // log reports. A later patch with working triggers heals the mirror.
  const stored = ctx.db.prepare('select city from tenants where id = ?').get(tenant.id) as {
    city: string | null;
  };
  assert.equal(stored.city, 'Neustadt');
});

test('a failing event write still lets the mirror run', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Albatros Anlagen', city: 'Altstadt' },
    })
  ).json() as Tenant;

  // The event store refuses every tenant event. The platform write is already
  // committed, so the answer must stay 200 and the mirror must still run.
  ctx.db.exec(
    "create trigger event_blocked before insert on events when new.name like 'tenant.%' begin select raise(abort, 'locked'); end",
  );

  const patched = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  assert.equal(patched.statusCode, 200);
  assert.equal((patched.json() as Tenant).details.city, 'Neustadt');

  // The mirror ran: the copy carries the new value and owes nothing.
  const tenantDb = openDatabase(join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`));
  t.after(() => tenantDb.close());
  const profile = tenantDb
    .prepare('select city from tenant_profile where id = ?')
    .get(tenant.id) as { city: string | null };
  assert.equal(profile.city, 'Neustadt');
  const marker = ctx.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(marker.profile_pending, 0);
});

test('a create whose event write fails still answers 201', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  ctx.db.exec(
    "create trigger event_blocked before insert on events when new.name like 'tenant.%' begin select raise(abort, 'locked'); end",
  );

  // The tenant row and its profile exist; only the audit entry does not. That
  // must not turn a committed create into a 500 with an orphan row.
  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie },
    payload: { name: 'Kondor Bau', city: 'Altstadt' },
  });
  assert.equal(created.statusCode, 201);
  const tenant = created.json() as Tenant;

  const tenantDb = openDatabase(join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`));
  t.after(() => tenantDb.close());
  const rows = tenantDb
    .prepare('select display_name from tenant_profile where id = ?')
    .all(tenant.id) as { display_name: string | null }[];
  assert.equal(rows.length, 1);
});

test('a recorded backlog is replayed when the plugin starts again', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Seeschwalbe GmbH', city: 'Altstadt' },
    })
  ).json() as Tenant;
  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);

  // Block the mirror, patch, and heal the database again: the backlog is
  // recorded and the copy stays stale, exactly the state a restart must fix.
  const blocker = openDatabase(file);
  blocker.exec(
    "create trigger profile_locked before update on tenant_profile begin select raise(abort, 'locked'); end",
  );
  blocker.close();
  await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  const open = openDatabase(file);
  open.exec('drop trigger profile_locked');
  open.close();

  const flagged = ctx.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(flagged.profile_pending, 1);

  // A restart replays the backlog without anyone patching the tenant.
  const restarted = await createTestApp({}, { dataDir: ctx.dataDir });
  t.after(() => restarted.close());
  // `listen` in production; the replay runs in `onReady`, which fires here.
  await restarted.app.ready();

  const healed = restarted.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(healed.profile_pending, 0);
  const tenantDb = openDatabase(file);
  t.after(() => tenantDb.close());
  const profile = tenantDb
    .prepare('select city from tenant_profile where id = ?')
    .get(tenant.id) as { city: string | null };
  assert.equal(profile.city, 'Neustadt');
  const tables = tenantDb
    .prepare("select name from sqlite_master where type = 'table' and name = 'web_sites'")
    .get() as { name: string } | undefined;
  assert.equal(tables?.name, 'web_sites');
});

test('a replay at boot opens the tenant database with every plugin migration', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Kormoran GmbH', city: 'Altstadt' },
    })
  ).json() as Tenant;
  const file = join(ctx.dataDir, 'tenants', `${tenant.id}.sqlite`);

  // The tenant database must not exist when the process starts: the replay is
  // then the *first* caller of `tenantDb`, and whatever it caches is what every
  // later request reads. Files are removed while the app is still open, so the
  // restart sees a directory it has to create.
  ctx.db.prepare('update tenants set profile_pending = 1 where id = ?').run(tenant.id);
  await ctx.app.close();
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });

  const restarted = await createTestApp({}, { dataDir: ctx.dataDir });
  t.after(() => restarted.close());
  await restarted.app.ready();

  const healed = restarted.db
    .prepare('select profile_pending from tenants where id = ?')
    .get(tenant.id) as { profile_pending: number };
  assert.equal(healed.profile_pending, 0);

  // Opened by the replay: the handle is cached, so a missing migration here
  // would stay missing for the whole life of the process.
  const tenantDb = openDatabase(file);
  t.after(() => tenantDb.close());
  const tables = tenantDb
    .prepare("select name from sqlite_master where type = 'table' order by name")
    .all() as Array<{ name: string }>;
  const names = tables.map((row) => row.name);
  assert.ok(names.includes('tenant_profile'), names.join(','));
  assert.ok(names.includes('web_sites'), names.join(','));
});

test('a constraint that is not about uniqueness is not reported as a duplicate', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const tenant = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tenants',
      headers: { cookie },
      payload: { name: 'Kiebitz Systeme' },
    })
  ).json() as Tenant;

  // A CHECK constraint violation carries SQLITE_CONSTRAINT_CHECK, not _UNIQUE.
  ctx.db.exec(
    "create trigger detail_check before update on tenants when new.city = 'Neustadt' begin select raise(abort, 'rejected'); end",
  );

  const rejected = await ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/tenants/${tenant.id}`,
    headers: { cookie },
    payload: { city: 'Neustadt' },
  });
  assert.equal(rejected.statusCode, 409);
  const body = rejected.json() as { error: { code: string; message: string; fields?: unknown } };
  // Neutral wording: nothing here was a duplicate.
  assert.equal(body.error.code, 'constraint_failed');
  assert.doesNotMatch(body.error.message, /unique/i);
  assert.equal(body.error.fields, undefined);
});

test('transitions reject unknown tenants with 404', async (t) => {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const cookie = await ctx.signIn();

  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants/ten_missing/suspend',
    headers: { cookie },
  });
  assert.equal(response.statusCode, 404);
  assert.equal((response.json() as { error: { code: string } }).error.code, 'tenant_not_found');
});
