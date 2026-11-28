import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createTestApp, type TestApp } from './helpers.ts';

/**
 * Mail is platform-wide: there is one sender and one mailbox for the whole
 * installation, so every route is bound to `operator` and a tenant-bound role
 * must not reach it. The tests check that boundary before anything else,
 * because a broken role check would expose a sealed SMTP password.
 */
interface Session {
  ctx: TestApp;
  operator: string;
  admin: string;
  employee: string;
}

const SETTINGS = {
  sender: { name: 'SmartFlow', address: 'noreply@example.test', reply_to: 'team@example.test' },
  transport: {
    host: 'smtp.example.test',
    port: 587,
    tls_mode: 'starttls' as const,
    username: 'smtp-user',
    password: 'smtp-secret',
  },
  retention: { days: 90 },
};

async function createTenantUser(
  ctx: TestApp,
  tenantId: string,
  email: string,
  role: 'tenant_admin' | 'employee',
): Promise<void> {
  ctx.db
    .prepare(
      'insert into users (id, email, name, role, tenant_id, created_at) values (?, ?, ?, ?, ?, ?)',
    )
    .run(`usr_${email.split('@')[0]}`, email, name(role), role, tenantId, new Date().toISOString());
}

function name(role: string): string {
  return role === 'tenant_admin' ? 'Admin' : 'Employee';
}

async function setup(t: TestContext): Promise<Session> {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const operator = await ctx.signIn();
  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie: operator },
    payload: { name: 'Nordwind' },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const tenantId = (created.json() as { id: string }).id;

  await createTenantUser(ctx, tenantId, 'admin@example.test', 'tenant_admin');
  await createTenantUser(ctx, tenantId, 'employee@example.test', 'employee');

  return {
    ctx,
    operator,
    admin: await ctx.signIn('admin@example.test', 'tenant_admin'),
    employee: await ctx.signIn('employee@example.test', 'employee'),
  };
}

function inject(
  session: Session,
  cookie: string | null,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: unknown,
) {
  return session.ctx.app.inject({
    method,
    url,
    headers: cookie === null ? {} : { cookie },
    // `unknown` keeps the helper usable for every route; the schema is what
    // validates the body, exactly as in production.
    ...(payload === undefined ? {} : { payload: payload as never }),
  });
}

test('mail routes answer 401 without a session and 403 for tenant roles', async (t) => {
  const session = await setup(t);

  for (const [method, url] of [
    ['GET', '/api/v1/email/settings'],
    ['GET', '/api/v1/email/outbox'],
    ['GET', '/api/v1/email/inbox'],
    ['GET', '/api/v1/email/inbox/status'],
  ] as const) {
    const anonymous = await inject(session, null, method, url);
    assert.equal(anonymous.statusCode, 401, `${method} ${url} must need a session`);

    // Mail belongs to the installation, not to a tenant: a tenant admin is still
    // not allowed to read the shared mailbox or the sender credentials.
    const admin = await inject(session, session.admin, method, url);
    assert.equal(admin.statusCode, 403, `${method} ${url} must refuse a tenant admin`);
    const employee = await inject(session, session.employee, method, url);
    assert.equal(employee.statusCode, 403, `${method} ${url} must refuse an employee`);
  }
});

test('an operator saves the sender and gets the password back only as "set"', async (t) => {
  const session = await setup(t);

  const empty = await inject(session, session.operator, 'GET', '/api/v1/email/settings');
  assert.equal(empty.statusCode, 200, empty.payload);
  assert.equal((empty.json() as { status: string }).status, 'unconfigured');

  const saved = await inject(session, session.operator, 'PUT', '/api/v1/email/settings', SETTINGS);
  assert.equal(saved.statusCode, 200, saved.payload);
  const body = saved.json() as {
    status: string;
    sender: { address: string; reply_to: string | null };
    transport: { password_set: boolean; username: string };
  };
  assert.equal(body.status, 'configured');
  assert.equal(body.sender.address, 'noreply@example.test');
  assert.equal(body.sender.reply_to, 'team@example.test');
  assert.equal(body.transport.username, 'smtp-user');
  assert.equal(body.transport.password_set, true);

  // The secret must never leave the server, in any shape.
  const raw = JSON.stringify(saved.json());
  assert.ok(!raw.includes('smtp-secret'), 'the password leaked into the response');
  const stored = session.ctx.db
    .prepare('select password_sealed from email_settings where id = 1')
    .get() as { password_sealed: string | null };
  assert.ok(stored.password_sealed && stored.password_sealed !== 'smtp-secret');
});

