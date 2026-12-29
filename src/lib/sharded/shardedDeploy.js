import { resolve as resolvePath } from 'node:path';

import { resolveAuth, resolveDemosDatabaseId, resolveExpectedManifestStore } from '../../auth/resolveAuth.js';
import { CliError, PlacementNotFoundError, ShardFileLimitError, ShardsFullError, ShardStateMismatchError, ShardSubdomainMismatchError } from '../../errors.js';
import { cloudflareFetch } from '../cloudflareApi.js';
import { ensureProject } from '../ensureProject.js';
import { validateDir, validateSlug } from '../validate.js';
import { walkAssets } from './assets.js';
import { createD1Executor } from './d1.js';
import { configuredNamespaceId, createLocationStore, publishLocation } from './locations.js';
import { mergeSlugManifest, toSlugManifest } from './manifest.js';
import { commitManifests, DEFAULT_MANIFESTS_DIR, toManifestRecord } from './manifestStore.js';
import { assertNoUnsafeStale, collectWith, createManifestStores, otherStoreKind } from './manifestStores.js';
import { assertStoreStill, lockKeyFor, resolveActiveStore } from './manifestStoreState.js';
import { createDeployment, uploadMissingAssets, upsertManifestHashes, waitUntilServing } from './pagesDirectUpload.js';
import {
  commitUnderLease,
  getPlacement,
  readShardLoads,
  readShardPlacements,
  slugRemoveStatements,
  slugWriteStatements,
} from './placementStore.js';
import { chooseShard, isKnownShard, PAGES_FILE_LIMIT, poolShardNames, shardNames } from './shards.js';
import { withShardLock } from './shardLock.js';

function noop() {}

const isoNow = () => new Date().toISOString();

/**
 * Credentials, the D1 executor, the Cloudflare client, the published locations
 * (null until worker/wrangler.toml names their namespace) and both manifest stores
 * shared by every sharded operation; `manifestStore` (default
 * DEMOS_MANIFEST_STORE) is only the store the caller expects to be active. `db`/`cloudflareFetchFn`/`resolveAuthFn`/`lockOptions`/
 * `waitUntilServingFn`/`locationsNamespaceId`/`manifestsDir`/`commitManifestsFn` are injectable for
 * tests; real callers never pass them.
 */
export function shardedContext({
  apiToken,
  accountId,
  databaseId,
  db,
  cloudflareFetchFn = cloudflareFetch,
  resolveAuthFn = resolveAuth,
  lockOptions,
  waitUntilServingFn = waitUntilServing,
  locationsNamespaceId = configuredNamespaceId(),
  manifestsDir = DEFAULT_MANIFESTS_DIR,
  commitManifestsFn = commitManifests,
  manifestStore,
}) {
  const auth = resolveAuthFn({ apiToken, accountId });
  const executor = db ?? createD1Executor({ ...auth, databaseId: resolveDemosDatabaseId(databaseId), cloudflareFetchFn });
  const stores = createManifestStores({ db: executor, manifestsDir, commitManifestsFn });
  const locations = locationsNamespaceId ? createLocationStore({ ...auth, namespaceId: locationsNamespaceId, cloudflareFetchFn }) : null;
  const expectedStore = resolveExpectedManifestStore(manifestStore);
  return { ...auth, db: executor, cloudflareFetchFn, lockOptions, waitUntilServingFn, manifestsDir, commitManifestsFn, stores, locations, expectedStore };
}

/** ctx plus the active store (D1 state, checked against the expected one) and the other one. */
export async function withActiveStore(ctx) {
  const kind = await resolveActiveStore(ctx.db, ctx.expectedStore);
  return { ...ctx, store: ctx.stores[kind], other: ctx.stores[otherStoreKind(kind)] };
}

/** The shard lease of the active store (`<shard>` or `d1:<shard>`), with the store re-checked under it. */
export function withStoreLease(ctx, shard, fn) {
  return withShardLock(ctx.db, shard, async (lease) => {
    await assertStoreStill(ctx.db, ctx.store.kind);
    return fn(lease);
  }, { ...ctx.lockOptions, lockKey: lockKeyFor(ctx.store.kind, shard) });
}

