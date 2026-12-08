// D1 `demo_manifests` (factory-cli migration 0027): one row per placed slug holding the same record as its
// manifest file, written in the deploy's lease-guarded batch while the d1 store is active.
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

/** A row whose files do not parse becomes `{slug, shard, invalid}`, so one bad row names itself instead of failing the shard. */
function readableRecord(row) {
  try {
    return rowToRecord(row);
  } catch (error) {
    return { slug: row.slug, shard: row.shard, invalid: `invalid manifest row (${error.message})` };
  }
}

// Before migration 0027 is applied there is no table: no rows (the files store is all there is).
export const isMissingTable = (error) => /no such table/i.test(error?.message ?? '');

async function selectRows(db, sql, params) {
  try {
    return (await db.query(sql, params)).map(readableRecord);
  } catch (error) {
    if (isMissingTable(error)) return [];
    throw error;
  }
}

export async function readShardManifestRows(db, shard) {
  const rows = await selectRows(db, `SELECT ${COLUMNS} FROM demo_manifests WHERE shard = ?`, [shard]);
  return new Map(rows.map((row) => [row.slug, row]));
}

export function readAllManifestRows(db) {
  return selectRows(db, `SELECT ${COLUMNS} FROM demo_manifests ORDER BY shard, slug`, []);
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

/** Removes a row only while its slug has no placement (manifests prune). */
export function deleteOrphanRow(slug) {
  return { sql: 'DELETE FROM demo_manifests WHERE slug = ? AND NOT EXISTS (SELECT 1 FROM demo_placements WHERE slug = ?)', params: [slug, slug] };
}

/** Compare-and-set for the backfill: the row lands only if D1's placement still is exactly this file's deploy. */
export function placementMatchGuard(record) {
  return {
    sql: 'EXISTS (SELECT 1 FROM demo_placements WHERE slug = ? AND shard = ? AND fingerprint = ? AND updated_at = ?)',
    params: [record.slug, record.shard, record.fingerprint, record.deployedAt],
  };
}
