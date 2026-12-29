import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { isUpstreamOrigin } from '../../../worker/src/routing.js';
import { renderSnapshot } from '../../../worker/scripts/updatePlacementsSnapshot.js';
import { CloudflareHttpError } from '../../errors.js';
import { configuredNamespaceId, createLocationStore } from './locations.js';
import { syncLocations } from './locationSync.js';
import { deploySharded, removeSharded, shardedContext } from './shardedDeploy.js';
import { fakePages, withSites } from './shardedDeploy.testkit.js';
import { createSqliteD1 } from './sqliteD1.testkit.js';

const NAMESPACE = '0123456789abcdef0123456789abcdef';
const SITES = { a: { 'index.html': 'a' }, b: { 'index.html': 'b' } };

/** Sharded options over a fake Pages API whose deployment URLs have the real shape. */
function setup(state) {
  const db = createSqliteD1();
  const pages = fakePages();
  const cloudflareFetchFn = async (path, options) => {
    const result = await pages.cloudflareFetchFn(path, options);
    if (!result?.url) return result;
    return { ...result, url: result.url.replace(/\/\/(\d+)\./, (_, n) => `//${n.padStart(8, '0')}.`) };
  };
  const options = {
    db, cloudflareFetchFn, resolveAuthFn: () => ({ apiToken: 't', accountId: 'acc' }), waitUntilServingFn: async () => true,
    locationsNamespaceId: NAMESPACE, lockOptions: { sleep: async () => {} }, ...state,
  };
  return { db, pages, options, sync: (extra) => syncLocations(shardedContext(options), extra) };
}

const inBothStores = (fn) => async () => {
  await withSites(SITES, fn);
  await withSites(SITES, async (dirs, state) => fn(dirs, state, 'd1'));
};

async function useStore({ db, options }, kind = 'files') {
  await db.query('UPDATE shard_settings SET value = ?', [kind]);
  options.manifestStore = kind;
}

test('a publish writes only its own entry, and a removal drops it', inBothStores(async ({ a, b }, state, kind) => {
  const kit = setup(state);
  await useStore(kit, kind);
  const { pages, options, sync } = kit;
  const pin = { shard: 'wx-demos-01', ...options };
  const first = await deploySharded({ dir: a, slug: 'alpha', ...pin });
  assert.equal(first.location, first.deploymentUrl);
  assert.ok(isUpstreamOrigin(first.location));
  const second = await deploySharded({ dir: b, slug: 'beta', ...pin });
  // alpha stays on its own deployment, which still holds it.
  assert.deepEqual(Object.fromEntries(pages.locations), { alpha: first.location, beta: second.location });
  writeFileSync(join(a, 'index.html'), 'a v2');
  const again = await deploySharded({ dir: a, slug: 'alpha', ...pin });
  assert.notEqual(again.location, first.location);
  assert.equal(pages.locations.get('alpha'), again.location);
  if (kind === 'd1') assert.equal((await sync()).status, 'same');
  await removeSharded({ slug: 'alpha', ...options });
  assert.deepEqual([...pages.locations.keys()], ['beta']);
}));

test('without a namespace id a publish works as before and writes no entry', () =>
  withSites(SITES, async ({ a }, state) => {
    const { pages, options, sync } = setup(state);
    options.locationsNamespaceId = null;
    const result = await deploySharded({ dir: a, slug: 'alpha', ...options });
    assert.equal(result.location, null);
    assert.equal(pages.locations.size, 0);
    await assert.rejects(sync(), { code: 'LOCATIONS_NOT_CONFIGURED' });
  }));

test('a refused entry fails the publish with what to run, and sync then repairs it', () =>
  withSites(SITES, async ({ a }, state) => {
    const { pages, options, sync } = setup(state);
    pages.state.failLocations = new CloudflareHttpError(429, 'Too Many Requests');
    await assert.rejects(deploySharded({ dir: a, slug: 'alpha', ...options }), { code: 'LOCATION_NOT_PUBLISHED', message: /locations sync --apply/ });
    pages.state.failLocations = null;
    assert.deepEqual((await sync()).write, ['alpha']);
    assert.equal(pages.locations.size, 0); // dry run
    assert.equal((await sync({ apply: true })).status, 'repaired');
    assert.ok(pages.locations.has('alpha'));
    assert.equal((await sync()).status, 'same');
  }));

