import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Db } from '../../kernel/db.ts';
import type { BuildRow, DesignSpecRow, JobRow, SiteRow } from './store.ts';
import type { Runtime } from './runtime.ts';
import { readDesignSpec, type DesignSpecResult } from './design-tokens.ts';
import {
  DESIGN_CONTENT_PATH,
  DESIGN_CSS_PATH,
  DESIGN_JSON_PATH,
  buildDesignOverlay,
} from './design-generator.ts';

/** Site builds, artifact retention and the process that runs one Astro build. */
export interface SiteBuilds {
  /** Starts work if the queue is not empty; safe to call on every request. */
  kick(): void;
  /** Kills a running child; the row is already `cancelled` when this returns. */
  cancel(buildId: string): boolean;
  /** Stops the worker and its children. */
  close(): Promise<void>;
  /** Artifact directory of a finished build, if the files are still there. */
  artifactDir(tenantId: string, buildId: string): string | null;
  /** Total size and file count of an artifact directory. */
  artifactStats(tenantId: string, buildId: string): ArtifactStats | null;
  /**
   * Removes every file a site left on disk. The databases cascade on delete, the
   * build directory does not, so a deleted site would otherwise keep its bytes
   * forever.
   */
  removeSiteFiles(tenantId: string, siteId: string): void;
}

export interface ArtifactStats {
  files: number;
  bytes: number;
  hash: string;
}

const LOG_LIMIT = 20_000;

/**
 * Cheap fingerprint of a dependency tree: the packages and their versions.
 * Copying the whole tree just to compare it would defeat the purpose, and a
 * matching version list is the only thing that matters for a build. A tree that
 * cannot be read is `''`, so it never looks equal to a real one and gets
 * refreshed instead of trusted.
 */
export function dependencyStamp(root: string): string {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((entry) => {
        const pkg = join(root, entry.name, 'package.json');
        const version = existsSync(pkg)
          ? (JSON.parse(readFileSync(pkg, 'utf8')) as { version?: unknown }).version
          : '';
        return `${entry.name}@${typeof version === 'string' ? version : ''}`;
      })
      .join(',');
  } catch {
    return '';
  }
}

/**
 * A YAML frontmatter scalar. Titles come from the model and from the customer, so
 * they may contain a quote, a backslash or a newline; an unescaped newline ends
 * the block and makes the whole file unreadable for the site build.
 */
export function quoteFrontmatter(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped.replace(/\r?\n/g, ' ').replace(/\r/g, ' ')}"`;
}

/**
 * A suspended tenant has no open database: opening it throws `tenant_suspended`.
 * The worker is a loop over every database of the platform, so one such tenant
 * must not end the loop - and it must not be able to kill the API process
 * either. The scan therefore skips anything but `active` and treats a database
 * that refuses to open as "nothing to do here".
 *
 * Exported because this is exactly the path that used to crash the process, and a
 * test can prove it without spawning a build.
 */
export function scanActiveTenants<T>(
  tenants: ReadonlyArray<{ id: string; status: string }>,
  openDatabase: (tenantId: string) => Db,
  visit: (tenantId: string, database: Db) => T | null,
  log: { error(bindings: Record<string, unknown>, message: string): void },
): T | null {
  for (const tenant of tenants) {
    if (tenant.status !== 'active') continue;
    try {
      const found = visit(tenant.id, openDatabase(tenant.id));
      if (found !== null) return found;
    } catch (error) {
      log.error({ err: error, tenantId: tenant.id }, 'site worker skipped a tenant database');
    }
  }
  return null;
}

/**
 * Prepares the tree a build runs in and tells the caller whether it may run.
 *
 * Two things must never happen here: a missing template dependency must not stop
 * the API from starting (only builds report it), and stale dependencies in the
 * data volume must not be trusted just because `astro` is present.
 *
 * `tsconfck` walks up from the build directory to `/` looking for a
 * `tsconfig.json`, and the read allowlist turns an unreadable `stat` into a hard
 * error, so the builds root carries sentinels to stop that walk.
 */
