import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { createTestApp, type TestApp } from './helpers.ts';
import {
  DEFAULT_DESIGN_CSS,
  DEFAULT_DESIGN_TOKENS,
  DESIGN_CONTRAST_RULES,
  DESIGN_TOKEN_KEYS,
  contrastRatio,
  readDesignSpec,
} from '../../src/plugins/websites/design-tokens.ts';
import { buildDesignOverlay } from '../../src/plugins/websites/design-generator.ts';

/**
 * A design spec is what a customer's site will be built from, so the tests are
 * about the two ways that can go wrong: a spec that is unusable must not be
 * stored, and a stored spec must produce the same bytes every time.
 */
interface Session {
  ctx: TestApp;
  tenantId: string;
  admin: string;
  employee: string;
}

async function createTenantUser(
  ctx: TestApp,
  tenantId: string,
  email: string,
  role: 'tenant_admin' | 'employee',
  name: string,
): Promise<void> {
  ctx.db
    .prepare(
      'insert into users (id, email, name, role, tenant_id, created_at) values (?, ?, ?, ?, ?, ?)',
    )
    .run(`usr_${email.split('@')[0]}`, email, name, role, tenantId, new Date().toISOString());
}

async function setup(t: TestContext, label = 'Nordwind'): Promise<Session> {
  const ctx = await createTestApp();
  t.after(() => ctx.close());
  const operator = await ctx.signIn();
  const created = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie: operator },
    payload: { name: label },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const tenantId = (created.json() as { id: string }).id;

  const adminEmail = `admin-${label.toLowerCase()}@example.test`;
  const employeeEmail = `employee-${label.toLowerCase()}@example.test`;
  await createTenantUser(ctx, tenantId, adminEmail, 'tenant_admin', 'Admin');
  await createTenantUser(ctx, tenantId, employeeEmail, 'employee', 'Employee');

  return {
    ctx,
    tenantId,
    admin: await ctx.signIn(adminEmail),
    employee: await ctx.signIn(employeeEmail),
  };
}

async function addTenant(existing: Session, label: string): Promise<Session> {
  const operator = await existing.ctx.signIn();
  const created = await existing.ctx.app.inject({
    method: 'POST',
    url: '/api/v1/tenants',
    headers: { cookie: operator },
    payload: { name: label },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const tenantId = (created.json() as { id: string }).id;
  const adminEmail = `admin-${label.toLowerCase()}@example.test`;
  await createTenantUser(existing.ctx, tenantId, adminEmail, 'tenant_admin', 'Admin');
  return {
    ctx: existing.ctx,
    tenantId,
    admin: await existing.ctx.signIn(adminEmail),
    employee: existing.employee,
  };
}

function inject(
  session: Session,
  cookie: string,
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  payload?: unknown,
) {
  return session.ctx.app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as never }),
  });
}

async function createSite(session: Session, cookie: string, name = 'Hotel Zum Anker') {
  const response = await inject(session, cookie, 'POST', '/api/v1/websites', { name });
  assert.equal(response.statusCode, 201, response.payload);
  return response.json() as { id: string; name: string };
}

/** A spec in the Impeccable format, close enough to a real one to be useful. */
function specArtifacts(overrides: { light?: Record<string, string> } = {}) {
  const colorMeta: Record<string, unknown> = {};
  for (const key of DESIGN_TOKEN_KEYS) {
    const name = SPEC_NAMES[key]!;
    colorMeta[name] = {
      role: 'surface',
      displayName: name,
      canonical: overrides.light?.[key] ?? DEFAULT_DESIGN_TOKENS.light[key],
    };
    colorMeta[`dark-${name}`] = {
      role: 'surface',
      displayName: `dark ${name}`,
      canonical: DEFAULT_DESIGN_TOKENS.dark[key],
    };
  }

  const colorLines = Object.entries(colorMeta)
    .map(([name, entry]) => `  ${name}: ${(entry as { canonical: string }).canonical}`)
    .join('\n');

  return {
    product_md: [
      '# Product',
      '',
      '<!-- impeccable:product-schema 1 -->',
      '',
      'Eine Website für ein Hotel in Suhl.',
    ].join('\n'),
    design_md: [
      '---',
      'name: Hotel Zum Anker',
      'colors:',
      colorLines,
      'typography:',
      '  display:',
      "    fontFamily: 'Bricolage Grotesque', system-ui, sans-serif",
      '  body:',
      "    fontFamily: 'Schibsted Grotesk', system-ui, sans-serif",
      'rounded:',
      '  sm: 3px',
      'spacing:',
      '  md: 12px',
      '---',
      '',
      '# Design',
      '',
      'Ruhig, klar, ohne Zierrat.',
    ].join('\n'),
    design_json: JSON.stringify(
      { schemaVersion: 2, title: 'Hotel Zum Anker', extensions: { colorMeta } },
      null,
      2,
    ),
  };
}

