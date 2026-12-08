import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, unlinkSync } from 'node:fs';

import { backfillManifests, exportManifests, verifyManifests } from './manifestMigration.js';
import { rowToRecord } from './manifestRows.js';
import { manifestFilePath, readManifestRecord, serializeManifestRecord, writeManifestRecord } from './manifestStore.js';
import { deploySharded } from './shardedDeploy.js';
import { fakePages, withSites } from './shardedDeploy.testkit.js';
import { createSqliteD1 } from './sqliteD1.testkit.js';

const resolveAuthFn = () => ({ apiToken: 't', accountId: 'acc' });
const waitUntilServingFn = async () => true;
const SHARD = 'wx-demos-01';
const sites = { a: { 'index.html': 'A', 'img/x.png': 'x' }, b: { 'index.html': 'B' }, c: { 'index.html': 'C' } };

/** alpha, beta, gamma deployed with the files store onto wx-demos-01 (the state before the switch). */
async function deployedWithFiles(dirs, state) {
  const db = createSqliteD1();
  const pages = fakePages();
  const options = { db, resolveAuthFn, waitUntilServingFn, cloudflareFetchFn: pages.cloudflareFetchFn, ...state };
  for (const [key, slug] of [['a', 'alpha'], ['b', 'beta'], ['c', 'gamma']]) {
    await db.query("INSERT OR IGNORE INTO demo_placements (slug, shard, lead_id, file_count, updated_at) VALUES (?, ?, NULL, 0, 'x')", [slug, SHARD]);
    await deploySharded({ dir: dirs[key], slug, ...options });
  }
  return { db, pages, options, store: { db, manifestsDir: state.manifestsDir, commitManifestsFn: state.commitManifestsFn } };
}

const rowCount = async (db) => (await db.query('SELECT COUNT(*) AS n FROM demo_manifests'))[0].n;
const actions = (plan) => Object.fromEntries(plan.entries.map(({ slug, action, problem }) => [slug, problem ? `${action}: ${problem}` : action]));

test('backfill dry run reports per slug, lists mismatches and writes nothing', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployedWithFiles(dirs, state);
    const gamma = readManifestRecord(state.manifestsDir, SHARD, 'gamma');
    writeManifestRecord(state.manifestsDir, { ...gamma, deployedAt: '2000-01-01T00:00:00.000Z' });
    writeManifestRecord(state.manifestsDir, { ...gamma, slug: 'ghost', files: {} });
    await db.query("INSERT INTO demo_placements (slug, shard, lead_id, file_count, updated_at, fingerprint) VALUES ('nofile', ?, NULL, 1, 'x', 'f')", [SHARD]);

    const plan = await backfillManifests(store);
    assert.equal(plan.mode, 'dry-run');
    assert.deepEqual(actions(plan), {
      alpha: 'insert',
      beta: 'insert',
      gamma: `skip: deployed_at 2000-01-01T00:00:00.000Z differs from D1 ${(await db.query("SELECT updated_at FROM demo_placements WHERE slug = 'gamma'"))[0].updated_at}`,
      ghost: 'skip: no placement in D1',
    });
    assert.deepEqual(plan.withoutFile, [{ slug: 'nofile', shard: SHARD, problem: 'placement without manifest file' }]);
    assert.equal(plan.entries.find(({ slug }) => slug === 'alpha').fileCount, 2);
    assert.equal(await rowCount(db), 0);
  }));

test('backfill --apply writes the matching files, is idempotent, and a placement changed meanwhile is a conflict', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployedWithFiles(dirs, state);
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

test('verify: rows reproduce every file byte for byte and every shard aggregate; a tampered row or missing row fails', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployedWithFiles(dirs, state);
    assert.equal((await verifyManifests(store)).ok, false);
    await backfillManifests({ ...store, apply: true });

    const report = await verifyManifests(store);
    assert.equal(report.ok, true);
    assert.deepEqual(report.summary, { slugs: 3, identical: 3, shards: 1, shardsMatching: 1 });
    assert.equal(report.shards[0].files.hash, report.shards[0].d1.hash);
    assert.equal(report.shards[0].files.files, 4);

    await db.query("UPDATE demo_manifests SET deployment_url = 'https://other' WHERE slug = 'beta'");
    await db.query("DELETE FROM demo_manifests WHERE slug = 'gamma'");
    const broken = await verifyManifests(store);
    assert.equal(broken.ok, false);
    assert.deepEqual(broken.mismatched.map(({ slug, result }) => `${slug}: ${result}`), ['beta: differs', 'gamma: row missing']);
    assert.deepEqual(broken.shards[0].d1.stale, ['gamma: no manifest row in D1']);
  }));

test('export (the way back): d1-store deploys are written to files that a files-store deploy then accepts', () =>
  withSites(sites, async (dirs, state) => {
    const { db, options, store } = await deployedWithFiles(dirs, state);
    await backfillManifests({ ...store, apply: true });
    await deploySharded({ dir: dirs.a, slug: 'alpha', ...options, manifestStore: 'd1' });
    unlinkSync(manifestFilePath(state.manifestsDir, SHARD, 'gamma'));

    const dry = await exportManifests(store);
    assert.deepEqual(dry.summary, { rows: 3, write: 2, unchanged: 1, filesWithoutRow: 0 });
    const applied = await exportManifests({ ...store, apply: true });
    assert.equal(applied.committed, false);
    const [row] = await db.query("SELECT * FROM demo_manifests WHERE slug = 'alpha'");
    assert.equal(readFileSync(manifestFilePath(state.manifestsDir, SHARD, 'alpha'), 'utf8'), serializeManifestRecord(rowToRecord(row)));

    const back = await deploySharded({ dir: dirs.b, slug: 'beta', ...options, manifestStore: 'files' });
    assert.equal(back.skipped.length, 0);
    assert.deepEqual((await exportManifests(store)).summary, { rows: 3, unchanged: 2, skip: 1, filesWithoutRow: 0 });
  }));
