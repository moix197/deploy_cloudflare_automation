// `deploy --sharded --plan`: the shard a deploy would publish, assembled exactly as the real deploy does in the
// active store (this slug's files + every other slug's stored manifest), with nothing uploaded and nothing
// written (no lease either: a concurrent deploy can still change the shard afterwards).
import { resolve as resolvePath } from 'node:path';

import { validateDir, validateSlug } from '../validate.js';
import { walkAssets } from './assets.js';
import { mergeSlugManifest, toSlugManifest } from './manifest.js';
import { fingerprintOf, OFFLINE_FINGERPRINT, serializeManifestRecord } from './manifestStore.js';
import { collectWith } from './manifestStores.js';
import { PAGES_FILE_LIMIT } from './shards.js';
import { readShardPlacements } from './placementStore.js';
import { pickShard, shardedContext, withActiveStore } from './shardedDeploy.js';

/** Each neighbour's file vs row: `identical`, `differs`, `file missing`, `row missing`, `invalid row`. */
function compareNeighbour(placement, fileOf, rowOf) {
  const file = fileOf(placement.slug);
  const row = rowOf(placement.slug);
  if (row?.invalid) return 'invalid row';
  if (!file) return row ? 'file missing' : 'both missing';
  if (!row) return 'row missing';
  return serializeManifestRecord(file) === serializeManifestRecord(row) ? 'identical' : 'differs';
}

async function neighbourComparison(ctx, shard, neighbours) {
  const fileOf = await ctx.stores.files.lookup(shard);
  const rowOf = await ctx.stores.d1.lookup(shard);
  const entries = neighbours.map((placement) => ({ slug: placement.slug, files: placement.file_count, store: compareNeighbour(placement, fileOf, rowOf) }));
  return { identical: entries.every(({ store }) => store === 'identical'), entries };
}

async function aggregateOf(store, shard, placements, slug, slugManifest) {
  const { manifest, stale } = await collectWith(store, shard, placements, slug);
  const merged = mergeSlugManifest(manifest, slug, slugManifest);
  return { files: Object.keys(merged).length, hash: fingerprintOf(merged), stale };
}

async function shardDeployment(db, shard) {
  const [row] = await db.query('SELECT url, updated_at FROM shard_deployments WHERE shard = ?', [shard]);
  return row ?? null;
}

// After the first d1 deploy on a shard its files go stale by design, so `differs` / sameAsActive=false is expected then.
const COMPARISON_NOTE = 'neighbours and otherStoreAggregate compare state/manifests files with D1 rows: meaningful only until the first d1-store deploy on this shard';

export async function planSharded({ dir, slug, shard: requestedShard = null, ...options } = {}) {
  validateSlug(slug);
  const ctx = await withActiveStore(shardedContext(options));
  const assets = walkAssets(resolvePath(validateDir(dir)));
  const shard = await pickShard(ctx.db, slug, assets.length, requestedShard);
  const slugManifest = toSlugManifest(slug, assets);
  const placements = await readShardPlacements(ctx.db, shard);
  const neighbours = placements.filter((placement) => placement.slug !== slug && placement.fingerprint !== OFFLINE_FINGERPRINT);
  const placement = placements.find((entry) => entry.slug === slug) ?? null;
  const active = await aggregateOf(ctx.store, shard, placements, slug, slugManifest);
  const other = await aggregateOf(ctx.other, shard, placements, slug, slugManifest);
  return {
    status: 'plan',
    store: ctx.store.kind,
    slug,
    shard,
    placed: Boolean(placement),
    files: assets.length,
    slugFiles: { fingerprint: fingerprintOf(slugManifest), placementFingerprint: placement?.fingerprint ?? null, sameAsLive: fingerprintOf(slugManifest) === placement?.fingerprint },
    aggregate: { files: active.files, hash: active.hash, withinPagesLimit: active.files <= PAGES_FILE_LIMIT, stale: active.stale },
    otherStoreAggregate: { store: ctx.other.kind, hash: other.hash, sameAsActive: other.hash === active.hash && !other.stale.length, stale: other.stale },
    neighbours: await neighbourComparison(ctx, shard, neighbours),
    offline: placements.filter((placement) => placement.fingerprint === OFFLINE_FINGERPRINT).map(({ slug: offlineSlug }) => offlineSlug),
    shardDeployment: await shardDeployment(ctx.db, shard),
    note: COMPARISON_NOTE,
  };
}
