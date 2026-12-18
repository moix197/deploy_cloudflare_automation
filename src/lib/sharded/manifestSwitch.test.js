import { test } from 'node:test';
import assert from 'node:assert/strict';

import { backfillManifests } from './manifestMigration.js';
import { readActiveStore, SWITCH_HOLDER } from './manifestStoreState.js';
import { useManifestStore } from './manifestSwitch.js';
import { deploySharded } from './shardedDeploy.js';
import { tryAcquireLease, withShardLock } from './shardLock.js';
import { deployThreeWithFiles, TEST_SHARD as SHARD, withSites } from './shardedDeploy.testkit.js';
import { createSqliteD1 } from './sqliteD1.testkit.js';

const sites = { a: { 'index.html': 'A' }, b: { 'index.html': 'B' }, c: { 'index.html': 'C' } };
const SHARD_COUNT = 11;

async function backfilled(dirs, state) {
  const setup = await deployThreeWithFiles(dirs, state);
  await backfillManifests({ ...setup.store, apply: true });
  return setup;
}

test('use d1 refuses while verify is not ok, is a dry run by default, then switches and holds every <shard> lease', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await deployThreeWithFiles(dirs, state);
    await assert.rejects(useManifestStore({ ...store, target: 'd1', apply: true }), { code: 'MANIFEST_SWITCH_REFUSED' });
    await backfillManifests({ ...store, apply: true });

    assert.equal((await useManifestStore({ ...store, target: 'd1' })).mode, 'dry-run');
    assert.equal(await readActiveStore(db), 'files');

    assert.equal((await useManifestStore({ ...store, target: 'd1', apply: true })).store, 'd1');
    assert.equal(await readActiveStore(db), 'd1');
    assert.equal((await db.query('SELECT shard FROM shard_locks WHERE holder = ?', [SWITCH_HOLDER])).length, SHARD_COUNT);
    assert.equal((await useManifestStore({ ...store, target: 'd1', apply: true })).unchanged, true);
  }));

test('old files-only code cannot take a shard after use d1: SHARD_LOCK_TIMEOUT, never a stale-neighbour skip', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await backfilled(dirs, state);
    await useManifestStore({ ...store, target: 'd1', apply: true });
    assert.equal(await tryAcquireLease(db, { shard: SHARD, holder: 'old-code', now: Date.now() }), false);
    let clock = 0;
    await assert.rejects(
      withShardLock(db, SHARD, async () => assert.fail('must not run'), { now: () => clock, sleep: async (ms) => { clock += ms; }, waitMs: 1000 }),
      { code: 'SHARD_LOCK_TIMEOUT' },
    );
  }));

test('use d1 does not land while a files deploy holds a shard lease, and leaves no sentinel behind', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await backfilled(dirs, state);
    await tryAcquireLease(db, { shard: 'wx-demos-04', holder: 'busy-deploy', now: Date.now() });
    await assert.rejects(useManifestStore({ ...store, target: 'd1', apply: true }), { code: 'MANIFEST_SWITCH_BUSY' });
    assert.equal(await readActiveStore(db), 'files');
    assert.deepEqual(await db.query('SELECT holder FROM shard_locks'), [{ holder: 'busy-deploy' }]);
  }));

test('use d1 does not land when a placement moved after verify (its row no longer matches)', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await backfilled(dirs, state);
    const batch = db.batch;
    db.batch = async (statements) => {
      if (statements.some(({ sql }) => sql.includes('shard_settings'))) await db.query("UPDATE demo_placements SET updated_at = 'later' WHERE slug = 'beta'");
      return batch(statements);
    };
    await assert.rejects(useManifestStore({ ...store, target: 'd1', apply: true }), { code: 'MANIFEST_SWITCH_BUSY' });
    assert.equal(await readActiveStore(db), 'files');
  }));

