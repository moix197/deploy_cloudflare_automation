// Tests only: a stand-in for the Pages API and throwaway site dirs + manifest store for sharded deploys.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function jwt(expSeconds) {
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part({ exp: expSeconds })}.sig`;
}

/** Stands in for the Pages API: remembers stored hashes per shard and every deployment's manifest. */
export function fakePages() {
  const stored = new Map();
  const deployments = [];
  const uploads = [];
  const upserts = [];
  const hashesOf = (shard) => stored.get(shard) ?? stored.set(shard, new Set()).get(shard);
  let tokenShard;
  const cloudflareFetchFn = async (path, { method = 'GET', body } = {}) => {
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
  return { cloudflareFetchFn, deployments, uploads, upserts };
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