/** The kebab-case names, repeated here so the test does not trust the module. */
const SPEC_NAMES: Record<string, string> = {
  paper: 'paper',
  paperRaised: 'paper-raised',
  surface: 'surface',
  ink: 'ink',
  inkSoft: 'ink-soft',
  inkMuted: 'ink-muted',
  line: 'line',
  lineStrong: 'line-strong',
  cobalt: 'cobalt',
  cobaltDeep: 'cobalt-deep',
  signal: 'signal',
  good: 'good',
  warn: 'warn',
  bad: 'bad',
};

test('a spec in the Impeccable format yields both palettes and the typography', () => {
  const result = readDesignSpec(specArtifacts());
  for (const key of DESIGN_TOKEN_KEYS) {
    assert.equal(result.tokens.light[key], DEFAULT_DESIGN_TOKENS.light[key], key);
    assert.equal(result.tokens.dark[key], DEFAULT_DESIGN_TOKENS.dark[key], `dark ${key}`);
  }
  assert.match(result.typography.body, /Schibsted Grotesk/);
  assert.match(result.typography.display, /Bricolage Grotesque/);
  assert.equal(result.rounded, '3px');
  assert.equal(result.spacing, '12px');
  assert.deepEqual(result.notes, []);
});

test('the API keeps every contrast rule the panel applies', () => {
  // The API cannot import the web bundle, so the rule list exists twice. This
  // comparison is what keeps the two from drifting apart.
  const source = readFileSync(new URL('../../../web/src/lib/themes.ts', import.meta.url), 'utf8');
  const block = source.slice(
    source.indexOf('CONTRAST_RULES'),
    source.indexOf('PAPER_MIN_LUMINANCE'),
  );
  const rules: Array<{ foreground: string; background: string; minimum: number }> = [];
  for (const match of block.matchAll(
    /foreground:\s*'([A-Za-z]+)',\s*background:\s*'([A-Za-z]+)',\s*minimum:\s*([\d.]+)/g,
  )) {
    rules.push({ foreground: match[1]!, background: match[2]!, minimum: Number(match[3]) });
  }
  assert.ok(rules.length >= 17, `found ${rules.length} rules in themes.ts`);
  assert.deepEqual(
    DESIGN_CONTRAST_RULES.map((rule) => ({
      foreground: rule.foreground,
      background: rule.background,
      minimum: rule.minimum,
    })),
    rules.map((rule) => ({
      foreground: rule.foreground.charAt(0).toLowerCase() + rule.foreground.slice(1),
      background: rule.background.charAt(0).toLowerCase() + rule.background.slice(1),
      minimum: rule.minimum,
    })),
  );
});

test('a palette that cannot be read is rejected with 422', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  // Light grey on a light paper: the kind of spec that looks fine in a design
  // tool and is unreadable on a phone.
  const artifacts = specArtifacts({ light: { ink: '#d8d2c4' } });
  const response = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    artifacts,
  );
  assert.equal(response.statusCode, 422, response.payload);
  const body = response.json() as { error: { code: string; fields: Record<string, string> } };
  assert.equal(body.error.code, 'validation_failed');
  assert.match(Object.values(body.error.fields)[0] ?? '', /not readable/);
  assert.match(Object.values(body.error.fields)[0] ?? '', /instead of/);
});

