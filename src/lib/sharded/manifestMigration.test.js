import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';

import { backfillManifests, exportManifests, pruneManifests, verifyManifests } from './manifestMigration.js';
import { rowToRecord } from './manifestRows.js';
import { useManifestStore } from './manifestSwitch.js';
import { manifestFilePath, readManifestRecord, serializeManifestRecord, writeManifestRecord } from './manifestStore.js';
import { deploySharded, removeSharded } from './shardedDeploy.js';
import { deployThreeWithFiles, TEST_SHARD as SHARD, withSites } from './shardedDeploy.testkit.js';

const sites = { a: { 'index.html': 'A', 'img/x.png': 'x' }, b: { 'index.html': 'B' }, c: { 'index.html': 'C' } };

const rowCount = async (db) => (await db.query('SELECT COUNT(*) AS n FROM demo_manifests'))[0].n;
const actions = (plan) => Object.fromEntries(plan.entries.map(({ slug, action, problem }) => [slug, problem ? `${action}: ${problem}` : action]));

test('backfill dry run reports per placed slug, lists mismatches and orphans, writes nothing', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployThreeWithFiles(dirs, state);
    const gamma = readManifestRecord(state.manifestsDir, SHARD, 'gamma');
    writeManifestRecord(state.manifestsDir, { ...gamma, deployedAt: '2000-01-01T00:00:00.000Z' });
    writeManifestRecord(state.manifestsDir, { ...gamma, slug: 'ghost', files: {} });
    await db.query("INSERT INTO demo_placements (slug, shard, lead_id, file_count, updated_at, fingerprint) VALUES ('nofile', ?, NULL, 1, 'x', 'f'), ('dark', ?, NULL, 1, 'x', 'offline')", [SHARD, SHARD]);

    const plan = await backfillManifests(store);
    assert.equal(plan.mode, 'dry-run');
    const updatedAt = (await db.query("SELECT updated_at FROM demo_placements WHERE slug = 'gamma'"))[0].updated_at;
    assert.deepEqual(actions(plan), {
      alpha: 'insert',
      beta: 'insert',
      gamma: `skip: deployed_at 2000-01-01T00:00:00.000Z differs from D1 ${updatedAt}`,
      nofile: 'skip: no manifest file',
    });
    assert.deepEqual(plan.orphans, { files: [{ shard: SHARD, slug: 'ghost' }], rows: [] });
    assert.deepEqual(plan.offline, [{ shard: SHARD, slug: 'dark' }]);
    assert.equal(await rowCount(db), 0);
  }));

test('backfill --apply writes the matching files, is idempotent, and a placement changed meanwhile is a conflict', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployThreeWithFiles(dirs, state);
    const batch = db.batch;
    db.batch = async (statements) => {
      if (statements[0].params[0] === 'gamma') await db.query("UPDATE demo_placements SET updated_at = 'later' WHERE slug = 'gamma'");
      return batch(statements);
    };
    const applied = await backfillManifests({ ...store, apply: true });
    db.batch = batch;
    assert.deepEqual(applied.summary.results, { written: 2, conflict: 1 });
    assert.equal(await rowCount(db), 2);

    await db.query("UPDATE demo_placements SET updated_at = ? WHERE slug = 'gamma'", [readManifestRecord(state.manifestsDir, SHARD, 'gamma').deployedAt]);
    const rerun = await backfillManifests({ ...store, apply: true });
    assert.deepEqual(actions(rerun), { alpha: 'unchanged', beta: 'unchanged', gamma: 'insert' });
    assert.deepEqual(rerun.summary.results, { written: 1 });
    assert.deepEqual(actions(await backfillManifests(store)), { alpha: 'unchanged', beta: 'unchanged', gamma: 'unchanged' });
  }));

test('verify: rows reproduce every placed file byte for byte and every shard aggregate; differences fail, orphans do not', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployThreeWithFiles(dirs, state);
    assert.equal((await verifyManifests(store)).ok, false);
    await backfillManifests({ ...store, apply: true });

    const report = await verifyManifests(store);
    assert.equal(report.ok, true);
    assert.deepEqual(report.summary, { slugs: 3, identical: 3, shards: 1, shardsMatching: 1, offline: 0, orphanFiles: 0, orphanRows: 0 });
    assert.equal(report.shards[0].files.hash, report.shards[0].d1.hash);
    assert.equal(report.shards[0].files.files, 4);

    writeManifestRecord(state.manifestsDir, { ...readManifestRecord(state.manifestsDir, SHARD, 'beta'), slug: 'gone' });
    await db.query("INSERT INTO demo_manifests SELECT 'gone2', shard, lead_id, file_count, fingerprint, deployed_at, deployment_url, files FROM demo_manifests WHERE slug = 'beta'");
    const withOrphans = await verifyManifests(store);
    assert.equal(withOrphans.ok, true);
    assert.deepEqual(withOrphans.orphans, { files: [{ shard: SHARD, slug: 'gone' }], rows: [{ shard: SHARD, slug: 'gone2' }] });

    await db.query("UPDATE demo_manifests SET deployment_url = 'https://other' WHERE slug = 'beta'");
    await db.query("DELETE FROM demo_manifests WHERE slug = 'gamma'");
    const broken = await verifyManifests(store);
    assert.equal(broken.ok, false);
    assert.deepEqual(broken.mismatched.map(({ slug, result }) => `${slug}: ${result}`), ['beta: differs', 'gamma: row missing']);
    assert.deepEqual(broken.shards[0].d1.stale, ['gamma: no manifest row in D1']);
  }));