test('a settings save without a password keeps it and stays unconfigured', async (t) => {
  const session = await setup(t);

  // Saving the address without a password is allowed, but the sender is not
  // usable: `configured` is the only promise the rest of the plugin relies on.
  const withoutPassword = await inject(session, session.operator, 'PUT', '/api/v1/email/settings', {
    ...SETTINGS,
    transport: { ...SETTINGS.transport, password: undefined },
  });
  assert.equal(withoutPassword.statusCode, 200, withoutPassword.payload);
  const state = withoutPassword.json() as { status: string; transport: { password_set: boolean } };
  assert.equal(state.status, 'unconfigured');
  assert.equal(state.transport.password_set, false);

  const first = await inject(session, session.operator, 'PUT', '/api/v1/email/settings', SETTINGS);
  assert.equal(first.statusCode, 200, first.payload);
  const before = session.ctx.db
    .prepare('select password_sealed from email_settings where id = 1')
    .get() as { password_sealed: string };

  // A later edit that does not touch the password keeps the sealed value.
  const second = await inject(session, session.operator, 'PUT', '/api/v1/email/settings', {
    ...SETTINGS,
    sender: { ...SETTINGS.sender, name: 'SmartFlow Suhl' },
    transport: {
      host: 'smtp.example.test',
      port: 587,
      tls_mode: 'starttls',
      username: 'smtp-user',
    },
  });
  assert.equal(second.statusCode, 200, second.payload);
  const after = session.ctx.db
    .prepare('select password_sealed from email_settings where id = 1')
    .get() as { password_sealed: string };
  assert.equal(after.password_sealed, before.password_sealed);
});

test('a bad address or port is a field error, not a 500', async (t) => {
  const session = await setup(t);

  const response = await inject(session, session.operator, 'PUT', '/api/v1/email/settings', {
    ...SETTINGS,
    sender: { ...SETTINGS.sender, address: 'not-an-address' },
    transport: { ...SETTINGS.transport, port: 0, host: 'https://smtp.example.test/path' },
    retention: { days: 1 },
  });
  assert.equal(response.statusCode, 422, response.payload);
  const fields = (response.json() as { error: { fields: Record<string, string> } }).error.fields;
  for (const key of ['sender.address', 'transport.host', 'transport.port', 'retention.days']) {
    assert.ok(Object.keys(fields).includes(key), `${key} missing in ${JSON.stringify(fields)}`);
  }
});

test('sending needs configured mail and a valid recipient', async (t) => {
  const session = await setup(t);

  const unconfigured = await inject(session, session.operator, 'POST', '/api/v1/email/outbox', {
    to: 'customer@example.test',
    subject: 'Termin',
    text: 'Guten Tag',
  });
  assert.equal(unconfigured.statusCode, 409, unconfigured.payload);
  assert.equal(
    (unconfigured.json() as { error: { code: string } }).error.code,
    'email_not_configured',
  );

  const settings = await inject(
    session,
    session.operator,
    'PUT',
    '/api/v1/email/settings',
    SETTINGS,
  );
  assert.equal(settings.statusCode, 200, settings.payload);

  const invalid = await inject(session, session.operator, 'POST', '/api/v1/email/outbox', {
    to: 'customer@example.test\r\nBcc: spy@example.test',
    subject: 'Termin',
    text: 'Guten Tag',
  });
  assert.equal(invalid.statusCode, 422, invalid.payload);

  const empty = await inject(session, session.operator, 'POST', '/api/v1/email/outbox', {
    to: 'customer@example.test',
    subject: 'Termin',
  });
  assert.equal(empty.statusCode, 422, empty.payload);

  const queued = await inject(session, session.operator, 'POST', '/api/v1/email/outbox', {
    to: 'customer@example.test',
    subject: 'Termin',
    text: 'Guten Tag',
  });
  assert.equal(queued.statusCode, 202, queued.payload);
  const created = queued.json() as { id: string; status: string };
  assert.equal(created.status, 'queued');

  const list = await inject(session, session.operator, 'GET', '/api/v1/email/outbox');
  assert.equal(list.statusCode, 200, list.payload);
  const items = (list.json() as { items: { id: string; to_address: string }[] }).items;
  assert.equal(items.length, 1);
  assert.equal(items[0]?.to_address, 'customer@example.test');
});