test('a spec whose two files disagree is a conflict, not a guess', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const artifacts = specArtifacts();
  // DESIGN.md says something else than design.json: whoever wrote the spec made
  // a mistake, and picking one of the two would publish the wrong colour.
  const json = JSON.parse(artifacts.design_json) as {
    extensions: { colorMeta: Record<string, { canonical: string }> };
  };
  json.extensions.colorMeta.ink!.canonical = '#000000';
  const response = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    { ...artifacts, design_json: JSON.stringify(json) },
  );
  assert.equal(response.statusCode, 422, response.payload);
  assert.equal((response.json() as { error: { code: string } }).error.code, 'spec_conflict');
});

test('unreadable and incomplete specs fail with their own codes', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const artifacts = specArtifacts();

  const brokenJson = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs/validate`,
    { ...artifacts, design_json: '{"schemaVersion": 2,' },
  );
  assert.equal(brokenJson.statusCode, 422, brokenJson.payload);
  assert.equal((brokenJson.json() as { error: { code: string } }).error.code, 'spec_unreadable');

  const noMarker = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs/validate`,
    { ...artifacts, product_md: '# Product\n\nkein Marker' },
  );
  assert.equal(noMarker.statusCode, 422, noMarker.payload);
  assert.equal((noMarker.json() as { error: { code: string } }).error.code, 'spec_incomplete');

  const missingColour = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs/validate`,
    {
      ...artifacts,
      design_json: JSON.stringify({ schemaVersion: 2, extensions: { colorMeta: {} } }),
    },
  );
  assert.equal(missingColour.statusCode, 422, missingColour.payload);
  assert.equal((missingColour.json() as { error: { code: string } }).error.code, 'spec_incomplete');
});

test('an employee may read design versions but not write them', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const artifacts = specArtifacts();

  const created = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    artifacts,
  );
  assert.equal(created.statusCode, 201, created.payload);
  const specId = (created.json() as { id: string }).id;

  const list = await inject(
    session,
    session.employee,
    'GET',
    `/api/v1/websites/${site.id}/design-specs`,
  );
  assert.equal(list.statusCode, 200, list.payload);
  assert.equal((list.json() as { items: unknown[] }).items.length, 1);

  for (const [url, payload] of [
    [`/api/v1/websites/${site.id}/design-specs`, artifacts],
    [`/api/v1/websites/${site.id}/design-specs/validate`, artifacts],
  ] as const) {
    const response = await inject(session, session.employee, 'POST', url, payload);
    assert.equal(response.statusCode, 403, `${url}: ${response.payload}`);
    assert.equal((response.json() as { error: { code: string } }).error.code, 'forbidden');
  }

  const removed = await inject(
    session,
    session.employee,
    'DELETE',
    `/api/v1/websites/${site.id}/design-specs/${specId}`,
  );
  assert.equal(removed.statusCode, 403, removed.payload);
});

test('a stored version is immutable and numbered per site', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const artifacts = specArtifacts();

  const first = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    artifacts,
  );
  assert.equal(first.statusCode, 201, first.payload);
  assert.equal((first.json() as { version: string }).version, 'v1');

  const second = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    { ...artifacts, source: 'designer' },
  );
  assert.equal(second.statusCode, 201, second.payload);
  assert.equal((second.json() as { version: string }).version, 'v2');

  // Editing would change what an approved release was built from, so the
  // version is not patchable at all.
  const patched = await session.ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/websites/${site.id}/design-specs/${(first.json() as { id: string }).id}`,
    headers: { cookie: session.admin },
    payload: { product_md: '# Anderer Text' },
  });
  assert.equal(patched.statusCode, 404, patched.payload);

  const list = await inject(
    session,
    session.admin,
    'GET',
    `/api/v1/websites/${site.id}/design-specs`,
  );
  const items = (list.json() as { items: Array<{ version: string }> }).items;
  assert.deepEqual(
    items.map((item) => item.version),
    ['v2', 'v1'],
  );
});