test('use files is refused while a d1 deploy holds d1:<shard>', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await backfilled(dirs, state);
    await useManifestStore({ ...store, target: 'd1', apply: true });
    await tryAcquireLease(db, { shard: `d1:${SHARD}`, holder: 'd1-deploy', now: Date.now() });
    await assert.rejects(useManifestStore({ ...store, target: 'files', apply: true }), { code: 'MANIFEST_SWITCH_BUSY' });
    assert.equal(await readActiveStore(db), 'd1');
  }));

test('no shard_settings table (migration not applied) = files, as before A6', async () => {
  const db = createSqliteD1();
  db.raw.exec('DROP TABLE shard_settings; DROP TABLE demo_manifests');
  assert.equal(await readActiveStore(db), 'files');
});

test('a store switch between reading the store and taking the lease aborts the deploy under the lease', () =>
  withSites(sites, async (dirs, state) => {
    const { db, options, store } = await backfilled(dirs, state);
    await useManifestStore({ ...store, target: 'd1', apply: true });
    const query = db.query;
    let reads = 0;
    db.query = async (sql, params) => {
      const result = await query(sql, params);
      if (sql.includes('FROM shard_settings') && (reads += 1) === 1) db.raw.exec("UPDATE shard_settings SET value = 'files'");
      return result;
    };
    await assert.rejects(deploySharded({ dir: dirs.a, slug: 'alpha', ...options, manifestStore: undefined }), { code: 'MANIFEST_STORE_CHANGED' });
  }));

test('DEMOS_MANIFEST_STORE is only an assertion: a different value than D1 aborts before any upload', () =>
  withSites(sites, async (dirs, state) => {
    const { options, pages } = await backfilled(dirs, state);
    const uploads = pages.uploads.length;
    await assert.rejects(deploySharded({ dir: dirs.a, slug: 'alpha', ...options, manifestStore: 'd1' }), { code: 'MANIFEST_STORE_ENV_MISMATCH' });
    assert.equal(pages.uploads.length, uploads);
  }));

test('a failed release after a flip that did not land: use files --apply removes the stuck sentinels', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await backfilled(dirs, state);
    await tryAcquireLease(db, { shard: 'wx-demos-04', holder: 'busy-deploy', now: Date.now() });
    const batch = db.batch;
    db.batch = async (statements) => {
      if (statements[0].sql.startsWith('DELETE FROM shard_locks')) throw new Error('network down');
      return batch(statements);
    };
    await assert.rejects(useManifestStore({ ...store, target: 'd1', apply: true }), /network down/);
    db.batch = batch;
    assert.equal(await readActiveStore(db), 'files');
    assert.equal((await db.query('SELECT shard FROM shard_locks WHERE holder = ?', [SWITCH_HOLDER])).length, SHARD_COUNT - 1);

    assert.equal((await useManifestStore({ ...store, target: 'files' })).sentinels.removed.length, SHARD_COUNT - 1);
    const fixed = await useManifestStore({ ...store, target: 'files', apply: true });
    assert.equal(fixed.unchanged, true);
    assert.equal(fixed.sentinels.removed.length, SHARD_COUNT - 1);
    assert.deepEqual(await db.query('SELECT holder FROM shard_locks'), [{ holder: 'busy-deploy' }]);
  }));

test('use d1 --apply while d1 is active re-asserts a missing <shard> sentinel (e.g. a shard added later) and drops a leftover freeze', () =>
  withSites(sites, async (dirs, state) => {
    const { db, store } = await backfilled(dirs, state);
    await useManifestStore({ ...store, target: 'd1', apply: true });
    await db.query("DELETE FROM shard_locks WHERE shard = 'wx-demos-07'");
    await db.query("INSERT INTO shard_locks (shard, holder, expires_at) VALUES ('d1:wx-demos-02', ?, 1)", [SWITCH_HOLDER]);
    const fixed = await useManifestStore({ ...store, target: 'd1', apply: true });
    assert.deepEqual(fixed.sentinels, { removed: ['d1:wx-demos-02'], asserted: ['wx-demos-07'], notHeld: [] });
    assert.equal(await tryAcquireLease(db, { shard: 'wx-demos-07', holder: 'old-code', now: Date.now() }), false);
  }));
