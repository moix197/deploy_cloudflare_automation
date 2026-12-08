// Moving the live manifests between state/manifests files and D1 demo_manifests (A6): backfill
// (files → rows, dry run by default), verify (rows reproduce the files byte for byte and every shard's
// aggregate), export (rows → files, the way back to DEMOS_MANIFEST_STORE=files). None of them touches
// Pages, placements or locks.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  collectManifestFrom,
  collectShardManifest,
  fingerprintOf,
  manifestFilePath,
  manifestProblem,
  OFFLINE_FINGERPRINT,
  serializeManifestRecord,
  writeManifestRecord,
} from './manifestStore.js';
import { placementMatchGuard, readAllManifestRows, upsertManifestRow } from './manifestRows.js';

const PLACEMENT_COLUMNS = 'slug, shard, lead_id, fingerprint, file_count, updated_at';

export function readAllPlacements(db) {
  return db.query(`SELECT ${PLACEMENT_COLUMNS} FROM demo_placements ORDER BY shard, slug`);
}

/** Every `<dir>/<shard>/<slug>.json` with its raw text: [{shard, slug, raw, record}]. */
export function readManifestFiles(dir) {
  if (!existsSync(dir)) return [];
  const shards = readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory()).sort();
  return shards.flatMap((shard) => readdirSync(join(dir, shard))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const raw = readFileSync(join(dir, shard, name), 'utf8');
      return { shard, slug: name.slice(0, -'.json'.length), raw, record: JSON.parse(raw) };
    }));
}

/** Why a file cannot be backfilled as-is (never fixed silently), or null. */
function fileProblem({ shard, slug, record }, placement) {
  if (record.slug !== slug || record.shard !== shard) return `file says ${record.shard}/${record.slug}`;
  if (!placement) return 'no placement in D1';
  if (placement.shard !== shard) return `placed on ${placement.shard}`;
  if (placement.fingerprint === OFFLINE_FINGERPRINT) return 'placement is offline';
  return manifestProblem(record, placement);
}

function backfillEntry(file, placement, row) {
  const base = { slug: file.slug, shard: file.shard, bytes: Buffer.byteLength(file.raw), fileCount: file.record.fileCount };
  const problem = fileProblem(file, placement);
  if (problem) return { ...base, action: 'skip', problem, fileFingerprint: file.record.fingerprint, d1Fingerprint: placement?.fingerprint ?? null };
  if (row && serializeManifestRecord(row) === file.raw) return { ...base, action: 'unchanged' };
  return { ...base, action: row ? 'update' : 'insert' };
}

const countBy = (entries, key) => entries.reduce((counts, entry) => ({ ...counts, [entry[key]]: (counts[entry[key]] ?? 0) + 1 }), {});

/** Pure: what the backfill would do per file, plus placements that have no file. */
export function planBackfill({ files, placements, rows }) {
  const placementOf = new Map(placements.map((placement) => [placement.slug, placement]));
  const rowOf = new Map(rows.map((row) => [row.slug, row]));
  const fileSlugs = new Set(files.map((file) => file.slug));
  const entries = files.map((file) => backfillEntry(file, placementOf.get(file.slug), rowOf.get(file.slug)));
  const withoutFile = placements.filter((placement) => !fileSlugs.has(placement.slug))
    .map(({ slug, shard, fingerprint }) => ({ slug, shard, problem: fingerprint === OFFLINE_FINGERPRINT ? 'placement is offline' : 'placement without manifest file' }));
  return { entries, withoutFile, summary: { files: files.length, placements: placements.length, ...countBy(entries, 'action'), withoutFile: withoutFile.length } };
}

/** One compare-and-set per slug, so a deploy that lands in between makes that slug a conflict, not an overwrite. */
async function writeBackfillRow(db, record) {
  const statements = [upsertManifestRow(record, placementMatchGuard(record)), { sql: 'SELECT fingerprint, deployed_at FROM demo_manifests WHERE slug = ?', params: [record.slug] }];
  try {
    const [row] = (await db.batch(statements)).at(-1);
    return row?.fingerprint === record.fingerprint && row?.deployed_at === record.deployedAt ? 'written' : 'conflict';
  } catch (error) {
    return `error: ${error.message}`;
  }
}

