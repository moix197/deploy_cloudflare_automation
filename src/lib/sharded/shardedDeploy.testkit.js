// Tests only: a stand-in for the Pages API and throwaway site dirs + manifest store for sharded deploys.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { deploySharded } from './shardedDeploy.js';
import { createSqliteD1 } from './sqliteD1.testkit.js';

// Tests set the expected store explicitly; an operator's exported DEMOS_MANIFEST_STORE must not leak in.
delete process.env.DEMOS_MANIFEST_STORE;

export function jwt(expSeconds) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ exp: expSeconds })}.sig`;
}

/**
 * Stands in for the Pages API: remembers stored hashes per shard and every deployment's manifest.
 * `locations` is the Workers KV namespace
 * (slug -> origin; pages of `listPage` keys); `failLocations` makes its writes fail with that error.
 */
export function fakePages() {
  const stored = new Map();
  const deployments = [];
  const uploads = [];
  const upserts = [];
  const locations = new Map();
  const state = { failLocations: null, listPage: 1000 };
  const hashesOf = (shard) => stored.get(shard) ?? stored.set(shard, new Set()).get(shard);
  let tokenShard;
  const answerLocations = (path, method, body) => {
    if (path.startsWith('/keys?')) {
      const start = Number(new URLSearchParams(path.slice(6)).get('cursor') ?? 0);
      const end = start + state.listPage;
      const result = [...locations].slice(start, end).map(([name, origin]) => ({ name, metadata: { origin } }));
      return { result, info: { cursor: end < locations.size ? String(end) : '' } };
    }
    if (state.failLocations) throw state.failLocations;
    if (path === '/bulk' && method === 'PUT') for (const { key, value } of body) locations.set(key, value);
    else if (path === '/bulk/delete' && method === 'POST') for (const key of body) locations.delete(key);
    else throw new Error(`unexpected ${method} ${path}`);
    return { unsuccessful_keys: [] };
  };
  const cloudflareFetchFn = async (path, { method = 'GET', body } = {}) => {
    const kv = path.match(/^\/accounts\/acc\/storage\/kv\/namespaces\/[0-9a-f]{32}(\/.*)$/);
    if (kv) return answerLocations(kv[1], method, body);
    const token = path.match(/^\/accounts\/acc\/pages\/projects\/([^/]+)\/upload-token$/);
    if (token) {
      tokenShard = token[1];
      return { jwt: jwt(Math.floor(Date.now() / 1000) + 600) };
    }
    if (path === '/pages/assets/check-missing') return body.hashes.filter((h) => !hashesOf(tokenShard).has(h));
    if (path === '/pages/assets/upload') {
      for (const file of body) hashesOf(tokenShard).add(file.key);
      uploads.push(...body.map((file) => file.key));
      return true;
    }
    if (path === '/pages/assets/upsert-hashes') {
      upserts.push(body.hashes);
      return true;
    }
    const deployment = path.match(/^\/accounts\/acc\/pages\/projects\/([^/]+)\/deployments$/);
    if (deployment && method === 'POST') {
      deployments.push({ shard: deployment[1], branch: body.get('branch'), manifest: JSON.parse(body.get('manifest')) });
      return { url: `https://${deployments.length}.${deployment[1]}.pages.dev` };
    }
    throw new Error(`unexpected ${method} ${path}`);
  };
  return { cloudflareFetchFn, deployments, uploads, upserts, locations, state };
}

function makeSite(files) {
  const dir = mkdtempSync(join(tmpdir(), 'cfpd-sharded-'));
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), contents);
  }
  return dir;
}

/** Site dirs plus a fresh local manifest store (`state.manifestsDir`, git commits stubbed out, files store unless `manifestStore`). */
export async function withSites(sites, fn, { manifestStore = 'files' } = {}) {
  const dirs = Object.fromEntries(Object.entries(sites).map(([key, files]) => [key, makeSite(files)]));
  const manifestsDir = mkdtempSync(join(tmpdir(), 'cfpd-manifests-'));
  try {
    await fn(dirs, { manifestsDir, commitManifestsFn: () => false, manifestStore });
  } finally {
    for (const dir of [...Object.values(dirs), manifestsDir]) rmSync(dir, { recursive: true, force: true });
  }
}

export const TEST_SHARD = 'wx-demos-01';

/** alpha, beta, gamma deployed with the files store onto wx-demos-01 (the state before the switch). */
export async function deployThreeWithFiles(dirs, state) {
  const db = createSqliteD1();
  const pages = fakePages();
  const options = { db, resolveAuthFn: () => ({ apiToken: 't', accountId: 'acc' }), waitUntilServingFn: async () => true, cloudflareFetchFn: pages.cloudflareFetchFn, ...state };
  for (const [key, slug] of [['a', 'alpha'], ['b', 'beta'], ['c', 'gamma']]) {
    await db.query("INSERT OR IGNORE INTO demo_placements (slug, shard, lead_id, file_count, updated_at) VALUES (?, ?, NULL, 0, 'x')", [slug, TEST_SHARD]);
    await deploySharded({ dir: dirs[key], slug, ...options });
  }
  return { db, pages, options, store: { db, manifestsDir: state.manifestsDir, commitManifestsFn: state.commitManifestsFn } };
}
