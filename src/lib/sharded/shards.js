export const SHARD_COUNT = 11;
export const SHARD_PREFIX = 'wx-demos-';

// Pages caps a deployment at 20,000 files; new placements stop at 18,000 so
// existing demos on a shard still have room to grow when redeployed.
export const PAGES_FILE_LIMIT = 20_000;
export const SHARD_FILE_BUDGET = 18_000;

export function shardNames(count = SHARD_COUNT) {
  return Array.from({ length: count }, (_, i) => `${SHARD_PREFIX}${String(i + 1).padStart(2, '0')}`);
}

// Reserved shards are never picked for a new slug; a deploy lands there only when it names the shard (`--shard`).
// wx-demos-11 holds factory's showcase demos (leads.type = 'demo'), so client demos and showcases never share a shard.
export const RESERVED_SHARDS = ['wx-demos-11'];
export const poolShardNames = () => shardNames().filter((name) => !RESERVED_SHARDS.includes(name));
export const isKnownShard = (name) => shardNames().includes(name);

/**
 * An existing placement always wins (a demo never moves). Otherwise the
 * shard with the fewest files that stays within `budget` after adding
 * `fileCount`; ties go to the lowest-numbered shard. `null` = every shard is full.
 * `loads` maps shard name → files currently placed there.
 */
export function chooseShard({ placement, loads, fileCount, shards = poolShardNames(), budget = SHARD_FILE_BUDGET }) {
  if (placement) return placement.shard;
  let best = null;
  for (const name of shards) {
    const files = loads[name] ?? 0;
    if (files + fileCount > budget) continue;
    if (!best || files < best.files) best = { name, files };
  }
  return best?.name ?? null;
}
