import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { Db } from '../../src/kernel/db.ts';
import { guarded } from '../../src/plugins/websites/guarded.ts';
import {
  dependencyStamp,
  prepareBuildRoot,
  quoteFrontmatter,
} from '../../src/plugins/websites/build-worker.ts';
import {
  collectUsedPorts,
  previewCookie,
  resolveArtifactFile,
} from '../../src/plugins/websites/delivery.ts';

/**
 * The small pure decisions of the build worker: none of them needs a build, but
 * every one of them has already been wrong once.
 */

test('a preview cookie belongs to one site, not to the whole host', () => {
  const first = previewCookie('site_abc123');
  const second = previewCookie('site_def456');
  assert.notEqual(first, second);
  // A cookie jar matches on the exact name; two sites share the host but not the
  // cookie, so opening one preview must not silently swap the other.
  assert.ok(first.startsWith('sf_preview_'));
  assert.equal(previewCookie('site_abc123'), first);
  // A name that would break the header is not allowed through verbatim.
  assert.ok(/^[a-zA-Z0-9_]+$/.test(previewCookie('site_a;b c')));
});

test('a title from the model cannot break out of the frontmatter', () => {
  const safe = quoteFrontmatter('Hotel "Zum Anker"\norder: 99\nevil: yes');
  assert.ok(!safe.includes('\n'), 'a frontmatter scalar must stay on one line');
  assert.equal(safe, '"Hotel \\"Zum Anker\\" order: 99 evil: yes"');

  const windows = quoteFrontmatter('Zeile eins\r\nZeile zwei');
  assert.ok(!windows.includes('\r'));

  const quoted = quoteFrontmatter('Rückschritt\\und "Quote"');
  assert.ok(quoted.includes('\\\\'), 'a backslash must be escaped');
});

test('a dependency tree that cannot be read never looks up to date', () => {
  const missing = join(tmpdir(), 'sf-does-not-exist-deps');
  assert.equal(dependencyStamp(missing), '');

  const root = mkdtempSync(join(tmpdir(), 'sf-deps-'));
  const write = (name: string, version: string) => {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, 'package.json'), JSON.stringify({ name, version }));
  };
  write('astro', '4.16.0');
  const stamped = dependencyStamp(root);
  assert.equal(stamped, 'astro@4.16.0');

  // A new version in the template has to change the stamp, otherwise a stale
  // `node_modules` in the volume is trusted forever.
  write('astro', '5.0.0');
  assert.notEqual(dependencyStamp(root), stamped);
  assert.equal(dependencyStamp(root), 'astro@5.0.0');
});

test('a template without dependencies disables builds but not the API', () => {
  const buildsRoot = mkdtempSync(join(tmpdir(), 'sf-builds-'));
  const templateDir = join(tmpdir(), 'sf-template-empty');
  const log = {
    errors: [] as unknown[],
    warns: [] as unknown[],
    error(bindings: Record<string, unknown>, message: string) {
      this.errors.push(message);
    },
    warn(bindings: Record<string, unknown>, message: string) {
      this.warns.push(message);
    },
  };
  // A broken template used to throw out of `cpSync` at boot and take the whole
  // process down. It must come back as "not ready", with a reason.
  const prepared = prepareBuildRoot({ buildsRoot, templateDir, log });
  assert.equal(prepared.ready, false);
  assert.match(prepared.reason, /Abhängigkeiten/);
  assert.deepEqual(log.errors, ['site build dependencies unavailable']);
  // The rest of the tree is still prepared, so a later start with a good image
  // only has to copy.
  assert.ok(existsSync(join(buildsRoot, 'tsconfig.json')));
});