test('one row with invalid JSON is named by verify and export; the rest still compare', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployThreeWithFiles(dirs, state);
    await backfillManifests({ ...store, apply: true });
    await db.query("UPDATE demo_manifests SET files = '{broken' WHERE slug = 'beta'");
    const report = await verifyManifests(store);
    assert.equal(report.ok, false);
    assert.deepEqual(report.mismatched.map(({ slug, result }) => `${slug}: ${result}`), ['beta: invalid']);
    assert.equal(report.summary.identical, 2);
    const exported = await exportManifests(store);
    assert.match(actions(exported).beta, /^skip: invalid manifest row/);
    assert.equal(exported.complete, false);
  }));

test('the way back after d1 deploys and a d1 removal: export, prune the orphan file, verify ok, use files', () =>
  withSites(sites, async (dirs, state) => {
    const { db, options, store } = await deployThreeWithFiles(dirs, state);
    await backfillManifests({ ...store, apply: true });
    await useManifestStore({ ...store, target: 'd1', apply: true });
    const d1Options = { ...options, manifestStore: 'd1' };
    await deploySharded({ dir: dirs.a, slug: 'alpha', ...d1Options });
    await removeSharded({ slug: 'gamma', ...d1Options });
    unlinkSync(manifestFilePath(state.manifestsDir, SHARD, 'beta'));

    const dry = await exportManifests(store);
    assert.deepEqual(dry.summary, { placed: 2, write: 2, offline: 0, orphanFiles: 1, orphanRows: 0 });
    assert.equal(dry.complete, false);
    await assert.rejects(useManifestStore({ ...store, target: 'files', apply: true }), { code: 'MANIFEST_SWITCH_REFUSED' });

    assert.equal((await exportManifests({ ...store, apply: true })).complete, true);
    const [row] = await db.query("SELECT * FROM demo_manifests WHERE slug = 'alpha'");
    assert.equal(readFileSync(manifestFilePath(state.manifestsDir, SHARD, 'alpha'), 'utf8'), serializeManifestRecord(rowToRecord(row)));
    assert.equal((await verifyManifests(store)).ok, true);
    assert.deepEqual((await pruneManifests(store)).orphans.files, [{ shard: SHARD, slug: 'gamma' }]);
    await pruneManifests({ ...store, apply: true });
    assert.equal(existsSync(manifestFilePath(state.manifestsDir, SHARD, 'gamma')), false);

    assert.equal((await useManifestStore({ ...store, target: 'files', apply: true })).store, 'files');
    const back = await deploySharded({ dir: dirs.b, slug: 'beta', ...options });
    assert.equal(back.skipped.length, 0);
    assert.deepEqual(await db.query('SELECT * FROM shard_locks'), []);
  }));

test('prune removes a row whose slug was removed in files mode, and never a placed one', () =>
  withSites(sites, async (dirs, state) => {
    const { db, options, store } = await deployThreeWithFiles(dirs, state);
    await backfillManifests({ ...store, apply: true });
    await removeSharded({ slug: 'gamma', ...options });
    const report = await verifyManifests(store);
    assert.equal(report.ok, true);
    assert.deepEqual(report.orphans.rows, [{ shard: SHARD, slug: 'gamma' }]);
    const pruned = await pruneManifests({ ...store, apply: true });
    assert.deepEqual(pruned.summary, { orphanFiles: 0, orphanRows: 1 });
    assert.deepEqual((await db.query('SELECT slug FROM demo_manifests ORDER BY slug')).map(({ slug }) => slug), ['alpha', 'beta']);
  }));

test('prune (files store) deletes an orphan file under its shard lease and keeps it if the slug got placed meanwhile', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployThreeWithFiles(dirs, state);
    writeManifestRecord(state.manifestsDir, { ...readManifestRecord(state.manifestsDir, SHARD, 'beta'), slug: 'gone' });
    writeManifestRecord(state.manifestsDir, { ...readManifestRecord(state.manifestsDir, SHARD, 'beta'), slug: 'back' });
    const batch = db.batch;
    const lockedFor = [];
    db.batch = async (statements) => {
      if (statements[0].sql.startsWith('INSERT INTO shard_locks')) {
        lockedFor.push(statements[0].params[0]);
        await db.query("INSERT OR IGNORE INTO demo_placements (slug, shard, lead_id, file_count, updated_at) VALUES ('back', ?, NULL, 1, 'x')", [SHARD]);
      }
      return batch(statements);
    };
    await pruneManifests({ ...store, apply: true });
    assert.deepEqual(lockedFor, [SHARD]);
    assert.equal(existsSync(manifestFilePath(state.manifestsDir, SHARD, 'gone')), false);
    assert.equal(existsSync(manifestFilePath(state.manifestsDir, SHARD, 'back')), true);
  }));
