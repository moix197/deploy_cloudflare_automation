import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';

import { ShardLockLostError, ShardStateMismatchError } from '../../errors.js';
import { backfillManifests } from './manifestMigration.js';
import { fingerprintOf } from './manifestStore.js';
import { deploySharded, removeSharded } from './shardedDeploy.js';
import { fakePages, withSites } from './shardedDeploy.testkit.js';
import { createSqliteD1 } from './sqliteD1.testkit.js';

const resolveAuthFn = () => ({ apiToken: 't', accountId: 'acc' });
const waitUntilServingFn = async () => true;
const withD1Sites = (sites, fn) => withSites(sites, fn, { manifestStore: 'd1' });

function setup(state) {
  const db = createSqliteD1();
  if (state.manifestStore === 'd1') db.raw.exec("UPDATE shard_settings SET value = 'd1' WHERE key = 'manifest_store'");
  const pages = fakePages();
  return { db, pages, options: { db, resolveAuthFn, waitUntilServingFn, cloudflareFetchFn: pages.cloudflareFetchFn, ...state } };
}

const manifestRow = async (db, slug) => (await db.query('SELECT * FROM demo_manifests WHERE slug = ?', [slug]))[0];
const placementRow = async (db, slug) => (await db.query('SELECT * FROM demo_placements WHERE slug = ?', [slug]))[0];

test('d1 store: deploys merge neighbours from D1 rows, write no files, remove drops the row', () =>
  withD1Sites({ a: { 'index.html': 'A', 'img/x.png': 'x' }, b: { 'index.html': 'B' } }, async ({ a, b }, state) => {
    const { db, pages, options } = setup(state);
    await deploySharded({ dir: a, slug: 'alpha', leadId: 7, ...options });
    const second = await deploySharded({ dir: b, slug: 'beta', ...options });
    assert.equal(second.shard, 'wx-demos-02');

    const redeploy = await deploySharded({ dir: a, slug: 'alpha', ...options });
    const row = await manifestRow(db, 'alpha');
    const placement = await placementRow(db, 'alpha');
    assert.deepEqual(redeploy.manifest, { store: 'd1', fingerprint: placement.fingerprint });
    assert.deepEqual(
      { shard: row.shard, lead_id: row.lead_id, file_count: row.file_count, fingerprint: row.fingerprint, deployed_at: row.deployed_at, deployment_url: row.deployment_url },
      { shard: 'wx-demos-01', lead_id: null, file_count: 2, fingerprint: placement.fingerprint, deployed_at: placement.updated_at, deployment_url: redeploy.deploymentUrl },
    );
    assert.deepEqual(JSON.parse(row.files), pages.deployments.at(-1).manifest);
    assert.equal(fingerprintOf(JSON.parse(row.files)), row.fingerprint);
    assert.deepEqual(readdirSync(state.manifestsDir), []);

    await removeSharded({ slug: 'alpha', ...options });
    assert.equal(await manifestRow(db, 'alpha'), undefined);
    assert.ok(await manifestRow(db, 'beta'));
  }));

test('d1 store: a redeploy keeps the neighbour served from its D1 row', () =>
  withD1Sites({ a: { 'index.html': 'A' }, b: { 'index.html': 'B' } }, async ({ a, b }, state) => {
    const { db, pages, options } = setup(state);
    await deploySharded({ dir: a, slug: 'alpha', ...options });
    await db.query("INSERT INTO demo_placements (slug, shard, lead_id, file_count, updated_at) VALUES ('beta', 'wx-demos-01', NULL, 0, 'x')");
    await deploySharded({ dir: b, slug: 'beta', ...options });
    await deploySharded({ dir: a, slug: 'alpha', ...options });
    assert.deepEqual(Object.keys(pages.deployments.at(-1).manifest).sort(), ['/alpha/index.html', '/beta/index.html']);
  }));

