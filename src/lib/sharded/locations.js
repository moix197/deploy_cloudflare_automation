// Where each demo is served, published for the routing Worker so that it never reads D1: one Workers KV entry per
// demo, `<slug>` -> origin (`https://<id8>.<shard>.pages.dev`). D1 stays the record; `locations sync` repairs drift.
// A deployment is immutable and keeps every demo it was made with, so a publish only has to write its own entry.
import { readFileSync } from 'node:fs';

import { upstreamOrigin } from '../../../worker/src/routing.js';
import { CliError, CloudflareHttpError } from '../../errors.js';
import { OFFLINE_FINGERPRINT } from './manifestStore.js';

const WORKER_CONFIG = new URL('../../../worker/wrangler.toml', import.meta.url);
const NAMESPACE_PATTERN = /\[\[kv_namespaces\]\]\s*\nbinding = "LOCATIONS"\s*\nid = "([0-9a-f]{32})"/;
const MAX_ATTEMPTS = 3;
// Workers KV's own maximum for one list call.
const LIST_LIMIT = 1000;

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The LOCATIONS namespace id in worker/wrangler.toml (one source for Worker and deployer), or null while it is the placeholder. */
export function configuredNamespaceId(toml = readFileSync(WORKER_CONFIG, 'utf8')) {
  return NAMESPACE_PATTERN.exec(toml.replaceAll('\r\n', '\n'))?.[1] ?? null;
}

// Every call here is idempotent. A 429 is not retried (.ai/decisions/no-retry-on-rate-limit.md).
const isRetryable = (error) => error instanceof TypeError || (error instanceof CloudflareHttpError && error.status >= 500);

async function withRetry(call, sleep) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS || !isRetryable(error)) throw error;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

function assertAllKeys(result) {
  if (result?.unsuccessful_keys?.length) throw new CliError(`Workers KV refused: ${result.unsuccessful_keys.join(', ')}`, 'LOCATION_WRITE_REFUSED');
}

/** `{list, put, remove}` over the KV REST API. The origin is also the entry's metadata, so `list` returns it without reading each key. */
export function createLocationStore({ apiToken, accountId, namespaceId, cloudflareFetchFn, sleep = sleepMs }) {
  const base = `/accounts/${encodeURIComponent(accountId)}/storage/kv/namespaces/${namespaceId}`;
  const call = (path, options) => withRetry(() => cloudflareFetchFn(`${base}${path}`, { apiToken, ...options }), sleep);
  return {
    /** Every published entry: Map slug -> origin. */
    async list() {
      const found = new Map();
      let cursor = '';
      do {
        const query = `limit=${LIST_LIMIT}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
        const { result, info } = await call(`/keys?${query}`, { withInfo: true });
        for (const { name, metadata } of result) found.set(name, metadata?.origin ?? null);
        cursor = info?.cursor;
      } while (cursor);
      return found;
    },
    async put(entries) {
      if (!entries.length) return;
      assertAllKeys(await call('/bulk', { method: 'PUT', body: entries.map(({ slug, origin }) => ({ key: slug, value: origin, metadata: { origin } })) }));
    },
    async remove(slugs) {
      if (slugs.length) assertAllKeys(await call('/bulk/delete', { method: 'POST', body: slugs }));
    },
  };
}

// A demo's own last deployment (its manifest row, when that is the placement's current deploy), else its shard's latest.
const PLACED_SQL = `SELECT p.slug, p.shard, COALESCE(m.deployment_url, d.url) AS url FROM demo_placements p
  LEFT JOIN demo_manifests m ON m.slug = p.slug AND m.shard = p.shard AND m.fingerprint = p.fingerprint AND m.deployed_at = p.updated_at
  LEFT JOIN shard_deployments d ON d.shard = p.shard
  WHERE p.fingerprint IS NOT '${OFFLINE_FINGERPRINT}' ORDER BY p.slug`;

/** Every served demo as D1 records it: `[{slug, shard, origin}]`. */
export async function readPlacedLocations(db) {
  const rows = await db.query(PLACED_SQL);
  return rows.map(({ slug, shard, url }) => ({ slug, shard, origin: upstreamOrigin(shard, url) }));
}

/**
 * After D1 recorded a publish or removal, under the same shard lease: writes the demo's entry and drops those of
 * `gone`. The change is already live and recorded, so a failure says how to finish instead of asking for a rerun.
 */
export async function publishLocation(locations, { slug, shard, deploymentUrl = null, gone = [] }) {
  if (!locations) return null;
  const origin = deploymentUrl && upstreamOrigin(shard, deploymentUrl);
  try {
    if (origin) await locations.put([{ slug, origin }]);
    await locations.remove(gone);
  } catch (error) {
    throw new CliError(`"${slug}" is recorded in D1 but its public address was not updated (${error.message}). Run \`locations sync --apply\``, 'LOCATION_NOT_PUBLISHED');
  }
  return origin;
}
