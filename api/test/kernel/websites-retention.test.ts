import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { applyRetentionRows } from '../../src/plugins/websites/build-worker.ts';

/**
 * Retention has to be able to delete a build that a *superseded* release still
 * names, or nothing is ever deleted again: every publish protects one more build,
 * the oldest design version stays referenced forever and its delete route keeps
 * answering "a build was made from this design version".
 *
 * The function is pure database work, so this test builds the smallest schema it
 * needs instead of booting the whole app.
 */
function database(): DatabaseSync {
  const file = join(mkdtempSync(join(tmpdir(), 'sf-retention-')), 'tenant.sqlite');
  const db = new DatabaseSync(file);
  db.exec('pragma foreign_keys = ON');
  db.exec(`
    create table web_sites (
      id text primary key,
      status text not null,
      updated_at text
    );
    create table web_builds (
      id text primary key,
      site_id text not null references web_sites(id) on delete cascade,
      status text not null,
      created_at text not null,
      design_spec_id text
    );
    create table web_build_artifacts (
      build_id text primary key references web_builds(id) on delete cascade,
      artifact_dir text not null
    );
    create table web_releases (
      id text primary key,
      site_id text not null references web_sites(id) on delete cascade,
      build_id text not null references web_builds(id) on delete cascade,
      version text not null,
      published_at text not null
    );
    create table web_approvals (
      id text primary key,
      site_id text not null references web_sites(id) on delete cascade,
      build_id text not null references web_builds(id) on delete cascade,
      state text not null
    );
  `);
  db.prepare("insert into web_sites (id, status) values ('sit_1', 'live')").run();
  return db;
}

function addBuild(db: DatabaseSync, index: number): string {
  const id = `bld_${String(index).padStart(2, '0')}`;
  db.prepare(
    `insert into web_builds (id, site_id, status, created_at, design_spec_id)
     values (?, 'sit_1', 'ok', ?, ?)`,
  ).run(id, `2026-01-01T00:00:${String(index).padStart(2, '0')}Z`, `spc_${index}`);
  return id;
}

function addRelease(db: DatabaseSync, buildId: string, version: number): void {
  db.prepare(
    `insert into web_releases (id, site_id, build_id, version, published_at)
     values (?, 'sit_1', ?, ?, ?)`,
  ).run(
    `rel_${buildId}`,
    buildId,
    `v${version}`,
    `2026-01-01T00:00:${String(version).padStart(2, '0')}Z`,
  );
}

function buildIds(db: DatabaseSync): string[] {
  return (db.prepare('select id from web_builds order by id').all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
}

test('a superseded release does not make its build undeletable', () => {
  const db = database();
  // Forty-one versions, each with its own release: the deadlock the review found.
  const builds: string[] = [];
  for (let index = 0; index < 41; index += 1) {
    const id = addBuild(db, index);
    builds.push(id);
    addRelease(db, id, index);
  }
  const oldest = builds[0] ?? '';
  const newest = builds[builds.length - 1] ?? '';

  applyRetentionRows(db as never, 'sit_1', 3);

  const left = buildIds(db);
  // The live release is kept, plus two newer builds: the oldest version is gone.
  assert.equal(left.includes(oldest), false, 'the oldest build stays referenced forever');
  assert.equal(left.includes(newest), true, 'the live build must survive content retention');
  assert.ok(left.length <= 3 + 1, `too many builds kept: ${left.join(', ')}`);
  // Its release row went with it, so the version list cannot name a dead build.
  const stale = db
    .prepare(
      'select count(*) as count from web_releases where build_id not in (select id from web_builds)',
    )
    .get() as { count: number };
  assert.equal(stale.count, 0);
});

test('an open approval still protects its build and the live release keeps its place', () => {
  const db = database();
  for (let index = 0; index < 6; index += 1) {
    const id = addBuild(db, index);
    addRelease(db, id, index);
  }
  // A link under review must keep working after the next rebuild.
  db.prepare(
    `insert into web_approvals (id, site_id, build_id, state)
     values ('apr_1', 'sit_1', 'bld_05', 'open')`,
  ).run();

  applyRetentionRows(db as never, 'sit_1', 1);

  const left = buildIds(db);
  assert.equal(left.includes('bld_05'), true, 'an open approval lost its build');
  // The newest release stays live and nothing older is protected.
  assert.equal(left.includes('bld_00'), false);
  const live = db.prepare('select build_id from web_releases where version = ?').get('v5') as
    { build_id: string } | undefined;
  assert.ok(live, 'the live release row was deleted');
  assert.equal(
    (
      db.prepare('select count(*) as count from web_builds where id = ?').get(live.build_id) as {
        count: number;
      }
    ).count,
    1,
    'the live release points at a deleted build',
  );
});