/** Dry run unless `apply`; only `insert`/`update` entries are written. */
export async function backfillManifests({ db, manifestsDir, apply = false }) {
  const files = readManifestFiles(manifestsDir);
  const plan = planBackfill({ files, placements: await readAllPlacements(db), rows: await readAllManifestRows(db) });
  if (!apply) return { mode: 'dry-run', ...plan };
  const recordOf = new Map(files.map((file) => [file.slug, file.record]));
  for (const entry of plan.entries.filter(({ action }) => action === 'insert' || action === 'update')) {
    entry.result = await writeBackfillRow(db, recordOf.get(entry.slug));
  }
  return { mode: 'apply', ...plan, summary: { ...plan.summary, results: countBy(plan.entries.filter((entry) => entry.result), 'result') } };
}

function compareSlug(slug, file, row) {
  if (!row) return { slug, shard: file.shard, result: 'row missing' };
  if (!file) return { slug, shard: row.shard, result: 'file missing' };
  return { slug, shard: file.shard, result: serializeManifestRecord(row) === file.raw ? 'identical' : 'differs' };
}

const aggregate = ({ manifest, stale }) => ({ files: Object.keys(manifest).length, hash: fingerprintOf(manifest), stale: stale.map(({ slug, problem }) => `${slug}: ${problem}`) });

function compareShard(shard, placements, manifestsDir, rowOf) {
  const fromFiles = aggregate(collectShardManifest(manifestsDir, shard, placements, null));
  const fromD1 = aggregate(collectManifestFrom((slug) => rowOf.get(slug) ?? null, placements, null, 'no manifest row in D1'));
  const match = fromFiles.hash === fromD1.hash && !fromFiles.stale.length && !fromD1.stale.length;
  return { shard, slugs: placements.length, match, files: fromFiles, d1: fromD1 };
}

/** Read only: per slug, the row serializes to the file's exact bytes; per shard, both aggregates hash the same and verify clean. */
export async function verifyManifests({ db, manifestsDir }) {
  const files = readManifestFiles(manifestsDir);
  const rows = await readAllManifestRows(db);
  const placements = await readAllPlacements(db);
  const fileOf = new Map(files.map((file) => [file.slug, file]));
  const rowOf = new Map(rows.map((row) => [row.slug, row]));
  const slugs = [...new Set([...fileOf.keys(), ...rowOf.keys()])].sort().map((slug) => compareSlug(slug, fileOf.get(slug), rowOf.get(slug)));
  const shardNames = [...new Set(placements.map((placement) => placement.shard))].sort();
  const shards = shardNames.map((shard) => compareShard(shard, placements.filter((placement) => placement.shard === shard), manifestsDir, rowOf));
  const mismatched = slugs.filter(({ result }) => result !== 'identical');
  const ok = !mismatched.length && shards.every(({ match }) => match);
  return { ok, summary: { slugs: slugs.length, ...countBy(slugs, 'result'), shards: shards.length, shardsMatching: shards.filter(({ match }) => match).length }, mismatched, shards };
}

function exportEntry(row, placement, manifestsDir) {
  const base = { slug: row.slug, shard: row.shard };
  const problem = !placement ? 'no placement in D1' : manifestProblem(row, placement, null);
  if (problem) return { ...base, action: 'skip', problem };
  const path = manifestFilePath(manifestsDir, row.shard, row.slug);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
  return { ...base, action: current === serializeManifestRecord(row) ? 'unchanged' : 'write' };
}

/**
 * D1 rows → state/manifests files (the way back to DEMOS_MANIFEST_STORE=files): rows that still match
 * their placement are written, then committed once. Files with no row are listed, never deleted.
 */
export async function exportManifests({ db, manifestsDir, commitManifestsFn, apply = false }) {
  const rows = await readAllManifestRows(db);
  const placementOf = new Map((await readAllPlacements(db)).map((placement) => [placement.slug, placement]));
  const entries = rows.map((row) => exportEntry(row, placementOf.get(row.slug), manifestsDir));
  const rowSlugs = new Set(rows.map((row) => row.slug));
  const filesWithoutRow = readManifestFiles(manifestsDir).filter((file) => !rowSlugs.has(file.slug)).map(({ shard, slug }) => ({ shard, slug }));
  const result = { mode: apply ? 'apply' : 'dry-run', summary: { rows: rows.length, ...countBy(entries, 'action'), filesWithoutRow: filesWithoutRow.length }, entries, filesWithoutRow };
  if (!apply) return result;
  const rowOf = new Map(rows.map((row) => [row.slug, row]));
  const written = entries.filter(({ action }) => action === 'write');
  for (const entry of written) writeManifestRecord(manifestsDir, rowOf.get(entry.slug));
  const committed = written.length ? commitManifestsFn(manifestsDir, `Manifest: export ${written.length} from D1`) : false;
  return { ...result, committed };
}