test('d1 store: the manifest row rides in the placement batch (3 rows, one transaction)', () =>
  withD1Sites({ a: { 'index.html': 'A' } }, async ({ a }, state) => {
    const { db, options } = setup(state);
    const writeBatches = [];
    const batch = db.batch;
    db.batch = (statements) => {
      const writes = statements.filter((s) => /^(INSERT INTO|UPDATE|DELETE FROM) (?!shard_locks)/.test(s.sql));
      if (writes.length) writeBatches.push(writes.map((s) => s.sql.split(' ')[2]));
      return batch(statements);
    };
    await deploySharded({ dir: a, slug: 'alpha', ...options });
    assert.deepEqual(writeBatches, [['demo_placements', 'shard_deployments', 'demo_manifests']]);
  }));

test('d1 store: a lease lost before the write records neither placement nor manifest row', () =>
  withD1Sites({ a: { 'index.html': 'A' } }, async ({ a }, state) => {
    const { db, pages, options } = setup(state);
    const cloudflareFetchFn = async (path, init) => {
      const result = await pages.cloudflareFetchFn(path, init);
      if (path.endsWith('/deployments')) await db.query("UPDATE shard_locks SET holder = 'thief'");
      return result;
    };
    await assert.rejects(deploySharded({ dir: a, slug: 'alpha', ...options, cloudflareFetchFn }), ShardLockLostError);
    assert.deepEqual(await db.query('SELECT * FROM demo_manifests'), []);
    assert.deepEqual(await db.query('SELECT * FROM demo_placements'), []);
  }));

/** alpha and beta on wx-demos-01 under the d1 store; `tamper(db)` then breaks beta's row; alpha's redeploy must refuse. */
async function redeployAfterTamper(state, { a, b }, tamper) {
  const { db, pages, options } = setup(state);
  await deploySharded({ dir: a, slug: 'alpha', leadId: 1, ...options });
  await db.query("INSERT INTO demo_placements (slug, shard, lead_id, file_count, updated_at) VALUES ('beta', 'wx-demos-01', 2, 0, 'x')");
  await deploySharded({ dir: b, slug: 'beta', ...options });
  await tamper(db);
  const before = pages.deployments.length;
  const error = await deploySharded({ dir: a, slug: 'alpha', ...options }).catch((caught) => caught);
  assert.equal(pages.deployments.length, before);
  return { error, db, options };
}

const sites = { a: { 'index.html': 'A' }, b: { 'index.html': 'B' } };

test('d1 store: a placement without a manifest row aborts with SHARD_STATE_MISMATCH', () =>
  withD1Sites(sites, async (dirs, state) => {
    const { error } = await redeployAfterTamper(state, dirs, (db) => db.query("DELETE FROM demo_manifests WHERE slug = 'beta'"));
    assert.ok(error instanceof ShardStateMismatchError);
    assert.deepEqual(error.details.stale, [{ slug: 'beta', leadId: 2, problem: 'no manifest row in D1' }]);
  }));

test('d1 store: a row whose files no longer hash to its fingerprint aborts (row integrity check)', () =>
  withD1Sites(sites, async (dirs, state) => {
    const { error } = await redeployAfterTamper(state, dirs, (db) => db.query(`UPDATE demo_manifests SET files = '{"/beta/evil.html":"h"}' WHERE slug = 'beta'`));
    assert.equal(error.details.stale[0].problem, 'file edited (fingerprint does not match its files)');
  }));

test('d1 store: a placement changed by a files-store deploy (row now stale) aborts; skipStale takes it offline', () =>
  withD1Sites(sites, async (dirs, state) => {
    const { error, db, options } = await redeployAfterTamper(state, dirs, (db) => db.query("UPDATE demo_placements SET updated_at = '2099' WHERE slug = 'beta'"));
    assert.match(error.details.stale[0].problem, /^deployed_at /);
    const result = await deploySharded({ dir: dirs.a, slug: 'alpha', skipStale: ['beta'], ...options });
    assert.deepEqual(result.skipped.map(({ slug }) => slug), ['beta']);
    assert.equal((await placementRow(db, 'beta')).fingerprint, 'offline');
  }));

