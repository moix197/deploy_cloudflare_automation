// `manifests use d1|files`: the only way the active manifest store (D1 shard_settings) changes. Dry run unless
// `apply`. use d1 needs a passing verify and lands atomically only if, at that instant, no `<shard>` lease is held
// and every live placement has a manifest row of its current deploy; it then keeps every `<shard>` lease forever
// (old files-only code stops with SHARD_LOCK_TIMEOUT). use files freezes d1 deploys (holds every `d1:<shard>`),
// requires a complete export, then flips back and frees both sets of lease rows. `use <the active store> --apply`
// reconciles those lease rows with the active store (the recovery after a failed release or a new shard).
import { CliError } from '../../errors.js';
import { exportManifests, verifyManifests } from './manifestMigration.js';
import { MANIFEST_STORES } from './manifestStores.js';
import {
  allSentinelsHeld,
  lockKeyFor,
  readActiveStore,
  readStoreStatement,
  releaseSentinelsStatement,
  ROWS_MATCH_PLACEMENTS,
  sentinelCountStatement,
  setStoreStatement,
  SWITCH_HOLDER,
  takeSentinelStatements,
} from './manifestStoreState.js';
import { shardNames } from './shards.js';

const refused = (message, details) => Object.assign(new CliError(message, 'MANIFEST_SWITCH_REFUSED'), { details });
const busy = (target) => new CliError(`Could not switch to "${target}": a deploy holds a shard lease or D1 changed since the check; nothing switched, rerun`, 'MANIFEST_SWITCH_BUSY');

const and = (...conditions) => ({ sql: conditions.map((c) => `(${c.sql})`).join(' AND '), params: conditions.flatMap((c) => c.params) });

async function useD1({ db, manifestsDir, apply, now }) {
  const verify = await verifyManifests({ db, manifestsDir });
  if (!verify.ok) throw refused('Refusing to use d1: `manifests verify` is not ok (fix it with backfill first)', { verify: verify.summary, mismatched: verify.mismatched });
  if (!apply) return { mode: 'dry-run', store: 'files', target: 'd1', verify: verify.summary };
  const keys = shardNames().map((shard) => lockKeyFor('files', shard));
  const results = await db.batch([...takeSentinelStatements(keys, now()), setStoreStatement('d1', and(allSentinelsHeld(keys), ROWS_MATCH_PLACEMENTS)), readStoreStatement]);
  if (results.at(-1)[0]?.value === 'd1') return { mode: 'apply', store: 'd1', verify: verify.summary, heldLockKeys: keys };
  await db.batch([releaseSentinelsStatement(keys)]);
  throw busy('d1');
}

async function freezeD1Deploys(db, keys, now) {
  const results = await db.batch([...takeSentinelStatements(keys, now()), sentinelCountStatement(keys)]);
  if (Number(results.at(-1)[0]?.held) !== keys.length) {
    await db.batch([releaseSentinelsStatement(keys)]);
    throw busy('files');
  }
}

async function useFiles({ db, manifestsDir, commitManifestsFn, apply, now }) {
  if (!apply) {
    const exported = await exportManifests({ db, manifestsDir, commitManifestsFn });
    return { mode: 'dry-run', store: 'd1', target: 'files', complete: exported.complete, export: exported.summary };
  }
  const d1Keys = shardNames().map((shard) => lockKeyFor('d1', shard));
  const fileKeys = shardNames().map((shard) => lockKeyFor('files', shard));
  await freezeD1Deploys(db, d1Keys, now);
  try {
    const exported = await exportManifests({ db, manifestsDir, commitManifestsFn });
    if (!exported.complete) throw refused('Refusing to use files: the files do not match D1 yet (run `manifests export --apply` first)', { export: exported.summary });
    await db.batch([setStoreStatement('files', { sql: '1', params: [] }), releaseSentinelsStatement(fileKeys)]);
    return { mode: 'apply', store: 'files', export: exported.summary };
  } finally {
    await db.batch([releaseSentinelsStatement(d1Keys)]).catch(() => {});
  }
}

const readHeldSentinels = async (db) => (await db.query('SELECT shard FROM shard_locks WHERE holder = ? ORDER BY shard', [SWITCH_HOLDER])).map(({ shard }) => shard);

/**
 * Makes the switch's lease rows match the active store: files → none; d1 → every `<shard>` of the current
 * shard count (and no leftover `d1:<shard>` freeze). Recovers a switch whose release failed and covers
 * shards added after `use d1`. A `<shard>` held by a running deploy stays in `notHeld`; rerun.
 */
async function reconcileSentinels(db, active, { apply, now }) {
  const held = await readHeldSentinels(db);
  const wanted = active === 'd1' ? shardNames().map((shard) => lockKeyFor('files', shard)) : [];
  const removed = held.filter((key) => !wanted.includes(key));
  const asserted = wanted.filter((key) => !held.includes(key));
  if (!apply) return { removed, asserted };
  const statements = [...(removed.length ? [releaseSentinelsStatement(removed)] : []), ...takeSentinelStatements(asserted, now())];
  if (statements.length) await db.batch(statements);
  const after = await readHeldSentinels(db);
  return { removed, asserted, notHeld: wanted.filter((key) => !after.includes(key)) };
}

export async function useManifestStore({ db, manifestsDir, commitManifestsFn, target, apply = false, now = Date.now }) {
  if (!MANIFEST_STORES.includes(target)) throw new CliError(`usage: manifests use ${MANIFEST_STORES.join('|')} [--apply]`, 'UNKNOWN_COMMAND');
  const active = await readActiveStore(db);
  if (active === target) return { mode: apply ? 'apply' : 'dry-run', store: active, unchanged: true, sentinels: await reconcileSentinels(db, active, { apply, now }) };
  const run = target === 'd1' ? useD1 : useFiles;
  return run({ db, manifestsDir, commitManifestsFn, apply, now });
}