export function prepareBuildRoot(options: {
  buildsRoot: string;
  templateDir: string;
  log: {
    error(bindings: Record<string, unknown>, message: string): void;
    warn(bindings: Record<string, unknown>, message: string): void;
  };
}): { ready: boolean; reason: string } {
  const { buildsRoot, templateDir, log } = options;
  mkdirSync(buildsRoot, { recursive: true, mode: 0o700 });
  for (const name of ['tsconfig.json', 'jsconfig.json']) {
    const sentinel = join(buildsRoot, name);
    if (!existsSync(sentinel)) writeFileSync(sentinel, '{}\n', { mode: 0o600 });
  }
  // Dependencies live under the builds root, not next to the template: tools
  // resolve a module's real path and then walk upward for a `tsconfig.json`,
  // and every step of that walk must stay inside the read allowlist.
  const deps = join(buildsRoot, 'node_modules');
  const fresh = join(templateDir, 'node_modules');
  const copy = (): void => {
    cpSync(fresh, deps, { recursive: true });
    writeFileSync(join(deps, 'tsconfig.json'), '{}\n', { mode: 0o600 });
  };
  if (!existsSync(join(deps, 'astro'))) {
    rmSync(deps, { recursive: true, force: true });
    try {
      copy();
    } catch (error) {
      // The image was built without the template's dependencies. The panel and
      // every other plugin keep working; only site builds are unavailable, and
      // they say why instead of taking the API down.
      log.error({ err: error }, 'site build dependencies unavailable');
      return {
        ready: false,
        reason:
          'Die Abhängigkeiten der Website-Vorlage fehlen im Daten-Volume. ' +
          'Sie werden beim nächsten Start aus dem Image kopiert.',
      };
    }
  } else if (existsSync(fresh) && dependencyStamp(fresh) !== dependencyStamp(deps)) {
    // A new image may bring newer dependency versions while the copy in the data
    // volume is still the old one; `astro` alone is not evidence that it matches.
    try {
      rmSync(deps, { recursive: true, force: true });
      copy();
    } catch (error) {
      log.warn({ err: error }, 'site build dependencies could not be refreshed');
    }
  }
  return { ready: true, reason: '' };
}

/**
 * The build runs as a child of the API process, not in its own container. That
 * is only safe because it never runs code from a customer repository: the input
 * is this repository's template plus Markdown. The permission model still draws
 * a line around the tenant databases, which is where an accident would hurt
 * most.
 */
/**
 * Old builds of a site go first; the live build and an open approval are kept.
 *
 * Only the *latest* release is protected. Every release row used to protect its
 * build, so each publish added one build no cleanup could touch: after forty
 * versions the site carried forty keeps, the oldest design version stayed
 * referenced by a build forever and its delete route answered "a build was made
 * from this design version" for good. A superseded release is history, not the
 * product - the live one is what a visitor sees.
 */
export function applyRetentionRows(database: Db, siteId: string, keep: number): void {
  const protectedIds = new Set<string>();
  const live = database
    .prepare(
      `select build_id from web_releases
        where site_id = ? order by published_at desc, id desc limit 1`,
    )
    .get(siteId) as { build_id: string } | undefined;
  if (live) protectedIds.add(live.build_id);
  // A link that is still under review must keep working after a rebuild.
  for (const row of database
    .prepare(
      `select build_id from web_approvals
        where site_id = ? and state in ('open','approved')`,
    )
    .all(siteId) as Array<{ build_id: string }>) {
    protectedIds.add(row.build_id);
  }
  const builds = database
    .prepare(
      `select id from web_builds where site_id = ? and status = 'ok'
        order by created_at desc, id desc`,
    )
    .all(siteId) as Array<{ id: string }>;
  let kept = 0;
  for (const build of builds) {
    if (protectedIds.has(build.id)) continue;
    kept += 1;
    if (kept <= keep) continue;
    const row = database
      .prepare('select artifact_dir from web_build_artifacts where build_id = ?')
      .get(build.id) as { artifact_dir: string } | undefined;
    if (row) rmSync(row.artifact_dir, { recursive: true, force: true });
    database.prepare('delete from web_build_artifacts where build_id = ?').run(build.id);
    // A superseded release names this build. It goes first so the reason for
    // dropping the build is visible here and not only in the cascade.
    database.prepare('delete from web_releases where build_id = ?').run(build.id);
    // The build row goes too. It is not an audit object - the artifact is the
    // product and it is reproducible - but leaving it behind would keep its
    // design version undeletable and fill the database with rows nobody reads.
    database.prepare("delete from web_builds where id = ? and status = 'ok'").run(build.id);
  }
}