test('the same dedupe key queues one mail only', async (t) => {
  const session = await setup(t);
  await inject(session, session.operator, 'PUT', '/api/v1/email/settings', SETTINGS);

  const payload = {
    to: 'customer@example.test',
    subject: 'Angebot',
    text: 'Anbei',
    dedupe_key: 'offer-42',
  };
  const first = await inject(session, session.operator, 'POST', '/api/v1/email/outbox', payload);
  const second = await inject(session, session.operator, 'POST', '/api/v1/email/outbox', payload);
  assert.equal(first.statusCode, 202, first.payload);
  // A repeated request answers 200 with the id it already created.
  assert.equal(second.statusCode, 200, second.payload);
  assert.equal((first.json() as { id: string }).id, (second.json() as { id: string }).id);

  const list = await inject(session, session.operator, 'GET', '/api/v1/email/outbox');
  assert.equal((list.json() as { items: unknown[] }).items.length, 1);
});

test('an unknown outbox id and a foreign cursor stay inside the error shape', async (t) => {
  const session = await setup(t);

  const missing = await inject(
    session,
    session.operator,
    'GET',
    '/api/v1/email/outbox/eml_unknown',
  );
  assert.equal(missing.statusCode, 404, missing.payload);

  const badCursor = await inject(
    session,
    session.operator,
    'GET',
    '/api/v1/email/outbox?cursor=nope',
  );
  assert.equal(badCursor.statusCode, 400, badCursor.payload);

  const badStatus = await inject(
    session,
    session.operator,
    'GET',
    '/api/v1/email/outbox?status=whatever',
  );
  assert.equal(badStatus.statusCode, 422, badStatus.payload);
});

test('an unconfigured mailbox reports itself instead of pretending to sync', async (t) => {
  const session = await setup(t);

  const status = await inject(session, session.operator, 'GET', '/api/v1/email/inbox/status');
  assert.equal(status.statusCode, 200, status.payload);
  assert.equal((status.json() as { connected: boolean }).connected, false);

  const sync = await inject(session, session.operator, 'POST', '/api/v1/email/inbox/sync');
  assert.equal(sync.statusCode, 409, sync.payload);

  const inbox = await inject(session, session.operator, 'GET', '/api/v1/email/inbox');
  assert.equal(inbox.statusCode, 200, inbox.payload);
  assert.deepEqual((inbox.json() as { items: unknown[] }).items, []);
});

test('retention refuses to shrink without a confirmation', async (t) => {
  const session = await setup(t);
  await inject(session, session.operator, 'PUT', '/api/v1/email/settings', SETTINGS);

  const shorter = await inject(session, session.operator, 'PUT', '/api/v1/email/settings', {
    ...SETTINGS,
    transport: {
      host: 'smtp.example.test',
      port: 587,
      tls_mode: 'starttls',
      username: 'smtp-user',
    },
    retention: { days: 30 },
  });
  assert.equal(shorter.statusCode, 409, shorter.payload);
  assert.equal(
    (shorter.json() as { error: { code: string } }).error.code,
    'email_retention_shrink_unconfirmed',
  );

  const confirmed = await inject(session, session.operator, 'PUT', '/api/v1/email/settings', {
    ...SETTINGS,
    transport: {
      host: 'smtp.example.test',
      port: 587,
      tls_mode: 'starttls',
      username: 'smtp-user',
    },
    retention: { days: 30 },
    confirm_shortening: true,
  });
  assert.equal(confirmed.statusCode, 200, confirmed.payload);

  // The manual run also needs an explicit confirmation.
  const unconfirmed = await inject(
    session,
    session.operator,
    'POST',
    '/api/v1/email/retention/run',
    {
      confirm: false,
    },
  );
  assert.equal(unconfirmed.statusCode, 409, unconfirmed.payload);

  const run = await inject(session, session.operator, 'POST', '/api/v1/email/retention/run', {
    confirm: true,
  });
  assert.equal(run.statusCode, 200, run.payload);
  assert.equal(typeof (run.json() as { deleted: number }).deleted, 'number');
});