/**
 * Every other slug's live files on the lease's shard, verified against D1. A missing or stale one
 * named in `skipStale` (slugs the caller already judged) is left out of the deployment (taken
 * offline) and returned in `skipped`; any other stale one throws SHARD_STATE_MISMATCH listing those.
 */
async function loadOtherSlugs(ctx, lease, slug, { skipStale = [] } = {}) {
  const placements = await readShardPlacements(ctx.db, lease.shard);
  const { manifest, stale } = await collectWith(ctx.store, lease.shard, placements, slug);
  await assertNoUnsafeStale({ store: ctx.store, other: ctx.other, shard: lease.shard, placements, stale });
  const blocking = stale.filter((entry) => !skipStale.includes(entry.slug));
  if (blocking.length) throw new ShardStateMismatchError(lease.shard, blocking);
  return { manifest, skipped: stale };
}

function assertPinnable(slug, requested, placement) {
  if (!isKnownShard(requested)) throw new CliError(`--shard ${requested} is not one of ${shardNames().join(', ')}`, 'UNKNOWN_SHARD');
  if (placement && placement.shard !== requested) throw new CliError(`"${slug}" is placed on ${placement.shard}, not ${requested}; a placed demo never moves`, 'SHARD_PIN_CONFLICT');
}

/** `requested` (`--shard`) pins a new slug to that shard, reserved ones included; without it a new slug only goes to the pool. */
export async function pickShard(db, slug, fileCount, requested = null) {
  const placement = await getPlacement(db, slug);
  if (requested) assertPinnable(slug, requested, placement);
  const shards = requested ? [requested] : poolShardNames();
  const shard = chooseShard({ placement, loads: placement ? {} : await readShardLoads(db), fileCount, shards });
  if (!shard) throw new ShardsFullError(slug, fileCount);
  return shard;
}

/** A concurrent first deploy of the same slug may have placed it elsewhere while we waited for the lock. */
async function assertPlacementOn(db, slug, shard) {
  const placement = await getPlacement(db, slug);
  if (placement && placement.shard !== shard) {
    throw new CliError(`"${slug}" was just placed on ${placement.shard} by a concurrent deploy — rerun`, 'PLACEMENT_CONFLICT');
  }
}

function assertWithinPagesLimit(shard, manifest) {
  const files = Object.keys(manifest).length;
  if (files > PAGES_FILE_LIMIT) throw new ShardFileLimitError(shard, files, PAGES_FILE_LIMIT);
}

/**
 * Renews before and after the slow Cloudflare calls (the lease is longer than
 * either); losing it throws, so nothing is committed to D1.
 */
async function publishManifest(ctx, lease, manifest) {
  const cloudflare = { shard: lease.shard, manifest, apiToken: ctx.apiToken, accountId: ctx.accountId, cloudflareFetchFn: ctx.cloudflareFetchFn };
  await lease.renew();
  await upsertManifestHashes(cloudflare);
  await lease.renew();
  const deployment = await createDeployment(cloudflare);
  await lease.renew();
  await ctx.waitUntilServingFn(deployment.url, probePath(manifest));
  await lease.renew();
  return deployment;
}

function probePath(manifest) {
  const [first] = Object.keys(manifest);
  return first ? encodeURI(first) : '/';
}

/**
 * D1 first: a lost lease records nothing. With the files store, a D1 row whose file never got
 * written is caught as a fingerprint mismatch by the shard's next deploy; the d1 store writes the
 * manifest row in this same transaction.
 */
async function recordLiveManifest(ctx, lease, record, skipped) {
  await commitUnderLease(ctx.db, lease, [...slugWriteStatements({ lease, record, skipped }), ...ctx.store.liveStatements(lease, record)]);
  return ctx.store.afterLive(record);
}

async function publishSlug(ctx, lease, { slug, leadId, slugManifest, skipStale }) {
  await assertPlacementOn(ctx.db, slug, lease.shard);
  const others = await loadOtherSlugs(ctx, lease, slug, { skipStale });
  const merged = mergeSlugManifest(others.manifest, slug, slugManifest);
  assertWithinPagesLimit(lease.shard, merged);
  const deployment = await publishManifest(ctx, lease, merged);
  const record = toManifestRecord({ slug, shard: lease.shard, leadId, files: slugManifest, deployedAt: isoNow(), deploymentUrl: deployment.url });
  const manifest = await recordLiveManifest(ctx, lease, record, others.skipped);
  const gone = others.skipped.map((entry) => entry.slug);
  const location = await publishLocation(ctx.locations, { slug, shard: lease.shard, deploymentUrl: deployment.url, gone });
  return { deployment, manifest, location, skipped: others.skipped };
}