test('two versions saved in the same millisecond still list newest first', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const artifacts = specArtifacts();
  const database = session.ctx.tenantDb(session.tenantId);

  for (const source of ['upload', 'designer']) {
    const created = await inject(
      session,
      session.admin,
      'POST',
      `/api/v1/websites/${site.id}/design-specs`,
      { ...artifacts, source },
    );
    assert.equal(created.statusCode, 201, created.payload);
  }

  // Both writes land in the same millisecond on a fast machine, and the id is
  // random: `order by created_at desc, id desc` then depends on which random id
  // was drawn. The list would show v1 above v2 in half the runs - a flake in the
  // suite, but a wrong answer in the panel. The tie is broken by insertion order,
  // so the newer version stays on top whatever the ids are.
  database
    .prepare("update web_design_specs set id = 'dsg_zzz' where site_id = ? and version = 'v1'")
    .run(site.id);
  database
    .prepare("update web_design_specs set id = 'dsg_aaa' where site_id = ? and version = 'v2'")
    .run(site.id);
  database
    .prepare(
      "update web_design_specs set created_at = '2026-01-01T00:00:00.000Z' where site_id = ?",
    )
    .run(site.id);

  const list = await inject(
    session,
    session.admin,
    'GET',
    `/api/v1/websites/${site.id}/design-specs`,
  );
  const items = (list.json() as { items: Array<{ version: string }> }).items;
  assert.deepEqual(
    items.map((item) => item.version),
    ['v2', 'v1'],
  );
});

test('a design version of another tenant is not reachable', async (t) => {
  const session = await setup(t);
  const other = await addTenant(session, 'Südwind');
  const site = await createSite(session, session.admin);
  const foreignSite = await createSite(other, other.admin, 'Hotel Südwind');

  const created = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  assert.equal(created.statusCode, 201, created.payload);
  const specId = (created.json() as { id: string }).id;

  // The other tenant's admin has their own database: this id does not exist
  // there, so every answer is a 404 and never a 403.
  for (const url of [
    `/api/v1/websites/${foreignSite.id}/design-specs/${specId}`,
    `/api/v1/websites/${foreignSite.id}/design-specs/${specId}/files`,
  ]) {
    const response = await inject(other, other.admin, 'GET', url);
    assert.equal(response.statusCode, 404, `${url}: ${response.payload}`);
  }
  const list = await inject(
    other,
    other.admin,
    'GET',
    `/api/v1/websites/${foreignSite.id}/design-specs`,
  );
  assert.equal((list.json() as { items: unknown[] }).items.length, 0);
});

test('the generator is deterministic and writes only three files', () => {
  const overlay = buildDesignOverlay(readDesignSpec(specArtifacts()));
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const again = buildDesignOverlay(readDesignSpec(specArtifacts()));
  assert.equal(digest(overlay.css), digest(again.css));
  assert.equal(digest(overlay.designJson), digest(again.designJson));
  assert.equal(digest(overlay.contentJson), digest(again.contentJson));
  assert.deepEqual(Object.keys(overlay).sort(), ['contentJson', 'css', 'designJson']);
  assert.match(overlay.designJson, /"schema": 1/);
  assert.equal(overlay.designJson.at(-1), '\n', 'stable files end with a newline');
});

test('a site without a design version gets the template palette unchanged', () => {
  const overlay = buildDesignOverlay(null);
  assert.equal(overlay.css, DEFAULT_DESIGN_CSS);
  const tokens = /--paper: (#[0-9a-f]{6});/.exec(overlay.css);
  assert.equal(tokens?.[1], DEFAULT_DESIGN_TOKENS.light.paper);
  // The template ships exactly this file, so a build without a spec cannot
  // change a byte of the stylesheet a site already renders.
  assert.equal(
    overlay.css,
    readFileSync(
      new URL('../../../templates/astro-site/src/styles/design.css', import.meta.url),
      'utf8',
    ),
  );
});

test('the files endpoint returns what the build writes, byte for byte', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const created = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  assert.equal(created.statusCode, 201, created.payload);
  const specId = (created.json() as { id: string }).id;

  const files = await inject(
    session,
    session.admin,
    'GET',
    `/api/v1/websites/${site.id}/design-specs/${specId}/files`,
  );
  assert.equal(files.statusCode, 200, files.payload);
  const entries = (files.json() as { files: Array<{ path: string; content: string }> }).files;
  assert.deepEqual(
    entries.map((entry) => entry.path),
    ['src/styles/design.css', 'src/generated/design.json', 'content/design.json'],
  );
  const overlay = buildDesignOverlay(readDesignSpec(specArtifacts()));
  assert.equal(entries[0]!.content, overlay.css);
});

