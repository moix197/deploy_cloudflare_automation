// Moving the live manifests between state/manifests files and D1 demo_manifests (A6). The placements are the
// list of truth: every live (not offline) placed slug is checked on both sides; a file or row whose slug has no
// placement is an `orphan` (reported, never a failure; `prune` removes them). backfill (files → rows), verify
// (rows reproduce the files byte for byte and every shard's aggregate), export (rows → files, the way back),
// prune. Dry run / read only unless `apply`. None of them touches Pages, placements or locks.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  collectManifestFrom,
  collectShardManifest,
  fingerprintOf,
  manifestFilePath,
  manifestProblem,
  OFFLINE_FINGERPRINT,
  removeManifestRecord,
  serializeManifestRecord,
  writeManifestRecord,
} from './manifestStore.js';
import { deleteOrphanRow, placementMatchGuard, readAllManifestRows, upsertManifestRow } from './manifestRows.js';
import { readActiveStore } from './manifestStoreState.js';
import { getPlacement } from './placementStore.js';
import { withShardLock } from './shardLock.js';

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

const isLive = (placement) => placement.fingerprint !== OFFLINE_FINGERPRINT;
const where = ({ shard, slug }) => ({ shard, slug });

/** Per live placement its file and row (null when absent); offline placements; files and rows with no placement. */
export function splitByPlacement({ files, rows, placements }) {
  const fileOf = new Map(files.map((file) => [file.slug, file]));
  const rowOf = new Map(rows.map((row) => [row.slug, row]));
  const placed = new Set(placements.map((placement) => placement.slug));
  return {
    live: placements.filter(isLive).map((placement) => ({ placement, file: fileOf.get(placement.slug) ?? null, row: rowOf.get(placement.slug) ?? null })),
    offline: placements.filter((placement) => !isLive(placement)).map(where),
    orphans: { files: files.filter(({ slug }) => !placed.has(slug)).map(where), rows: rows.filter(({ slug }) => !placed.has(slug)).map(where) },
  };
}

async function readState(db, manifestsDir) {
  const files = readManifestFiles(manifestsDir);
  const rows = await readAllManifestRows(db);
  const placements = await readAllPlacements(db);
  return { files, rows, placements, ...splitByPlacement({ files, rows, placements }) };
}

const countBy = (entries, key) => entries.reduce((counts, entry) => ({ ...counts, [entry[key]]: (counts[entry[key]] ?? 0) + 1 }), {});
const orphanCounts = (orphans) => ({ orphanFiles: orphans.files.length, orphanRows: orphans.rows.length });
const isRowOf = (row, raw) => Boolean(row) && !row.invalid && serializeManifestRecord(row) === raw;

/** Why a placed slug's file cannot be backfilled as-is (never fixed silently), or null. */
function fileProblem(file, placement) {
  if (!file) return 'no manifest file';
  if (file.record.slug !== file.slug || file.record.shard !== file.shard) return `file says ${file.record.shard}/${file.record.slug}`;
  if (placement.shard !== file.shard) return `placed on ${placement.shard}`;
  return manifestProblem(file.record, placement);
}

function backfillEntry({ placement, file, row }) {
  const base = { slug: placement.slug, shard: placement.shard, bytes: file ? Buffer.byteLength(file.raw) : 0, fileCount: placement.file_count };
  const problem = fileProblem(file, placement);
  if (problem) return { ...base, action: 'skip', problem, fileFingerprint: file?.record.fingerprint ?? null, d1Fingerprint: placement.fingerprint };
  if (isRowOf(row, file.raw)) return { ...base, action: 'unchanged' };
  return { ...base, action: row ? 'update' : 'insert' };
}

/** Pure: what the backfill would do per live placed slug, plus offline placements and orphans. */
export function planBackfill(state) {
  const { live, offline, orphans } = splitByPlacement(state);
  const entries = live.map(backfillEntry);
  return { entries, offline, orphans, summary: { placements: state.placements.length, ...countBy(entries, 'action'), offline: offline.length, ...orphanCounts(orphans) } };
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
  const state = await readState(db, manifestsDir);
  const plan = planBackfill(state);
  if (!apply) return { mode: 'dry-run', ...plan };
  const recordOf = new Map(state.files.map((file) => [file.slug, file.record]));
  for (const entry of plan.entries.filter(({ action }) => action === 'insert' || action === 'update')) {
    entry.result = await writeBackfillRow(db, recordOf.get(entry.slug));
  }
  return { mode: 'apply', ...plan, summary: { ...plan.summary, results: countBy(plan.entries.filter((entry) => entry.result), 'result') } };
}

function compareSlug({ placement, file, row }) {
  const base = { slug: placement.slug, shard: placement.shard };
  if (row?.invalid) return { ...base, result: 'invalid', problem: row.invalid };
  if (!row && !file) return { ...base, result: 'both missing' };
  if (!row) return { ...base, result: 'row missing' };
  if (!file) return { ...base, result: 'file missing' };
  return { ...base, result: isRowOf(row, file.raw) ? 'identical' : 'differs' };
}