test('files store (flag off) writes no demo_manifests rows', () =>
  withSites({ a: { 'index.html': 'A' } }, async ({ a }, state) => {
    const { db, options } = setup(state);
    const result = await deploySharded({ dir: a, slug: 'alpha', ...options });
    assert.equal(result.manifest.committed, false);
    assert.deepEqual(await db.query('SELECT * FROM demo_manifests'), []);
    assert.deepEqual(readdirSync(state.manifestsDir), ['wx-demos-01']);
  }));

const setActive = (db, store) => db.raw.exec(`UPDATE shard_settings SET value = '${store}' WHERE key = 'manifest_store'`);

/**
 * alpha and beta on wx-demos-01, both stores in step (files deploys + backfill); then beta is redeployed with `rogue` (bypassing the
 * switch, as code reading another store would) and alpha's redeploy runs with `active`.
 */
async function twoStoresAtOnce(state, { a, b, b2 }, { active, rogue }) {
  const { db, pages, options } = setup(state);
  const run = (store, dir, slug, extra = {}) => {
    setActive(db, store);
    return deploySharded({ dir, slug, ...options, manifestStore: store, ...extra });
  };
  await run('files', a, 'alpha');
  await db.query("INSERT INTO demo_placements (slug, shard, lead_id, file_count, updated_at) VALUES ('beta', 'wx-demos-01', 2, 0, 'x')");
  await run('files', b, 'beta');
  await backfillManifests({ db, manifestsDir: state.manifestsDir, apply: true });
  await run(rogue, b2, 'beta');
  const before = pages.deployments.length;
  const error = await run(active, a, 'alpha', { skipStale: ['beta'] }).catch((caught) => caught);
  assert.equal(pages.deployments.length, before);
  return error;
}

const rogueSites = { a: { 'index.html': 'A' }, b: { 'index.html': 'B' }, b2: { 'index.html': 'B v2' } };

test('scenario A: d1 active, a neighbour redeployed with the files store -> MANIFEST_STORE_MISMATCH, never skipped', () =>
  withSites(rogueSites, async (dirs, state) => {
    const error = await twoStoresAtOnce(state, dirs, { active: 'd1', rogue: 'files' });
    assert.equal(error.code, 'MANIFEST_STORE_MISMATCH');
    assert.deepEqual(error.details.stale.map(({ slug }) => slug), ['beta']);
    assert.equal(error.details.store, 'd1');
  }));

test('scenario B: files active, a neighbour redeployed with the d1 store -> MANIFEST_STORE_MISMATCH, never skipped', () =>
  withSites(rogueSites, async (dirs, state) => {
    const error = await twoStoresAtOnce(state, dirs, { active: 'files', rogue: 'd1' });
    assert.equal(error.code, 'MANIFEST_STORE_MISMATCH');
    assert.equal(error.details.store, 'files');
  }));

test('d1 store: an unreadable row aborts with MANIFEST_ROW_INVALID naming it, even when listed in skipStale', () =>
  withD1Sites({ a: { 'index.html': 'A' }, b: { 'index.html': 'B' } }, async ({ a, b }, state) => {
    const { db, pages, options } = setup(state);
    await deploySharded({ dir: a, slug: 'alpha', ...options });
    await db.query("INSERT INTO demo_placements (slug, shard, lead_id, file_count, updated_at) VALUES ('beta', 'wx-demos-01', NULL, 0, 'x')");
    await deploySharded({ dir: b, slug: 'beta', ...options });
    await db.query("UPDATE demo_manifests SET files = 'not json' WHERE slug = 'beta'");
    const before = pages.deployments.length;
    const error = await deploySharded({ dir: a, slug: 'alpha', skipStale: ['beta'], ...options }).catch((caught) => caught);
    assert.equal(error.code, 'MANIFEST_ROW_INVALID');
    assert.equal(error.details.stale[0].slug, 'beta');
    assert.match(error.details.stale[0].problem, /^invalid manifest row/);
    assert.equal(pages.deployments.length, before);
  }));
