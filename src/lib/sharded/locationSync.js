import { CliError } from '../../errors.js';
import { readPlacedLocations } from './locations.js';
import { withActiveStore, withStoreLease } from './shardedDeploy.js';

const shardOf = (origin) => /([a-z0-9-]+)\.pages\.dev$/.exec(origin ?? '')?.[1] ?? null;

/** What the published entries need to match D1: `write` = missing or different, `remove` = not served according to D1. */
export function diffLocations(published, placed) {
  const known = new Set(placed.map(({ slug }) => slug));
  return {
    write: placed.filter(({ slug, origin }) => published.get(slug) !== origin),
    remove: [...published].filter(([slug]) => !known.has(slug)).map(([slug, origin]) => ({ slug, shard: shardOf(origin) })),
  };
}

// Under the lease no deploy of this shard is between its D1 write and its entry, so D1 is read again there.
async function repairShard(ctx, shard, published) {
  await withStoreLease(ctx, shard, async () => {
    const { write, remove } = diffLocations(published, await readPlacedLocations(ctx.db));
    await ctx.locations.put(write.filter((entry) => entry.shard === shard));
    await ctx.locations.remove(remove.filter((entry) => entry.shard === shard).map(({ slug }) => slug));
  });
}

/**
 * `locations sync`: compares the published entries with D1 and, with `apply`, repairs them shard by shard under each
 * shard's lease. The first filling is the same run against an empty namespace.
 */
export async function syncLocations(baseCtx, { apply = false } = {}) {
  if (!baseCtx.locations) throw new CliError('worker/wrangler.toml has no LOCATIONS namespace id yet', 'LOCATIONS_NOT_CONFIGURED');
  const ctx = await withActiveStore(baseCtx);
  const published = await ctx.locations.list();
  const placed = await readPlacedLocations(ctx.db);
  // An empty or wrong D1 must never take every demo offline.
  if (!placed.length) throw new CliError('D1 lists no served demo: nothing changed', 'NO_PLACEMENTS');
  const { write, remove } = diffLocations(published, placed);
  const orphans = remove.filter(({ shard }) => !shard).map(({ slug }) => slug);
  if (apply) {
    for (const shard of new Set([...write, ...remove].map((entry) => entry.shard).filter(Boolean))) await repairShard(ctx, shard, published);
    await ctx.locations.remove(orphans);
  }
  return {
    status: write.length || remove.length ? (apply ? 'repaired' : 'different') : 'same',
    placed: placed.length,
    published: published.size,
    write: write.map(({ slug }) => slug),
    remove: remove.map(({ slug }) => slug),
  };
}
