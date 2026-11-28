import { AppError, invalidState, notFound } from '../../kernel/errors.ts';
import { newId } from '../../kernel/ids.ts';
import { MAX_ROUTE, ROUTE_PATTERN, type DesignSpecRow, requireSite } from './store.ts';
import { errorSchema, type Runtime } from './runtime.ts';
import {
  MAX_DESIGN_SPECS,
  assertSpecSizes,
  readDesignSpec,
  specInvalid,
  type DesignSpecResult,
} from './design-tokens.ts';
import {
  DESIGN_CONTENT_PATH,
  DESIGN_CSS_PATH,
  DESIGN_JSON_PATH,
  buildDesignOverlay,
} from './design-generator.ts';

/**
 * Design specs of a website.
 *
 * A spec is the agency's Impeccable artifacts, stored unchanged and versioned
 * per site. Everything a build needs is derived at write time (`tokens_json`)
 * or at read time (the overlay files), so a build never re-parses Markdown and
 * a released site can always name the version it was built from.
 *
 * Writing is limited to `tenant_admin` and `operator`: a design is a decision
 * about the customer's identity, not day-to-day work.
 */
const SPEC_BODY_PROPERTIES = {
  product_md: { type: 'string', maxLength: 16 * 1024 },
  design_md: { type: 'string', maxLength: 64 * 1024 },
  design_json: { type: 'string', maxLength: 128 * 1024 },
  source: { type: 'string', enum: ['upload', 'designer'] },
} as const;

const SPEC_BODY_REQUIRED = ['product_md', 'design_md', 'design_json'] as const;

interface SpecBody {
  product_md?: string;
  design_md?: string;
  design_json?: string;
  source?: 'upload' | 'designer';
}

/** The four example pages; no invented contact details, only structure. */
export const DESIGN_EXAMPLE_PAGES: ReadonlyArray<{ route: string; title: string; body: string }> = [
  {
    route: '/',
    title: 'Startseite',
    body: 'Diese Startseite entsteht aus Ihrer Design-Vorlage. Der Text wird mit den Inhalten der Website gefüllt.',
  },
  {
    route: '/leistungen',
    title: 'Leistungen',
    body: 'Welche Leistungen bieten Sie an? Diese Seite ist als Beispiel angelegt und noch nicht befüllt.',
  },
  {
    route: '/ueber-uns',
    title: 'Über uns',
    body: 'Wer steht hinter dem Angebot? Diese Seite ist als Beispiel angelegt und noch nicht befüllt.',
  },
  {
    route: '/kontakt',
    title: 'Kontakt',
    body: 'Hier stehen später Ihre Kontaktdaten. Sie werden nicht automatisch erfunden, sondern von Ihnen eingetragen.',
  },
];

function specSummary(row: DesignSpecRow): Record<string, unknown> {
  return {
    id: row.id,
    site_id: row.site_id,
    version: row.version,
    source: row.source,
    created_by: row.created_by,
    created_at: row.created_at,
    problems: JSON.parse(row.problems_json) as string[],
  };
}

function findSpec(database: ReturnType<Runtime['tenantDatabase']>, siteId: string, specId: string) {
  const row = database
    .prepare('select * from web_design_specs where id = ? and site_id = ?')
    .get(specId, siteId) as DesignSpecRow | undefined;
  if (!row) throw notFound('Design version not found.');
  return row;
}

/** The newest spec is the default of a build that names none. */
export function latestDesignSpec(
  database: ReturnType<Runtime['tenantDatabase']>,
  siteId: string,
): DesignSpecRow | undefined {
  return database
    .prepare(
      // Same tie-break as the list: a build that names no version must pin the
      // newest one, not the one with the larger random id.
      'select * from web_design_specs where site_id = ? order by created_at desc, rowid desc limit 1',
    )
    .get(siteId) as DesignSpecRow | undefined;
}

export function parsedSpecRow(row: DesignSpecRow): DesignSpecResult {
  // The row was validated before it was written; a parse failure here means
  // the database was edited by hand, which is worth a plain 500.
  try {
    return readDesignSpec({
      product_md: row.product_md,
      design_md: row.design_md,
      design_json: row.design_json,
    });
  } catch (error) {
    if (error instanceof AppError) {
      throw new AppError('spec_unreadable', `Stored design is not readable: ${error.message}`, 500);
    }
    throw error;
  }
}