test('a prepared builds tree is ready and stays ready', () => {
  const buildsRoot = mkdtempSync(join(tmpdir(), 'sf-builds-'));
  const templateDir = mkdtempSync(join(tmpdir(), 'sf-template-'));
  mkdirSync(join(templateDir, 'node_modules', 'astro'), { recursive: true });
  writeFileSync(
    join(templateDir, 'node_modules', 'astro', 'package.json'),
    JSON.stringify({ name: 'astro', version: '4.16.0' }),
  );
  const log = {
    errors: [] as unknown[],
    warns: [] as unknown[],
    error(bindings: Record<string, unknown>, message: string) {
      this.errors.push(message);
    },
    warn(bindings: Record<string, unknown>, message: string) {
      this.warns.push(message);
    },
  };
  assert.equal(prepareBuildRoot({ buildsRoot, templateDir, log }).ready, true);
  assert.ok(existsSync(join(buildsRoot, 'node_modules', 'astro', 'package.json')));
  // Second boot: nothing to copy, nothing to complain about.
  assert.equal(prepareBuildRoot({ buildsRoot, templateDir, log }).ready, true);
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.warns, []);
});

test('a symlink in the artifact directory does not leave the site', () => {
  const root = mkdtempSync(join(tmpdir(), 'sf-artifacts-'));
  writeFileSync(join(root, 'index.html'), '<h1>Hotel</h1>');
  const secret = join(mkdtempSync(join(tmpdir(), 'sf-secret-')), 'seekrit.txt');
  writeFileSync(secret, 'GEHEIM');
  symlinkSync(secret, join(root, 'link.txt'));
  // A symlinked *directory* that leaves the root is the same escape one level up.
  symlinkSync(dirname(secret), join(root, 'outside'));

  assert.equal(resolveArtifactFile(root, '/index.html'), realpathSync(join(root, 'index.html')));
  assert.equal(resolveArtifactFile(root, '/link.txt'), null);
  assert.equal(resolveArtifactFile(root, '/outside/seekrit.txt'), null);
  // The plain traversal check keeps working.
  assert.equal(resolveArtifactFile(root, '/../../etc/passwd'), null);
  assert.equal(resolveArtifactFile(root, '/missing.html'), null);
});

test('a suspended tenant is not scanned for ports, and its refusal is not its own', () => {
  const tenants = [
    { id: 'ten_suspended', status: 'suspended' },
    { id: 'ten_active', status: 'active' },
  ];
  const opened: string[] = [];
  const log = {
    errors: [] as unknown[],
    error(bindings: Record<string, unknown>, message: string) {
      this.errors.push(message);
    },
  };
  const used = collectUsedPorts(
    tenants,
    (id) => {
      opened.push(id);
      if (id === 'ten_suspended') throw new Error('tenant_suspended');
      return {
        prepare: () => ({ all: () => [{ internal_port: 8801 }, { internal_port: 8803 }] }),
      } as unknown as Db;
    },
    log,
  );
  // Before the fix the suspended database was opened, threw, and the caller
  // answered the *active* tenant's request with 403 tenant_suspended.
  assert.deepEqual(opened, ['ten_active']);
  assert.deepEqual([...used].sort(), [8801, 8803]);
  assert.deepEqual(log.errors, []);
});

test('a port scan survives a database that fails anyway', () => {
  const log = {
    errors: [] as unknown[],
    error(bindings: Record<string, unknown>, message: string) {
      this.errors.push(message);
    },
  };
  const used = collectUsedPorts(
    [
      { id: 'ten_broken', status: 'active' },
      { id: 'ten_ok', status: 'active' },
    ],
    (id) => {
      if (id === 'ten_broken') throw new Error('database is locked');
      return { prepare: () => ({ all: () => [{ internal_port: 8802 }] }) } as unknown as Db;
    },
    log,
  );
  assert.deepEqual([...used], [8802]);
  assert.equal(log.errors.length, 1);
});

test('a callback that runs where a throw would end the process is contained', () => {
  const log = {
    errors: [] as unknown[],
    error(bindings: Record<string, unknown>, message: string) {
      this.errors.push(message);
    },
  };
  // `onBuildSettled` runs from a child process' `close` handler; an AppError
  // there used to end the API with exit code 1.
  guarded(
    'build settled site_x',
    () => {
      throw new Error('The tenant is suspended.');
    },
    log,
  );
  assert.equal(log.errors.length, 1);
  // A success path passes straight through.
  let ran = false;
  guarded(
    'build settled site_y',
    () => {
      ran = true;
    },
    log,
  );
  assert.equal(ran, true);
});
