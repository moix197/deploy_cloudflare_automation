// Where the live per-slug manifests are kept (DEMOS_MANIFEST_STORE): `files` = state/manifests in this
// checkout, written + git-committed after D1; `d1` = demo_manifests rows written in the same lease-guarded
// D1 batch as the placement, so the registry and the manifest cannot drift and any checkout can deploy.
import { collectManifestFrom, collectShardManifest, removeManifestRecord, writeManifestRecord } from './manifestStore.js';
import { deleteManifestRow, readShardManifestRows, upsertManifestRow } from './manifestRows.js';

export const MANIFEST_STORES = ['files', 'd1'];

function filesStore({ manifestsDir, commitManifestsFn }) {
  return {
    kind: 'files',
    collect: async (shard, placements, exceptSlug) => collectShardManifest(manifestsDir, shard, placements, exceptSlug),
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
    async collect(shard, placements, exceptSlug) {
      const rows = await readShardManifestRows(db, shard);
      return collectManifestFrom((slug) => rows.get(slug) ?? null, placements, exceptSlug, 'no manifest row in D1');
    },
    liveStatements: (lease, record) => [upsertManifestRow(record, lease.guard)],
    removeStatements: (lease, slug) => [deleteManifestRow(slug, lease.guard)],
    afterLive: (record) => ({ store: 'd1', fingerprint: record.fingerprint }),
    afterRemove() {},
  };
}

export function createManifestStore({ kind, ...deps }) {
  return kind === 'd1' ? d1Store(deps) : filesStore(deps);
}