test('sync fills an empty namespace, repairs a wrong entry, drops extra ones and reads every page of the list', () =>
  withSites(SITES, async ({ a, b }, state) => {
    const { pages, options, sync } = setup(state);
    await deploySharded({ dir: a, slug: 'alpha', ...options });
    await deploySharded({ dir: b, slug: 'beta', ...options });
    const right = Object.fromEntries(pages.locations);
    pages.locations.clear();
    pages.state.listPage = 1;
    assert.equal((await sync({ apply: true })).status, 'repaired');
    assert.deepEqual(Object.fromEntries(pages.locations), right);
    pages.locations.set('alpha', 'https://ffffffff.wx-demos-01.pages.dev');
    pages.locations.set('removed', 'https://ffffffff.wx-demos-09.pages.dev');
    pages.locations.set('garbage', null);
    const repaired = await sync({ apply: true });
    assert.deepEqual([repaired.write, repaired.remove], [['alpha'], ['removed', 'garbage']]);
    assert.deepEqual(Object.fromEntries(pages.locations), right);
  }));

test('sync never empties the namespace when D1 lists no demo', () =>
  withSites({}, async (_, state) => {
    const { pages, sync } = setup(state);
    pages.locations.set('alpha', 'https://ffffffff.wx-demos-01.pages.dev');
    await assert.rejects(sync({ apply: true }), { code: 'NO_PLACEMENTS' });
    assert.equal(pages.locations.size, 1);
  }));

test('a demo taken offline with skipStale loses its entry, and sync leaves it out', () =>
  withSites(SITES, async ({ a, b }, state) => {
    const { db, pages, options, sync } = setup(state);
    const pin = { shard: 'wx-demos-01', ...options };
    await deploySharded({ dir: a, slug: 'alpha', ...pin });
    await db.query("UPDATE demo_placements SET fingerprint = 'other' WHERE slug = 'alpha'");
    await deploySharded({ dir: b, slug: 'beta', skipStale: ['alpha'], ...pin });
    assert.deepEqual([...pages.locations.keys()], ['beta']);
    assert.equal((await sync()).status, 'same');
  }));

test('entry writes are retried on a 5xx, not on a 429, and a refused key is an error', async () => {
  const attempt = async (answers) => {
    let calls = 0;
    const cloudflareFetchFn = async () => {
      const answer = answers[calls];
      calls += 1;
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const store = createLocationStore({ apiToken: 't', accountId: 'acc', namespaceId: NAMESPACE, cloudflareFetchFn, sleep: async () => {} });
    const error = await store.put([{ slug: 'x', origin: 'y' }]).then(() => null, (e) => e);
    return { calls, error };
  };
  assert.deepEqual(await attempt([new CloudflareHttpError(503, 'down'), { unsuccessful_keys: [] }]), { calls: 2, error: null });
  assert.equal((await attempt([new CloudflareHttpError(429, 'slow down')])).calls, 1);
  assert.equal((await attempt([{ unsuccessful_keys: ['x'] }])).error.code, 'LOCATION_WRITE_REFUSED');
});

test('the namespace id comes from worker/wrangler.toml; the placeholder counts as none', () => {
  const block = (id) => `[vars]\r\nA = "b"\r\n\r\n[[kv_namespaces]]\r\nbinding = "LOCATIONS"\r\nid = "${id}"\r\n`;
  assert.equal(configuredNamespaceId(block(NAMESPACE)), NAMESPACE);
  assert.equal(configuredNamespaceId(block('REPLACE_WITH_NAMESPACE_ID')), null);
  assert.doesNotThrow(() => configuredNamespaceId());
});

test('the snapshot is never written empty or with an invalid shard', () => {
  assert.throws(() => renderSnapshot([]));
  assert.throws(() => renderSnapshot([{ slug: 'x', shard: 'evil', origin: 'https://evil.com' }]));
});