test('a build can be pinned to a version and keeps it after a delete is refused', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const created = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  const specId = (created.json() as { id: string }).id;

  const build = await inject(session, session.admin, 'POST', `/api/v1/websites/${site.id}/builds`, {
    design_spec_id: specId,
  });
  assert.equal(build.statusCode, 202, build.payload);
  assert.equal((build.json() as { design_spec_id: string }).design_spec_id, specId);

  // A build that a client approved names the version it was made from, so the
  // version cannot disappear underneath it.
  const refused = await inject(
    session,
    session.admin,
    'DELETE',
    `/api/v1/websites/${site.id}/design-specs/${specId}`,
  );
  assert.equal(refused.statusCode, 409, refused.payload);
  assert.equal((refused.json() as { error: { code: string } }).error.code, 'invalid_state');

  // Without a reference the version is disposable.
  const fresh = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  const freshId = (fresh.json() as { id: string }).id;
  const removed = await inject(
    session,
    session.admin,
    'DELETE',
    `/api/v1/websites/${site.id}/design-specs/${freshId}`,
  );
  assert.equal(removed.statusCode, 204, removed.payload);
});

test('a build without design_spec_id uses the newest version, and a foreign one is refused', async (t) => {
  const session = await setup(t);
  const other = await addTenant(session, 'Südwind');
  const site = await createSite(session, session.admin);
  const foreignSite = await createSite(other, other.admin, 'Hotel Südwind');

  const foreignSpec = await inject(
    other,
    other.admin,
    'POST',
    `/api/v1/websites/${foreignSite.id}/design-specs`,
    specArtifacts(),
  );
  const foreignId = (foreignSpec.json() as { id: string }).id;

  const first = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  const firstId = (first.json() as { id: string }).id;
  const second = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  const secondId = (second.json() as { id: string }).id;

  // A spec id from another tenant is a body that cannot be used, and the
  // answer must not reveal whether that id exists somewhere.
  const crossed = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/builds`,
    { design_spec_id: foreignId },
  );
  assert.equal(crossed.statusCode, 422, crossed.payload);
  assert.equal((crossed.json() as { error: { code: string } }).error.code, 'validation_failed');

  const automatic = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/builds`,
    {},
  );
  assert.equal(automatic.statusCode, 202, automatic.payload);
  assert.equal((automatic.json() as { design_spec_id: string }).design_spec_id, secondId);
  assert.notEqual(secondId, firstId);
});

test('an oversized artifact is refused before it is parsed', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const artifacts = specArtifacts();
  const response = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs/validate`,
    { ...artifacts, design_md: '---\nname: x\n---\n' + 'x'.repeat(65 * 1024) },
  );
  assert.equal(response.statusCode, 422, response.payload);
  assert.equal((response.json() as { error: { code: string } }).error.code, 'validation_failed');
});

test('the example pages are created once and never overwritten', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const created = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  const specId = (created.json() as { id: string }).id;

  const first = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs/${specId}/examples`,
  );
  assert.equal(first.statusCode, 200, first.payload);
  assert.deepEqual((first.json() as { created: string[] }).created, [
    '/',
    '/leistungen',
    '/ueber-uns',
    '/kontakt',
  ]);

  // A page the agency already edited keeps its text: this is a starting point,
  // not a template that overwrites work.
  await session.ctx
    .tenantDb(session.tenantId)
    .prepare(
      "update web_site_pages set body_md = 'Eigener Text' where site_id = ? and route = '/ueber-uns'",
    )
    .run(site.id);

  const second = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs/${specId}/examples`,
  );
  assert.deepEqual((second.json() as { created: string[] }).created, []);
  const page = session.ctx
    .tenantDb(session.tenantId)
    .prepare("select body_md from web_site_pages where site_id = ? and route = '/ueber-uns'")
    .get(site.id) as { body_md: string };
  assert.equal(page.body_md, 'Eigener Text');
});

test('the design agent route is a seam that answers 501', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const response = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-jobs`,
  );
  assert.equal(response.statusCode, 501, response.payload);
  assert.equal((response.json() as { error: { code: string } }).error.code, 'designer_unavailable');
});

test('every contrast rule holds for the template palette in both modes', () => {
  for (const mode of ['light', 'dark'] as const) {
    const tokens = DEFAULT_DESIGN_TOKENS[mode];
    for (const rule of DESIGN_CONTRAST_RULES) {
      const ratio = contrastRatio(tokens[rule.foreground], tokens[rule.background]);
      assert.ok(
        ratio + 1e-9 >= rule.minimum,
        `${mode} ${rule.foreground}/${rule.background}: ${ratio.toFixed(2)} < ${rule.minimum}`,
      );
    }
  }
});

