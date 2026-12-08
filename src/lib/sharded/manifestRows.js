// D1 `demo_manifests` (factory-cli migration 0027): one row per placed slug holding the same record as its
// manifest file, written in the deploy's lease-guarded batch when DEMOS_MANIFEST_STORE=d1.
const COLUMNS = 'slug, shard, lead_id, file_count, fingerprint, deployed_at, deployment_url, files';

/** Same key order as toManifestRecord, so serializeManifestRecord reproduces the file byte for byte. */
export function rowToRecord(row) {
  return {
    slug: row.slug,
    shard: row.shard,
    leadId: row.lead_id ?? null,
    fileCount: Number(row.file_count),
    fingerprint: row.fingerprint,
    deployedAt: row.deployed_at,
    deploymentUrl: row.deployment_url ?? null,
    files: JSON.parse(row.files),
  };
}

export async function readShardManifestRows(db, shard) {
  const rows = await db.query(`SELECT ${COLUMNS} FROM demo_manifests WHERE shard = ?`, [shard]);
  return new Map(rows.map((row) => [row.slug, rowToRecord(row)]));
}

export async function readAllManifestRows(db) {
  const rows = await db.query(`SELECT ${COLUMNS} FROM demo_manifests ORDER BY shard, slug`);
  return rows.map(rowToRecord);
}

/** Upsert of the record, landing only while `guard` ({sql, params}) holds. */
export function upsertManifestRow(record, guard) {
  const { slug, shard, leadId, fileCount, fingerprint, deployedAt, deploymentUrl, files } = record;
  return {
    sql: `INSERT INTO demo_manifests (${COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard.sql}
      ON CONFLICT(slug) DO UPDATE SET shard = excluded.shard, lead_id = excluded.lead_id, file_count = excluded.file_count,
      fingerprint = excluded.fingerprint, deployed_at = excluded.deployed_at, deployment_url = excluded.deployment_url, files = excluded.files`,
    params: [slug, shard, leadId ?? null, fileCount, fingerprint, deployedAt, deploymentUrl ?? null, JSON.stringify(files), ...guard.params],
  };
}

export function deleteManifestRow(slug, guard) {
  return { sql: `DELETE FROM demo_manifests WHERE slug = ? AND ${guard.sql}`, params: [slug, ...guard.params] };
}

/** Compare-and-set for the backfill: the row lands only if D1's placement still is exactly this file's deploy. */
export function placementMatchGuard(record) {
  return {
    sql: 'EXISTS (SELECT 1 FROM demo_placements WHERE slug = ? AND shard = ? AND fingerprint = ? AND updated_at = ?)',
    params: [record.slug, record.shard, record.fingerprint, record.deployedAt],
  };
}