/**
 * Publishes `dir` as `/<slug>/` inside one of the shared shard projects
 * without needing any other demo's files locally: upload this slug's
 * missing assets, then, under the shard's lease, merge its entries with the
 * other demos' stored manifests (each verified against its D1 fingerprint),
 * create the deployment, record placement + fingerprint (+ the manifest row
 * with the d1 store) in one D1 transaction (files store: then write this
 * slug's manifest file). `skipStale` (slug list)
 * leaves those neighbours out (offline) if stale instead of aborting.
 */
export async function deploySharded({ dir, slug, leadId = null, skipStale = [], shard: requestedShard = null, onProgress = noop, ...options } = {}) {
  validateSlug(slug);
  const absoluteDir = resolvePath(validateDir(dir));
  const ctx = await withActiveStore(shardedContext(options));
  const assets = walkAssets(absoluteDir);
  const shard = await pickShard(ctx.db, slug, assets.length, requestedShard);

  onProgress('uploading');
  const { uploaded } = await uploadMissingAssets({ shard, assets, apiToken: ctx.apiToken, accountId: ctx.accountId, cloudflareFetchFn: ctx.cloudflareFetchFn });

  onProgress('publishing');
  const slugManifest = toSlugManifest(slug, assets);
  // Timestamps let concurrent same-shard deploys show they ran one after the other.
  const lock = { requestedAt: isoNow() };
  const { deployment, manifest, location, skipped } = await withStoreLease(ctx, shard, (lease) => {
    lock.acquiredAt = isoNow();
    return publishSlug(ctx, lease, { slug, leadId, slugManifest, skipStale });
  });
  lock.releasedAt = isoNow();
  return {
    status: 'deployed',
    slug,
    shard,
    url: `https://${shard}.pages.dev/${slug}/`,
    deploymentUrl: deployment.url,
    files: assets.length,
    uploaded,
    lock,
    manifest,
    location,
    skipped,
  };
}

async function unpublishSlug(ctx, lease, slug, skipStale) {
  const { manifest, skipped } = await loadOtherSlugs(ctx, lease, slug, { skipStale });
  const deployment = await publishManifest(ctx, lease, manifest);
  const statements = slugRemoveStatements({ lease, slug, deploymentUrl: deployment.url, updatedAt: isoNow(), skipped });
  await commitUnderLease(ctx.db, lease, [...statements, ...ctx.store.removeStatements(lease, slug)]);
  ctx.store.afterRemove(lease.shard, slug);
  await publishLocation(ctx.locations, { slug, shard: lease.shard, gone: [slug, ...skipped.map((entry) => entry.slug)] });
  return skipped;
}

/**
 * Takes `/<slug>/` out of its shard: redeploys the shard without it and drops its placement and
 * manifest file. `skipStale` as in deploySharded.
 */
export async function removeSharded({ slug, skipStale = [], ...options } = {}) {
  validateSlug(slug);
  const ctx = await withActiveStore(shardedContext(options));
  const placement = await getPlacement(ctx.db, slug);
  if (!placement) throw new PlacementNotFoundError(slug);
  const skipped = await withStoreLease(ctx, placement.shard, (lease) => unpublishSlug(ctx, lease, slug, skipStale));
  return { status: 'removed', slug, shard: placement.shard, skipped };
}

/**
 * Idempotently creates the shard projects and confirms each is served at
 * `<name>.pages.dev`, the address the routing Worker proxies to.
 * `ensureProjectFn`/`resolveAuthFn` are injectable for tests; real callers never pass them.
 */
export async function initShards({ shards = shardNames(), apiToken, accountId, ensureProjectFn = ensureProject, resolveAuthFn = resolveAuth } = {}) {
  const auth = resolveAuthFn({ apiToken, accountId });
  for (const name of shards) {
    const project = await ensureProjectFn({ slug: name, ...auth });
    if (project.subdomain !== `${name}.pages.dev`) throw new ShardSubdomainMismatchError(name, project.subdomain);
  }
  return { status: 'ready', shards, count: shards.length };
}