test('a version number is never reused after a version in the middle is deleted', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const versions: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const stored = await inject(
      session,
      session.admin,
      'POST',
      `/api/v1/websites/${site.id}/design-specs`,
      specArtifacts(),
    );
    assert.equal(stored.statusCode, 201, stored.payload);
    versions.push((stored.json() as { version: string }).version);
  }
  assert.deepEqual(versions, ['v1', 'v2', 'v3']);

  // No build refers to `v2`, so it can go; `count(*) + 1` would now hand out
  // `v3` again and the unique index would answer 500.
  const list = await inject(
    session,
    session.admin,
    'GET',
    `/api/v1/websites/${site.id}/design-specs`,
  );
  const items = (list.json() as { items: Array<{ id: string; version: string }> }).items;
  const second = items.find((item) => item.version === 'v2');
  assert.ok(second, 'v2 must be listed before it can be deleted');
  const gone = await inject(
    session,
    session.admin,
    'DELETE',
    `/api/v1/websites/${site.id}/design-specs/${second.id}`,
  );
  assert.equal(gone.statusCode, 204, gone.payload);

  const next = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  assert.equal(next.statusCode, 201, next.payload);
  // Not `v3` again: a reused number would silently change what an old approval
  // and an old build refer to.
  assert.equal((next.json() as { version: string }).version, 'v4');
});

test('a design value that is not a plain CSS value is rejected, not injected', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);

  for (const [path, replacement] of [
    ['rounded: sm:', 'rounded:\n  sm: 3px; } body { display: none'],
    ['spacing: md:', 'spacing:\n  md: calc(100vw - 1px)'],
    ['fontFamily: display', "fontFamily: 'Inter'; } body { background: url(//evil.test/x) } .x {"],
  ] as Array<[string, string]>) {
    const spec = specArtifacts();
    const lines = spec.design_md.split('\n');
    const start = lines.findIndex((line) => line.includes(path.split(':')[0] as string));
    assert.ok(start >= 0, `the fixture must contain ${path}`);
    if (path === 'rounded: sm:') {
      lines.splice(start, 2, ...replacement.split('\n'));
    } else if (path === 'spacing: md:') {
      lines.splice(start, 2, ...replacement.split('\n'));
    } else {
      const family = lines.findIndex((line) => line.includes('fontFamily'));
      lines[family] = `    ${replacement}`;
    }
    const response = await inject(
      session,
      session.admin,
      'POST',
      `/api/v1/websites/${site.id}/design-specs/validate`,
      { ...spec, design_md: lines.join('\n') },
    );
    // A value that would be pasted into the delivered stylesheet must fail here,
    // with the field named, and never reach a build.
    assert.equal(response.statusCode, 422, `${path}: ${response.payload}`);
    const body = response.json() as { error: { code: string } };
    assert.equal(body.error.code, 'validation_failed');
  }
});

test('a build queued by a finished AI run is pinned to the newest version too', async (t) => {
  const session = await setup(t);
  const site = await createSite(session, session.admin);
  const stored = await inject(
    session,
    session.admin,
    'POST',
    `/api/v1/websites/${site.id}/design-specs`,
    specArtifacts(),
  );
  const specId = (stored.json() as { id: string }).id;

  // The automatic build goes through `queueAiBuild`, not through `POST /builds`.
  // Without the pin it rendered the template palette, and the site lost the
  // design the customer had approved on the next publish.
  const database = session.ctx.tenantDb(session.tenantId);
  const { queueAiBuild } = await import('../../src/plugins/websites/build-queue.ts');
  const queued = queueAiBuild(database, {
    siteId: site.id,
    now: new Date().toISOString(),
  });
  assert.ok(queued, 'the AI build must be queued');
  assert.equal(queued.design_spec_id, specId);
  assert.equal(queued.trigger, 'ai');

  // A second run while that build waits finds it and queues nothing.
  const again = queueAiBuild(database, { siteId: site.id, now: new Date().toISOString() });
  assert.equal(again, null);
});