export function createSiteBuilds(runtime: Runtime): SiteBuilds {
  const { log } = runtime;
  const buildsRoot = join(runtime.config.dataDir, 'builds');
  const templateDir = runtime.templateDir;
  const timeoutMs = runtime.buildTimeoutMs;
  const keepPerSite = runtime.buildKeepPerSite;
  const children = new Map<string, ChildProcess>();
  let running = false;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  // Set when the template's dependencies are missing or unusable: the worker
  // then does nothing and says why instead of taking the API down.
  let ready = true;
  let readyReason = '';
  let warnedUnready = false;
  // Tests build apps in-process; they must not sweep real data or spawn builds.
  // `SF_BUILD_WORKER=1` opts a single test back in, so the worker loop itself can
  // be exercised without an event loop full of real `astro build` runs.
  const enabled =
    (runtime.ctx.config.env !== 'test' || process.env.SF_BUILD_WORKER === '1') &&
    process.env.SF_BUILD_WORKER !== '0';

  function prepareRoot(): void {
    const prepared = prepareBuildRoot({
      buildsRoot,
      templateDir,
      log,
    });
    ready = prepared.ready;
    readyReason = prepared.reason;
  }

  function sitePath(tenantId: string, buildId: string): string {
    return join(buildsRoot, tenantId, buildId);
  }

  function applyRetention(database: Db, siteId: string): void {
    applyRetentionRows(database, siteId, keepPerSite);
  }

  /** Builds that were running when the process died would hang forever. */
  function sweep(database: Db): void {
    const timestamp = runtime.now().toISOString();
    database
      .prepare(
        `update web_builds set status = 'failed', finished_at = ?,
                log = coalesce(log || char(10), '') || 'Der Buildprozess wurde beendet.'
          where status = 'running'`,
      )
      .run(timestamp);
    database
      .prepare(
        `update web_ai_jobs set status = 'failed',
                error = coalesce(error, 'Der KI-Lauf wurde beendet.'), updated_at = ?
          where status = 'running'`,
      )
      .run(timestamp);
  }

  function forEachActiveTenant<T>(visit: (tenantId: string, database: Db) => T | null): T | null {
    return scanActiveTenants(
      runtime.ctx.tenants(),
      (tenantId) => runtime.tenantDb(tenantId),
      visit,
      log,
    );
  }

  function findQueued(): { tenantId: string; build: BuildRow } | null {
    return forEachActiveTenant((tenantId, database) => {
      const build = database
        .prepare(
          `select * from web_builds where status = 'queued'
            order by created_at asc, id asc limit 1`,
        )
        .get() as BuildRow | undefined;
      return build ? { tenantId, build } : null;
    });
  }

  function findQueuedJob(): { tenantId: string; job: JobRow } | null {
    return forEachActiveTenant((tenantId, database) => {
      const job = database
        .prepare(
          `select * from web_ai_jobs where status = 'queued'
            order by created_at asc, id asc limit 1`,
        )
        .get() as JobRow | undefined;
      return job ? { tenantId, job } : null;
    });
  }

  function markRunning(database: Db, build: BuildRow): boolean {
    // The status predicate makes two workers (or a cancel in between) resolve to
    // exactly one winner instead of both writing `running`.
    const claimed = database
      .prepare(
        `update web_builds set status = 'running', started_at = ?
          where id = ? and status = 'queued'`,
      )
      .run(runtime.now().toISOString(), build.id);
    return claimed.changes === 1;
  }

  function finish(
    tenantId: string,
    database: Db,
    build: BuildRow,
    outcome: {
      status: 'ok' | 'failed';
      log: string;
      durationMs: number;
      errorFile?: string | null;
    },
  ): void {
    const timestamp = runtime.now().toISOString();
    database
      .prepare(
        `update web_builds set status = ?, log = ?, duration_ms = ?, error_file = ?,
                finished_at = ?
          where id = ? and status = 'running'`,
      )
      .run(
        outcome.status,
        outcome.log.slice(0, LOG_LIMIT),
        outcome.durationMs,
        outcome.errorFile ?? null,
        timestamp,
        build.id,
      );
    const released = database
      .prepare('select id from web_releases where site_id = ? limit 1')
      .get(build.site_id) as { id: string } | undefined;
    database
      .prepare('update web_sites set status = ?, updated_at = ? where id = ?')
      .run(
        outcome.status === 'ok' ? (released ? 'live' : 'draft') : 'failed',
        timestamp,
        build.site_id,
      );
    if (outcome.status === 'ok') applyRetention(database, build.site_id);
    runtime.onBuildSettled?.(tenantId, build.site_id);
  }

  /** Markdown per route: the plan carries titles, the brief carries the text. */
  function writeContent(target: string, site: SiteRow, database: Db): void {
    const pagesDir = join(target, 'content', 'pages');
    rmSync(pagesDir, { recursive: true, force: true });
    mkdirSync(pagesDir, { recursive: true, mode: 0o700 });

    const pages = database
      .prepare(
        'select route, title, body_md from web_site_pages where site_id = ? order by route, id',
      )
      .all(site.id) as Array<{ route: string; title: string; body_md: string | null }>;
    const job = database
      .prepare(
        `select brief_json, plan_json from web_ai_jobs
          where site_id = ? and status = 'ok' order by created_at desc limit 1`,
      )
      .get(site.id) as Pick<JobRow, 'brief_json' | 'plan_json'> | undefined;
    const brief = job ? (JSON.parse(job.brief_json) as { goal?: string }) : {};
    const plan = job?.plan_json ? (JSON.parse(job.plan_json) as { summary?: string }) : {};
    const paragraph = [plan.summary, brief.goal]
      .map((value) => (typeof value === 'string' ? value.trim() : ''))
      .find((value) => value.length > 0);
    const body = paragraph ?? 'Diese Seite wird noch mit Inhalten gefüllt.';
    // The AI writes Markdown per page; the brief is only the fallback for a
    // route that was added by hand and has no text yet.
    const bodyOf = (page: { body_md: string | null }): string => {
      const text = (page.body_md ?? '').trim();
      return text.length > 0 ? text : body;
    };

    if (pages.length === 0) {
      writeFileSync(
        join(pagesDir, 'index.md'),
        `---\ntitle: ${quoteFrontmatter(site.name)}\norder: 0\n---\n\n${body}\n`,
        { mode: 0o600 },
      );
    }
    pages.forEach((page, index) => {
      const segments = page.route.split('/').filter(Boolean);
      const file =
        segments.length === 0 ? join(pagesDir, 'index.md') : join(pagesDir, ...segments) + '.md';
      mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(
        file,
        `---\ntitle: ${quoteFrontmatter(page.title)}\norder: ${index + 1}\n---\n\n${bodyOf(page)}\n`,
        { mode: 0o600 },
      );
    });
    writeFileSync(
      join(target, 'content', 'site.json'),
      `${JSON.stringify({ name: site.name, tagline: body }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  function specOfRow(row: DesignSpecRow): DesignSpecResult {
    return readDesignSpec({
      product_md: row.product_md,
      design_md: row.design_md,
      design_json: row.design_json,
    });
  }

  function prepareSource(tenantId: string, build: BuildRow, site: SiteRow, database: Db): string {
    const root = sitePath(tenantId, build.id);
    const source = join(root, 'src');
    rmSync(root, { recursive: true, force: true });
    mkdirSync(source, { recursive: true, mode: 0o700 });
    for (const entry of readdirSync(templateDir)) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.astro') continue;
      cpSync(join(templateDir, entry), join(source, entry), { recursive: true });
    }
    // The image carries the template's dependencies; the build never runs
    // `npm ci`, so it needs no registry and no network.
    symlinkSync(join(buildsRoot, 'node_modules'), join(source, 'node_modules'), 'dir');
    writeContent(source, site, database);
    writeDesign(source, build, database);
    mkdirSync(join(root, 'tmp'), { recursive: true, mode: 0o700 });
    return source;
  }

  /**
   * Writes the three design files. A build pinned to a spec renders that
   * design; a build without one gets the template's own palette, byte for byte
   * the CSS the template shipped before design specs existed.
   */
  function writeDesign(target: string, build: BuildRow, database: Db): void {
    const row = build.design_spec_id
      ? (database
          .prepare('select * from web_design_specs where id = ?')
          .get(build.design_spec_id) as DesignSpecRow | undefined)
      : undefined;
    // A pinned version that vanished is a broken build, not a silent fallback:
    // the person who queued it asked for that design.
    if (build.design_spec_id && !row) {
      throw new Error(`Design-Version ${build.design_spec_id} fehlt.`);
    }
    const overlay = buildDesignOverlay(row ? specOfRow(row) : null);
    for (const [path, content] of [
      [DESIGN_CSS_PATH, overlay.css],
      [DESIGN_JSON_PATH, overlay.designJson],
      [DESIGN_CONTENT_PATH, overlay.contentJson],
    ] as const) {
      const file = join(target, ...path);
      mkdirSync(join(file, '..'), { recursive: true, mode: 0o700 });
      writeFileSync(file, content, { mode: 0o600 });
    }
  }

  function runBuild(tenantId: string, database: Db, build: BuildRow): Promise<void> {
    return new Promise((resolve) => {
      const site = database
        .prepare('select * from web_sites where id = ?')
        .get(build.site_id) as SiteRow;
      const started = Date.now();
      let source: string;
      try {
        source = prepareSource(tenantId, build, site, database);
      } catch (error) {
        finish(tenantId, database, build, {
          status: 'failed',
          log: `Vorbereitung fehlgeschlagen: ${(error as Error).message}`,
          durationMs: 0,
        });
        resolve();
        return;
      }

      const root = sitePath(tenantId, build.id);
      const astro = join(buildsRoot, 'node_modules', 'astro', 'astro.js');
      const args = [
        '--permission',
        `--allow-fs-read=${buildsRoot}`,
        `--allow-fs-read=/run`,
        '--allow-fs-read=/proc/version',
        '--allow-fs-read=/proc/sys/fs/binfmt_misc',
        `--allow-fs-write=${root}`,
        // Vite and esbuild start helpers, and Rollup loads its native parser.
        // Neither reaches outside the read allowlist, so the line that matters —
        // the tenant databases — is still closed.
        '--allow-child-process',
        '--allow-worker',
        '--allow-addons',
        '--max-old-space-size=512',
        astro,
        'build',
        '--no-telemetry',
      ];
      let child: ChildProcess;
      try {
        child = spawn(process.execPath, args, {
          cwd: source,
          // Own process group: Astro spawns esbuild and Rollup helpers, and
          // killing only the parent leaves those children running with the
          // build's memory and its write permission.
          detached: true,
          env: {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            HOME: root,
            TMPDIR: join(root, 'tmp'),
            NODE_ENV: 'production',
            ASTRO_TELEMETRY_DISABLED: '1',
            SF_SITE_CACHE: join(root, 'vite-cache'),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish(tenantId, database, build, {
          status: 'failed',
          log: `Start fehlgeschlagen: ${(error as Error).message}`,
          durationMs: Date.now() - started,
        });
        resolve();
        return;
      }

      children.set(build.id, child);
      const chunks: string[] = [];
      let size = 0;
      const collect = (chunk: Buffer) => {
        if (size >= LOG_LIMIT * 2) return;
        const text = chunk.toString('utf8');
        size += text.length;
        chunks.push(text);
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);

      let timedOut = false;
      const limit = setTimeout(() => {
        timedOut = true;
        // A detached child leads its own group, so the negative pid reaches the
        // esbuild and Rollup helpers too.
        killTree(child, 'SIGKILL');
      }, timeoutMs);

      const settle = (code: number | null, signal: NodeJS.Signals | null) => {
        // Kernel `onClose` hooks run LIFO, so the database handles this build
        // writes to can already be closed when the child ends during a deploy.
        // Nothing here is worth an uncaught exception, so the whole write path
        // is guarded and a closed database only costs the row.
        try {
          settleRow(code, signal);
        } catch (error) {
          log.error({ err: error, buildId: build.id }, 'site build could not be settled');
        } finally {
          resolve();
        }
      };

      const settleRow = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(limit);
        children.delete(build.id);
        const durationMs = Date.now() - started;
        const output = chunks.join('').slice(-LOG_LIMIT);
        const cancelled =
          (
            database.prepare('select status from web_builds where id = ?').get(build.id) as
              { status: string } | undefined
          )?.status === 'cancelled';
        if (cancelled) {
          // Cancel already wrote the row; only the files are left to clear.
          rmSync(root, { recursive: true, force: true });
          return;
        }
        if (code === 0 && !timedOut) {
          const dist = join(source, 'dist');
          const artifact = join(root, 'dist');
          let stats: ArtifactStats | null = null;
          let errorFile: string | null = null;
          // Astro reports success for an empty project; a site without a home
          // page is not a site, so the artifact must carry `index.html`.
          if (existsSync(join(dist, 'index.html'))) {
            renameSync(dist, artifact);
            stats = measure(artifact);
            database
              .prepare(
                `insert into web_build_artifacts
                   (build_id, site_id, artifact_dir, files, bytes, hash, created_at)
                 values (?, ?, ?, ?, ?, ?, ?)
                 on conflict(build_id) do update set files = excluded.files,
                   bytes = excluded.bytes, hash = excluded.hash`,
              )
              .run(
                build.id,
                build.site_id,
                artifact,
                stats.files,
                stats.bytes,
                stats.hash,
                runtime.now().toISOString(),
              );
          } else {
            errorFile = 'index.html fehlt nach dem Build';
          }
          finish(tenantId, database, build, {
            status: stats ? 'ok' : 'failed',
            log: output,
            durationMs,
            errorFile,
          });
          // The source copy is dead weight once the artifact exists.
          rmSync(source, { recursive: true, force: true });
        } else {
          const reason = timedOut
            ? `Zeitlimit von ${Math.round(timeoutMs / 1000)} s überschritten.`
            : signal
              ? `Build abgebrochen (${signal}).`
              : `Build fehlgeschlagen (Code ${code}).`;
          finish(tenantId, database, build, {
            status: 'failed',
            log: `${reason}\n${output}`.slice(0, LOG_LIMIT),
            durationMs,
          });
          rmSync(source, { recursive: true, force: true });
        }
      };

      child.on('error', () => settle(null, null));
      child.on('close', (code, signal) => settle(code, signal));
    });
  }

  async function drain(): Promise<void> {
    if (running || closed) return;
    if (!ready) {
      // Keep polling instead of falling silent: an image that brings the missing
      // dependencies must be enough, without waiting for the next restart. The
      // poll has to re-check, though - `ready` was only ever set at construction,
      // so the loop promised something it could not deliver.
      prepareRoot();
      if (!ready) {
        schedule(1_000);
        return;
      }
      log.info({}, 'site build worker is ready after all');
    }
    running = true;
    let pending = false;
    try {
      // Builds first: a build is what a person is waiting for.
      for (;;) {
        if (closed) break;
        const next = findQueued();
        if (!next) break;
        const database = runtime.tenantDb(next.tenantId);
        if (!markRunning(database, next.build)) continue;
        await runBuild(next.tenantId, database, next.build);
      }
      for (;;) {
        if (closed) break;
        const nextJob = findQueuedJob();
        if (!nextJob) break;
        await runtime.runJob(nextJob.tenantId, nextJob.job);
      }
      // Inside the guard on purpose: this used to sit after the `finally`, where a
      // throwing lookup escaped `drain` and became an unhandled rejection that
      // ended the API process.
      if (!closed) pending = findQueued() !== null || findQueuedJob() !== null;
    } catch (error) {
      log.error({ err: error }, 'site build worker failed');
    } finally {
      running = false;
      if (pending) schedule(250);
    }
  }

  function schedule(delayMs: number): void {
    if (closed || timer) return;
    timer = setTimeout(() => {
      timer = null;
      // `drain` catches its own work, but a rejection here would surface as an
      // unhandled rejection and end the API process; a build is never worth that.
      void drain().catch((error: unknown) => log.error({ err: error }, 'site worker run failed'));
    }, delayMs);
    timer.unref();
  }

  function kick(): void {
    if (!enabled || running || closed) return;
    if (!ready) {
      // One warning per process, then the poll from `drain` takes over: a queued
      // build is not lost, it waits for a worker that can run it.
      if (!warnedUnready) {
        warnedUnready = true;
        log.warn({ reason: readyReason }, 'site build requested without a usable worker');
      }
      schedule(1_000);
      return;
    }
    schedule(0);
  }

  /** Signals a build and the helpers it spawned, not just the parent process. */
  function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }

  function cancel(buildId: string): boolean {
    const child = children.get(buildId);
    if (!child) return false;
    killTree(child, 'SIGTERM');
    setTimeout(() => killTree(child, 'SIGKILL'), 3_000).unref();
    return true;
  }

  function artifactDir(tenantId: string, buildId: string): string | null {
    const database = runtime.tenantDb(tenantId);
    const row = database
      .prepare('select artifact_dir from web_build_artifacts where build_id = ?')
      .get(buildId) as { artifact_dir: string } | undefined;
    if (!row) return null;
    return existsSync(join(row.artifact_dir, 'index.html')) ? row.artifact_dir : null;
  }

  function artifactStats(tenantId: string, buildId: string): ArtifactStats | null {
    const dir = artifactDir(tenantId, buildId);
    if (!dir) return null;
    try {
      return measure(dir);
    } catch {
      return null;
    }
  }

  if (enabled) prepareRoot();
  if (enabled && ready) {
    for (const tenant of runtime.ctx.tenants()) {
      if (tenant.status !== 'active') continue;
      try {
        sweep(runtime.tenantDb(tenant.id));
      } catch (error) {
        log.error({ err: error, tenantId: tenant.id }, 'build sweep failed');
      }
    }
    schedule(1_000);
  }
  if (enabled && !ready) log.warn({ reason: readyReason }, 'site build worker disabled');

  function removeSiteFiles(tenantId: string, siteId: string): void {
    const directories = new Set<string>();
    try {
      const database = runtime.tenantDb(tenantId);
      const rows = database
        .prepare('select artifact_dir from web_build_artifacts where site_id = ?')
        .all(siteId) as Array<{ artifact_dir: string }>;
      for (const row of rows) directories.add(row.artifact_dir);
      const builds = database
        .prepare('select id from web_builds where site_id = ?')
        .all(siteId) as Array<{ id: string }>;
      for (const build of builds) directories.add(sitePath(tenantId, build.id));
    } catch (error) {
      log.error({ err: error, tenantId, siteId }, 'site files could not be located');
    }
    // The site directory holds the per-build directories; removing it covers
    // builds whose rows are already gone.
    directories.add(join(buildsRoot, tenantId, siteId));
    for (const directory of directories) {
      // Only inside the builds root: a corrupted row must never delete anything else.
      const relative = directory.slice(buildsRoot.length);
      if (!directory.startsWith(buildsRoot) || relative.length === 0 || relative.includes('..')) {
        log.error({ directory, siteId }, 'refused to remove a directory outside the build root');
        continue;
      }
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        log.warn({ err: error, directory }, 'site files could not be removed');
      }
    }
  }

  return {
    kick,
    cancel,
    artifactDir,
    artifactStats,
    removeSiteFiles,
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      for (const child of [...children.values()]) {
        // `killTree` ends the child; its `close` handler still runs and settles
        // the row, which is why it is guarded. Stripping the listeners here used
        // to remove exactly that handler and the `error` fallback, so `settle`
        // never ran and its promise never resolved.
        killTree(child, 'SIGKILL');
      }
    },
  };
}

/** Files, bytes and a stable digest of the artifact, used to prove a release. */
export function measure(root: string): ArtifactStats {
  let files = 0;
  let bytes = 0;
  const hash = createHash('sha256');
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name);
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(full, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      files += 1;
      const info = statSync(full);
      bytes += info.size;
      hash.update(relative);
      hash.update(readFileSync(full));
    }
  };
  walk(root, '');
  return { files, bytes, hash: hash.digest('hex') };
}
