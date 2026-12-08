import { test } from 'node:test';
import assert from 'node:assert/strict';

import { backfillManifests } from './manifestMigration.js';
import { useManifestStore } from './manifestSwitch.js';
import { deploySharded } from './shardedDeploy.js';
import { deployThreeWithFiles, TEST_SHARD as SHARD, withSites } from './shardedDeploy.testkit.js';
import { planSharded } from './shardPlan.js';

const sites = { a: { 'index.html': 'A', 'img/x.png': 'x' }, b: { 'index.html': 'B' }, c: { 'index.html': 'C' }, a2: { 'index.html': 'A v2' } };

const snapshot = async (db) => ({
  placements: await db.query('SELECT * FROM demo_placements ORDER BY slug'),
  rows: await db.query('SELECT slug, fingerprint FROM demo_manifests ORDER BY slug'),
  locks: await db.query('SELECT * FROM shard_locks'),
  deployments: await db.query('SELECT * FROM shard_deployments'),
});

test('plan assembles the shard like the deploy would, in the active store, uploading and writing nothing', () =>
  withSites(sites, async (dirs, state) => {
    const { db, pages, options, store } = await deployThreeWithFiles(dirs, state);
    await backfillManifests({ ...store, apply: true });
    await useManifestStore({ ...store, target: 'd1', apply: true });
    const before = await snapshot(db);
    const counts = { uploads: pages.uploads.length, deployments: pages.deployments.length };

    const plan = await planSharded({ dir: dirs.a2, slug: 'alpha', ...options, manifestStore: 'd1' });
    assert.equal(plan.store, 'd1');
    assert.equal(plan.shard, SHARD);
    assert.equal(plan.placed, true);
    assert.deepEqual(plan.aggregate.stale, []);
    assert.equal(plan.aggregate.files, 3);
    assert.equal(plan.otherStoreAggregate.sameAsActive, true);
    assert.deepEqual(plan.neighbours, { identical: true, entries: [{ slug: 'beta', files: 1, store: 'identical' }, { slug: 'gamma', files: 1, store: 'identical' }] });
    assert.equal(plan.shardDeployment.url, `https://${pages.deployments.length}.${SHARD}.pages.dev`);
    assert.equal(plan.slugFiles.sameAsLive, false);
    assert.match(plan.note, /only until the first d1-store deploy/);
    assert.deepEqual(await snapshot(db), before);
    assert.deepEqual({ uploads: pages.uploads.length, deployments: pages.deployments.length }, counts);

    const real = await deploySharded({ dir: dirs.a2, slug: 'alpha', ...options, manifestStore: 'd1' });
    const deployed = pages.deployments.at(-1).manifest;
    assert.equal(real.shard, plan.shard);
    assert.equal(Object.keys(deployed).length, plan.aggregate.files);
  }));

test('plan names the neighbours whose files and rows differ', () =>
  withSites(sites, async (dirs, state) => {
    const { db, options, store } = await deployThreeWithFiles(dirs, state);
    await backfillManifests({ ...store, apply: true });
    await db.query("DELETE FROM demo_manifests WHERE slug = 'gamma'");
    const plan = await planSharded({ dir: dirs.a2, slug: 'alpha', ...options });
    assert.equal(plan.store, 'files');
    assert.equal(plan.neighbours.identical, false);
    assert.deepEqual(plan.neighbours.entries.map(({ slug, store: result }) => `${slug}: ${result}`), ['beta: identical', 'gamma: row missing']);
    assert.equal(plan.otherStoreAggregate.sameAsActive, false);
  }));

test('plan of the exact live build: slug files equal the placement and the aggregate equals the live shard hash', () =>
  withSites(sites, async (dirs, state) => {
    const { options, store } = await deployThreeWithFiles(dirs, state);
    await backfillManifests({ ...store, apply: true });
    const { verifyManifests } = await import('./manifestMigration.js');
    const liveHash = (await verifyManifests(store)).shards[0].files.hash;
    await useManifestStore({ ...store, target: 'd1', apply: true });
    const plan = await planSharded({ dir: dirs.b, slug: 'beta', ...options, manifestStore: 'd1' });
    assert.equal(plan.slugFiles.sameAsLive, true);
    assert.equal(plan.aggregate.hash, liveHash);
  }));
