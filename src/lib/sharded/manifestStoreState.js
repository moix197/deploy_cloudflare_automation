// Which manifest store is active is D1 state (`shard_settings`, factory-cli migration 0027), never a per-process
// env var, so two runs can never use different stores. Missing table or row = `files` (behaviour before A6).
// While `d1` is active, every `<shard>` lease row is held forever by SWITCH_HOLDER: code that only knows the files
// store (old checkouts) can never take a shard and stops with SHARD_LOCK_TIMEOUT; the d1 store leases `d1:<shard>`.
import { CliError, ManifestStoreEnvMismatchError } from '../../errors.js';
import { isMissingTable } from './manifestRows.js';
import { OFFLINE_FINGERPRINT } from './manifestStore.js';

export const STORE_KEY = 'manifest_store';
export const SWITCH_HOLDER = 'manifest-store-switch';
const NEVER_EXPIRES = 8_640_000_000_000_000;

export async function readActiveStore(db) {
  try {
    const [row] = await db.query('SELECT value FROM shard_settings WHERE key = ?', [STORE_KEY]);
    return row?.value === 'd1' ? 'd1' : 'files';
  } catch (error) {
    if (isMissingTable(error)) return 'files';
    throw error;
  }
}

/** The active store; `expected` (DEMOS_MANIFEST_STORE) is only an assertion. */
export async function resolveActiveStore(db, expected) {
  const active = await readActiveStore(db);
  if (expected && expected !== active) throw new ManifestStoreEnvMismatchError(expected, active);
  return active;
}

/** Re-read under the shard lease: a switch that landed while this run waited for the lock aborts it. */
export async function assertStoreStill(db, store) {
  const active = await readActiveStore(db);
  if (active !== store) throw new CliError(`The active manifest store changed to "${active}" while this run waited for the shard lease; rerun`, 'MANIFEST_STORE_CHANGED');
}

export const lockKeyFor = (store, shard) => (store === 'd1' ? `d1:${shard}` : shard);

const keyList = (keys) => keys.map(() => '?').join(', ');

/** Holds each lock key forever unless someone holds it now (same rule as tryAcquireLease). */
export function takeSentinelStatements(keys, now) {
  return keys.map((key) => ({
    sql: `INSERT INTO shard_locks (shard, holder, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(shard) DO UPDATE SET holder = excluded.holder, expires_at = excluded.expires_at
      WHERE shard_locks.expires_at <= ? OR shard_locks.holder = excluded.holder`,
    params: [key, SWITCH_HOLDER, NEVER_EXPIRES, now],
  }));
}

export function releaseSentinelsStatement(keys) {
  return { sql: `DELETE FROM shard_locks WHERE holder = ? AND shard IN (${keyList(keys)})`, params: [SWITCH_HOLDER, ...keys] };
}

const countHeld = (keys) => ({ sql: `SELECT COUNT(*) AS held FROM shard_locks WHERE holder = ? AND shard IN (${keyList(keys)})`, params: [SWITCH_HOLDER, ...keys] });

export const sentinelCountStatement = countHeld;

/** SQL condition: every key is held by the switch. */
export function allSentinelsHeld(keys) {
  const count = countHeld(keys);
  return { sql: `(${count.sql}) = ${keys.length}`, params: count.params };
}

export function setStoreStatement(store, condition) {
  return {
    sql: `INSERT INTO shard_settings (key, value) SELECT ?, ? WHERE ${condition.sql} ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    params: [STORE_KEY, store, ...condition.params],
  };
}

export const readStoreStatement = { sql: 'SELECT value FROM shard_settings WHERE key = ?', params: [STORE_KEY] };

/** SQL condition: every live placement has a manifest row of exactly its current deploy. */
export const ROWS_MATCH_PLACEMENTS = {
  sql: `NOT EXISTS (SELECT 1 FROM demo_placements p WHERE p.fingerprint IS NOT ? AND NOT EXISTS (
    SELECT 1 FROM demo_manifests m WHERE m.slug = p.slug AND m.shard = p.shard AND m.fingerprint = p.fingerprint AND m.deployed_at = p.updated_at))`,
  params: [OFFLINE_FINGERPRINT],
};
