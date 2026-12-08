// The two places live per-slug manifests can be kept; which one is active is D1 state (manifestStoreState.js).
// `files` = state/manifests in this checkout, written + git-committed after D1; `d1` = demo_manifests rows written
// in the same lease-guarded D1 batch as the placement, so the registry and the manifest cannot drift.
import { ManifestRowInvalidError, ManifestStoreMismatchError } from '../../errors.js';
import { collectManifestFrom, manifestProblem, readManifestRecord, removeManifestRecord, writeManifestRecord } from './manifestStore.js';
import { deleteManifestRow, readShardManifestRows, upsertManifestRow } from './manifestRows.js';

export const MANIFEST_STORES = ['files', 'd1'];

function filesStore({ manifestsDir, commitManifestsFn }) {
  return {
    kind: 'files',
    missing: 'no local manifest',
    lookup: async (shard) => (slug) => readManifestRecord(manifestsDir, shard, slug),
    liveStatements: () => [],
    removeStatements: () => [],
    afterLive(record) {
      const path = writeManifestRecord(manifestsDir, record);
      const committed = commitManifestsFn(manifestsDir, `Manifest: ${record.slug} live on ${record.shard} (${record.fileCount} files)`);
      return { path, fingerprint: record.fingerprint, committed };
    },
    afterRemove(shard, slug) {
      removeManifestRecord(manifestsDir, shard, slug);
      commitManifestsFn(manifestsDir, `Manifest: ${slug} removed from ${shard}`);
    },
  };
}

function d1Store({ db }) {
  return {
    kind: 'd1',
    missing: 'no manifest row in D1',
    async lookup(shard) {
      const rows = await readShardManifestRows(db, shard);
      return (slug) => rows.get(slug) ?? null;
    },
    liveStatements: (lease, record) => [upsertManifestRow(record, lease.guard)],
    removeStatements: (lease, slug) => [deleteManifestRow(slug, lease.guard)],
    afterLive: (record) => ({ store: 'd1', fingerprint: record.fingerprint }),
    afterRemove() {},
  };
}

/** Both stores over the same D1 and checkout: `{files, d1}`. */
export function createManifestStores(deps) {
  return { files: filesStore(deps), d1: d1Store(deps) };
}

export const otherStoreKind = (kind) => (kind === 'd1' ? 'files' : 'd1');

export async function collectWith(store, shard, placements, exceptSlug) {
  return collectManifestFrom(await store.lookup(shard), placements, exceptSlug, store.missing);
}

/** Stale entries the other store explains: it holds exactly the placement's current deploy. */
async function explainedByOther(other, shard, placements, stale) {
  const recordOf = await other.lookup(shard);
  const placementOf = new Map(placements.map((placement) => [placement.slug, placement]));
  return stale.filter(({ slug }) => {
    const record = recordOf(slug);
    return record && !record.invalid && manifestProblem(record, placementOf.get(slug)) === null;
  });
}

/**
 * Stale neighbours no caller may skip: an unreadable row (MANIFEST_ROW_INVALID) or a slug whose deploy
 * only the other store has (MANIFEST_STORE_MISMATCH: two stores were used at once). Ordinary stale
 * entries are left to the SHARD_STATE_MISMATCH / --skip-stale rules.
 */
export async function assertNoUnsafeStale({ store, other, shard, placements, stale }) {
  const invalid = stale.filter((entry) => entry.invalid);
  if (invalid.length) throw new ManifestRowInvalidError(shard, invalid);
  if (!stale.length) return;
  const explained = await explainedByOther(other, shard, placements, stale);
  if (explained.length) throw new ManifestStoreMismatchError(shard, explained, store.kind);
}