export function registerDesignSpecs(runtime: Runtime): void {
  runtime.app.get<{ Params: { siteId: string } }>(
    '/websites/:siteId/design-specs',
    {
      preHandler: runtime.app.requireRole('tenant_admin', 'employee', 'operator'),
      schema: { summary: 'Design versions of a website', response: { 403: errorSchema } },
    },
    async (request) => {
      const database = runtime.tenantDatabase(request);
      const site = requireSite(database, request.params.siteId);
      const rows = database
        .prepare(
          // `rowid` breaks the tie: two versions written in the same millisecond
          // share `created_at`, and the id is random, so ordering by it decided
          // "newest" by luck and could show v1 above v2. The rowid follows the
          // insertion order of the table, which is the version order.
          `select * from web_design_specs where site_id = ?
            order by created_at desc, rowid desc limit ?`,
        )
        .all(site.id, MAX_DESIGN_SPECS) as DesignSpecRow[];
      return { items: rows.map(specSummary), latest: rows[0] ? specSummary(rows[0]) : null };
    },
  );

  /**
   * Validates without writing. The panel's "Prüfen" button uses this, and a
   * spec that fails never creates a version.
   */
  runtime.app.post<{ Params: { siteId: string }; Body: SpecBody }>(
    '/websites/:siteId/design-specs/validate',
    {
      preHandler: runtime.app.requireRole('tenant_admin', 'operator'),
      schema: {
        summary: 'Check a design spec without storing it',
        body: {
          type: 'object',
          additionalProperties: false,
          required: [...SPEC_BODY_REQUIRED],
          properties: SPEC_BODY_PROPERTIES,
        },
        response: { 403: errorSchema, 422: errorSchema },
      },
    },
    async (request) => {
      const database = runtime.tenantDatabase(request);
      requireSite(database, request.params.siteId);
      const input = {
        product_md: request.body.product_md ?? '',
        design_md: request.body.design_md ?? '',
        design_json: request.body.design_json ?? '',
      };
      assertSpecSizes(input);
      const result = readDesignSpec(input);
      return {
        ok: true,
        problems: result.notes,
        tokens: result.tokens,
        typography: result.typography,
      };
    },
  );

  runtime.app.post<{ Params: { siteId: string }; Body: SpecBody }>(
    '/websites/:siteId/design-specs',
    {
      preHandler: runtime.app.requireRole('tenant_admin', 'operator'),
      schema: {
        summary: 'Store a design spec as a new immutable version',
        body: {
          type: 'object',
          additionalProperties: false,
          required: [...SPEC_BODY_REQUIRED],
          properties: SPEC_BODY_PROPERTIES,
        },
        response: { 403: errorSchema, 409: errorSchema, 422: errorSchema },
      },
    },
    async (request, reply) => {
      const database = runtime.tenantDatabase(request);
      const site = requireSite(database, request.params.siteId);
      const input = {
        product_md: request.body.product_md ?? '',
        design_md: request.body.design_md ?? '',
        design_json: request.body.design_json ?? '',
      };
      assertSpecSizes(input);
      const result = readDesignSpec(input);

      const count = (
        database
          .prepare('select count(*) as count from web_design_specs where site_id = ?')
          .get(site.id) as { count: number }
      ).count;
      if (count >= MAX_DESIGN_SPECS) {
        throw invalidState(
          `This website keeps at most ${MAX_DESIGN_SPECS} design versions; delete an old one.`,
        );
      }

      const timestamp = runtime.now().toISOString();
      const id = newId('dsg');
      const insert = database.prepare(
        `insert into web_design_specs
           (id, site_id, version, product_md, design_md, design_json, tokens_json,
            problems_json, source, created_by, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const write = (version: string) => {
        insert.run(
          id,
          site.id,
          version,
          input.product_md,
          input.design_md,
          input.design_json,
          JSON.stringify(result.tokens),
          JSON.stringify(result.notes),
          request.body.source ?? 'upload',
          request.user?.id ?? 'unknown',
          timestamp,
        );
      };
      // Two saves can pick the same number before either insert has committed.
      // The unique index is the real guard, so a collision is retried with the
      // next number instead of becoming a 500.
      let written = false;
      for (let attempt = 0; attempt < 5 && !written; attempt += 1) {
        try {
          write(nextVersion(database, site.id));
          written = true;
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          if (!message.includes('unique') && !message.includes('constraint')) {
            throw specInvalid('Die Version konnte nicht gespeichert werden.', 'version');
          }
        }
      }
      if (!written) {
        throw specInvalid('Die Version konnte nicht gespeichert werden.', 'version');
      }
      reply.code(201);
      return specSummary(findSpec(database, site.id, id));
    },
  );

  runtime.app.get<{ Params: { siteId: string; specId: string } }>(
    '/websites/:siteId/design-specs/:specId',
    {
      preHandler: runtime.app.requireRole('tenant_admin', 'employee', 'operator'),
      schema: { summary: 'One design version with its artifacts' },
    },
    async (request) => {
      const database = runtime.tenantDatabase(request);
      const site = requireSite(database, request.params.siteId);
      const row = findSpec(database, site.id, request.params.specId);
      return {
        ...specSummary(row),
        product_md: row.product_md,
        design_md: row.design_md,
        design_json: row.design_json,
        tokens: JSON.parse(row.tokens_json) as unknown,
      };
    },
  );

  /**
   * The files this version produces. Deterministic: the same spec always
   * returns the same bytes, which is what the build writes.
   */
  runtime.app.get<{ Params: { siteId: string; specId: string } }>(
    '/websites/:siteId/design-specs/:specId/files',
    {
      preHandler: runtime.app.requireRole('tenant_admin', 'employee', 'operator'),
      schema: { summary: 'Files a build writes for this design version' },
    },
    async (request) => {
      const database = runtime.tenantDatabase(request);
      const site = requireSite(database, request.params.siteId);
      const row = findSpec(database, site.id, request.params.specId);
      const overlay = buildDesignOverlay(parsedSpecRow(row));
      return {
        files: [
          { path: DESIGN_CSS_PATH.join('/'), content: overlay.css },
          { path: DESIGN_JSON_PATH.join('/'), content: overlay.designJson },
          { path: DESIGN_CONTENT_PATH.join('/'), content: overlay.contentJson },
        ],
      };
    },
  );

  /** Creates the four example pages; an existing route is left alone. */
  runtime.app.post<{ Params: { siteId: string; specId: string } }>(
    '/websites/:siteId/design-specs/:specId/examples',
    {
      preHandler: runtime.app.requireRole('tenant_admin', 'employee', 'operator'),
      schema: { summary: 'Create the example pages of a design version' },
    },
    async (request) => {
      const database = runtime.tenantDatabase(request);
      const site = requireSite(database, request.params.siteId);
      findSpec(database, site.id, request.params.specId);
      const timestamp = runtime.now().toISOString();
      const created: string[] = [];
      for (const page of DESIGN_EXAMPLE_PAGES) {
        if (!ROUTE_PATTERN.test(page.route) || page.route.length > MAX_ROUTE) continue;
        const exists = database
          .prepare('select id from web_site_pages where site_id = ? and route = ?')
          .get(site.id, page.route) as { id: string } | undefined;
        if (exists) continue;
        database
          .prepare(
            `insert into web_site_pages
               (id, site_id, route, title, origin, body_md, created_at, updated_at)
             values (?, ?, ?, ?, 'template', ?, ?, ?)`,
          )
          .run(newId('pg'), site.id, page.route, page.title, page.body, timestamp, timestamp);
        created.push(page.route);
      }
      database.prepare('update web_sites set updated_at = ? where id = ?').run(timestamp, site.id);
      return { created, routes: DESIGN_EXAMPLE_PAGES.map((page) => page.route) };
    },
  );

  runtime.app.delete<{ Params: { siteId: string; specId: string } }>(
    '/websites/:siteId/design-specs/:specId',
    {
      preHandler: runtime.app.requireRole('tenant_admin', 'operator'),
      schema: {
        summary: 'Delete a design version no build refers to',
        response: { 403: errorSchema, 409: errorSchema },
      },
    },
    async (request, reply) => {
      const database = runtime.tenantDatabase(request);
      const site = requireSite(database, request.params.siteId);
      const row = findSpec(database, site.id, request.params.specId);
      // A build that was made from this version must keep pointing at it: the
      // approval and the release name it, so deleting would silently change
      // what a client approved.
      const used = database
        .prepare('select id from web_builds where design_spec_id = ? limit 1')
        .get(row.id) as { id: string } | undefined;
      if (used) {
        throw invalidState('A build was made from this design version and still refers to it.');
      }
      database.prepare('delete from web_design_specs where id = ?').run(row.id);
      reply.code(204);
      return null;
    },
  );

  // --- Stage B seam --------------------------------------------------------

  /**
   * Designing with an agent is stage B. The route exists so the panel and the
   * API agree on the shape now, and answers 501 until the workflow is built.
   */
  runtime.app.post<{ Params: { siteId: string } }>(
    '/websites/:siteId/design-jobs',
    {
      preHandler: runtime.app.requireRole('tenant_admin', 'operator'),
      schema: {
        summary: 'Design job (stage B, not implemented)',
        response: { 501: errorSchema },
      },
    },
    async () => {
      throw new AppError(
        'designer_unavailable',
        'Der Design-Agent ist noch nicht verfügbar. Stufe A nimmt fertige Design-Vorlagen entgegen.',
        501,
      );
    },
  );
}

/**
 * `v1`, `v2`, … within one site. Counting rows is wrong as soon as a version in
 * the middle is deleted: `count(*)` would hand out a number that still exists and
 * the unique index would turn that into a 500. The next free number is therefore
 * one past the highest used one — a deleted gap stays a gap on purpose, because a
 * reused number would silently change what an old approval refers to.
 */
function nextVersion(database: ReturnType<Runtime['tenantDatabase']>, siteId: string): string {
  const rows = database
    .prepare('select version from web_design_specs where site_id = ?')
    .all(siteId) as Array<{ version: string }>;
  let highest = 0;
  for (const row of rows) {
    const parsed = Number.parseInt(row.version.replace(/^v/, ''), 10);
    if (Number.isFinite(parsed) && parsed > highest) highest = parsed;
  }
  return `v${highest + 1}`;
}