const aggregate = ({ manifest, stale }) => ({ files: Object.keys(manifest).length, hash: fingerprintOf(manifest), stale: stale.map(({ slug, problem }) => `${slug}: ${problem}`) });

function compareShard(shard, placements, manifestsDir, rowOf) {
  const fromFiles = aggregate(collectShardManifest(manifestsDir, shard, placements, null));
  const fromD1 = aggregate(collectManifestFrom((slug) => rowOf.get(slug) ?? null, placements, null, 'no manifest row in D1'));
  const match = fromFiles.hash === fromD1.hash && !fromFiles.stale.length && !fromD1.stale.length;
  return { shard, slugs: placements.length, match, files: fromFiles, d1: fromD1 };
}

/** Read only: per live placed slug, its row serializes to its file's exact bytes; per shard, both aggregates hash the same and verify clean. */
export async function verifyManifests({ db, manifestsDir }) {
  const { rows, placements, live, offline, orphans } = await readState(db, manifestsDir);
  const slugs = live.map(compareSlug);
  const rowOf = new Map(rows.map((row) => [row.slug, row]));
  const shardNames = [...new Set(placements.map((placement) => placement.shard))].sort();
  const shards = shardNames.map((shard) => compareShard(shard, placements.filter((placement) => placement.shard === shard), manifestsDir, rowOf));
  const mismatched = slugs.filter(({ result }) => result !== 'identical');
  const ok = !mismatched.length && shards.every(({ match }) => match);
  const summary = { slugs: slugs.length, ...countBy(slugs, 'result'), shards: shards.length, shardsMatching: shards.filter(({ match }) => match).length, offline: offline.length, ...orphanCounts(orphans) };
  return { ok, summary, mismatched, offline, orphans, shards };
}

function exportEntry({ placement, row }, manifestsDir) {
  const base = { slug: placement.slug, shard: placement.shard };
  const problem = row ? manifestProblem(row, placement) : 'no manifest row in D1';
  if (problem) return { ...base, action: 'skip', problem };
  const path = manifestFilePath(manifestsDir, row.shard, row.slug);
  const current = existsSync(path) ? readFileSync(path, 'utf8') : null;
  return { ...base, action: current === serializeManifestRecord(row) ? 'unchanged' : 'write' };
}

/** True when every live placed slug's file already equals its row (what `manifests use files` requires). */
export const exportComplete = (result) => result.entries.every(({ action }) => action === 'unchanged');

/**
 * D1 rows → state/manifests files (the way back to the files store): rows that match their placement are
 * written, then committed once. Orphans are listed, never touched (`prune`).
 */
export async function exportManifests({ db, manifestsDir, commitManifestsFn, apply = false }) {
  const { rows, live, offline, orphans } = await readState(db, manifestsDir);
  const entries = live.map((entry) => exportEntry(entry, manifestsDir));
  const result = { mode: apply ? 'apply' : 'dry-run', summary: { placed: live.length, ...countBy(entries, 'action'), offline: offline.length, ...orphanCounts(orphans) }, entries, offline, orphans };
  if (!apply) return { ...result, complete: exportComplete(result) };
  const rowOf = new Map(rows.map((row) => [row.slug, row]));
  const written = entries.filter(({ action }) => action === 'write');
  for (const entry of written) writeManifestRecord(manifestsDir, rowOf.get(entry.slug));
  const committed = written.length ? commitManifestsFn(manifestsDir, `Manifest: export ${written.length} from D1`) : false;
  return { ...result, committed, complete: entries.every(({ action }) => action !== 'skip') };
}

/**
 * With the files store active, each shard's orphan files go under its lease and only if still unplaced, so a
 * files-mode deploy of that slug cannot race the deletion. With d1 active no files-mode deploy can run.
 */
async function removeOrphanFiles(db, manifestsDir, files) {
  const remove = async ({ shard, slug }) => {
    if (!(await getPlacement(db, slug))) removeManifestRecord(manifestsDir, shard, slug);
  };
  if ((await readActiveStore(db)) === 'd1') return Promise.all(files.map(remove));
  for (const shard of new Set(files.map((file) => file.shard))) {
    await withShardLock(db, shard, async () => {
      for (const file of files.filter((entry) => entry.shard === shard)) await remove(file);
    });
  }
}

/** Removes orphan rows (guarded: only while still unplaced) and orphan files (one commit). Dry run unless `apply`. */
export async function pruneManifests({ db, manifestsDir, commitManifestsFn, apply = false }) {
  const { orphans } = await readState(db, manifestsDir);
  const result = { mode: apply ? 'apply' : 'dry-run', summary: orphanCounts(orphans), orphans };
  if (!apply) return result;
  if (orphans.rows.length) await db.batch(orphans.rows.map(({ slug }) => deleteOrphanRow(slug)));
  await removeOrphanFiles(db, manifestsDir, orphans.files);
  const committed = orphans.files.length ? commitManifestsFn(manifestsDir, `Manifest: prune ${orphans.files.length} unplaced`) : false;
  return { ...result, committed };
}
