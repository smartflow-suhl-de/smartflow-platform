import type { Db } from '../../kernel/db.ts';
import { invalidState } from '../../kernel/errors.ts';
import { newId } from '../../kernel/ids.ts';
import { FieldError } from '../../shared/contract.ts';
import { latestDesignSpec } from './design-specs.ts';
import type { BuildRow } from './store.ts';

/**
 * The one place a build is queued.
 *
 * It exists because there used to be two: the route pinned the design version and
 * the automatic build after an AI run did not, so every AI build rendered the
 * template palette and a published site silently lost its design. Which version a
 * build uses is not a per-caller decision.
 */
export function queueBuild(
  database: Db,
  options: {
    siteId: string;
    trigger: 'manual' | 'ai';
    /** An explicitly requested version; `undefined` means "the newest one". */
    designSpecId?: string;
    now: string;
    /**
     * Called when a build is already queued or running. The route answers 409 and
     * returns; the automatic build after an AI run must stay quiet, so the caller
     * decides what "active" means and this function reports whether to stop.
     */
    onActive: () => void;
  },
): BuildRow {
  const active = database
    .prepare(
      "select id from web_builds where site_id = ? and status in ('queued','running') limit 1",
    )
    .get(options.siteId) as { id: string } | undefined;
  if (active) {
    options.onActive();
    return database.prepare('select * from web_builds where id = ?').get(active.id) as BuildRow;
  }

  let designSpecId: string | null = null;
  if (options.designSpecId !== undefined) {
    const row = database
      .prepare('select id from web_design_specs where id = ? and site_id = ?')
      .get(options.designSpecId, options.siteId) as { id: string } | undefined;
    if (!row) {
      // A version of another site is a 422 and not a 404: the caller sent a body
      // that cannot be used, and the id must not reveal anything.
      throw new FieldError({
        design_spec_id: 'Diese Design-Version gehört nicht zu dieser Website.',
      });
    }
    designSpecId = row.id;
  } else {
    designSpecId = latestDesignSpec(database, options.siteId)?.id ?? null;
  }

  const id = newId('bld');
  database
    .prepare(
      `insert into web_builds (id, site_id, trigger, status, design_spec_id, created_at)
       values (?, ?, ?, 'queued', ?, ?)`,
    )
    .run(id, options.siteId, options.trigger, designSpecId, options.now);
  return database.prepare('select * from web_builds where id = ?').get(id) as BuildRow;
}

/** The automatic build's answer to "already running": stay quiet and skip. */
export function skipWhenActive(): never {
  throw invalidState('A build for this website is already running.');
}

/**
 * The build that follows a finished AI run.
 *
 * It exists as its own function because it is the second caller, and the second
 * caller is what went wrong: the route pinned the design version and this path did
 * not, so every AI build rendered the template palette and a published site lost
 * the design the customer had approved.
 *
 * Nothing to do when a build is already queued or running; that build will pick
 * up the new pages anyway.
 */
export function queueAiBuild(
  database: Db,
  options: { siteId: string; now: string },
): BuildRow | null {
  const active = database
    .prepare(
      "select id from web_builds where site_id = ? and status in ('queued','running') limit 1",
    )
    .get(options.siteId) as { id: string } | undefined;
  if (active) return null;
  return queueBuild(database, {
    siteId: options.siteId,
    trigger: 'ai',
    now: options.now,
    onActive: () => {},
  });
}
