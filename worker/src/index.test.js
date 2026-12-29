import { test } from 'node:test';
import assert from 'node:assert/strict';

import { FRAME_ANCESTORS } from './headers.js';
import { handleRequest } from './index.js';
import { PLACEMENTS_SNAPSHOT } from './placementsSnapshot.js';
import { demoSlugFromHost, isShardName, isUpstreamOrigin, passthroughSubdomains, publicLocation, upstreamOrigin, upstreamUrl } from './routing.js';
import { VISIT_WRITE_LIMIT } from './visitLimit.js';

const BASE = 'web-express.com.ar';
const DEPLOYMENT = 'https://0123abcd.wx-demos-03.pages.dev';

test('demoSlugFromHost accepts one valid label under the base domain only', () => {
  assert.equal(demoSlugFromHost('bellevue.web-express.com.ar', BASE), 'bellevue');
  assert.equal(demoSlugFromHost('Don-Mario.Web-Express.com.ar.', BASE), 'don-mario');
  assert.equal(demoSlugFromHost('bellevue.web-express.com.ar:443', BASE), 'bellevue');
  assert.equal(demoSlugFromHost('web-express.com.ar', BASE), null);
  assert.equal(demoSlugFromHost('www.web-express.com.ar', BASE), null);
  assert.equal(demoSlugFromHost('a.b.web-express.com.ar', BASE), null);
  assert.equal(demoSlugFromHost('-bad.web-express.com.ar', BASE), null);
  assert.equal(demoSlugFromHost('bellevue.web-express.com.ar.evil.com', BASE), null);
  assert.equal(demoSlugFromHost('xweb-express.com.ar', BASE), null);
});

test('passthroughSubdomains parses the wrangler var and always keeps www', () => {
  assert.deepEqual([...passthroughSubdomains()], ['www']);
  assert.deepEqual([...passthroughSubdomains(' Mail , zmail._domainkey,,')], ['www', 'mail', 'zmail._domainkey']);
  assert.equal(demoSlugFromHost('mail.web-express.com.ar', BASE, passthroughSubdomains('mail')), null);
  assert.equal(demoSlugFromHost('mail.web-express.com.ar', BASE), 'mail');
});

test('upstreamUrl keeps path and query under /<slug>', () => {
  const url = new URL('https://demo.web-express.com.ar/about/?x=1&y=2');
  assert.equal(upstreamUrl(DEPLOYMENT, 'demo', url), `${DEPLOYMENT}/demo/about/?x=1&y=2`);
  assert.equal(upstreamUrl(DEPLOYMENT, 'demo', new URL('https://demo.web-express.com.ar/')), `${DEPLOYMENT}/demo/`);
});

test('upstreamOrigin trusts only a deployment URL of that same shard, else the alias', () => {
  assert.equal(upstreamOrigin('wx-demos-03', DEPLOYMENT), DEPLOYMENT);
  assert.equal(upstreamOrigin('wx-demos-03', null), 'https://wx-demos-03.pages.dev');
  assert.equal(upstreamOrigin('wx-demos-03', 'https://0123abcd.wx-demos-04.pages.dev'), 'https://wx-demos-03.pages.dev');
  assert.equal(upstreamOrigin('wx-demos-03', 'https://0123abcd.wx-demos-03.pages.dev.evil.com'), 'https://wx-demos-03.pages.dev');
  assert.equal(upstreamOrigin('wx-demos-03', 'https://0123abcd.wx-demos-03.pages.dev/x'), 'https://wx-demos-03.pages.dev');
});

test('publicLocation strips the /<slug> prefix from shard redirects only', () => {
  const ctx = { origin: DEPLOYMENT, slug: 'demo', publicOrigin: 'https://demo.web-express.com.ar' };
  assert.equal(publicLocation('/demo/about/', ctx), '/about/');
  assert.equal(publicLocation('/demo', ctx), '/');
  assert.equal(publicLocation('/demo?x=1', ctx), '/?x=1');
  assert.equal(publicLocation(`${DEPLOYMENT}/demo/about/`, ctx), 'https://demo.web-express.com.ar/about/');
  assert.equal(publicLocation('/demo-two/x', ctx), '/demo-two/x');
  assert.equal(publicLocation('https://elsewhere.com/demo/x', ctx), 'https://elsewhere.com/demo/x');
});

/**
 * `placements`: slug → published origin, or slug → shard (published at DEPLOYMENT). Looking anything up in D1 throws.
 * `run` answers write statements (recorded in `runs`); default: one row changed.
 */
function fakeEnv(placements, { run = async () => ({ meta: { changes: 1 } }) } = {}) {
  const queries = [];
  const runs = [];
  return {
    queries,
    runs,
    env: {
      DEMO_BASE_DOMAIN: BASE,
      LOCATIONS: {
        get: async (slug) => {
          queries.push(slug);
          const published = placements[slug] ?? null;
          return published === 'wx-demos-03' ? DEPLOYMENT : published;
        },
      },
      DB: {
        prepare: (sql) => ({
          bind: (...params) => ({
            first: async () => assert.fail('serving a demo read D1'),
            run: async () => {
              runs.push({ sql, params });
              return run();
            },
          }),
        }),
      },
    },
  };
}

function fakeCache() {
  const entries = new Map();
  return {
    entries,
    match: async (key) => entries.get(key)?.clone(),
    put: async (key, response) => {
      entries.set(key, response);
    },
    delete: async (key) => entries.delete(key),
  };
}

function fakeCtx() {
  const pending = [];
  return { pending, waitUntil: (promise) => pending.push(promise) };
}

function recordingFetch(respond = () => new Response('upstream')) {
  const calls = [];
  const fetchFn = async (request) => {
    calls.push(request);
    return respond(request);
  };
  return { calls, fetchFn };
}

test('a placed demo is proxied to its shard path and the lookup is cached', async () => {
  const { env, queries } = fakeEnv({ demo: 'wx-demos-03' });
  const cache = fakeCache();
  const { calls, fetchFn } = recordingFetch();
  for (let i = 0; i < 2; i += 1) {
    const ctx = fakeCtx();
    const response = await handleRequest(new Request('https://demo.web-express.com.ar/img/a.webp?v=2'), env, ctx, { fetchFn, cache });
    await Promise.all(ctx.pending);
    assert.equal(await response.text(), 'upstream');
  }
  assert.deepEqual(calls.map((r) => r.url), [`${DEPLOYMENT}/demo/img/a.webp?v=2`, `${DEPLOYMENT}/demo/img/a.webp?v=2`]);
  assert.equal(calls[0].redirect, 'manual');
  assert.equal(queries.length, 1);
  assert.match(cache.entries.values().next().value.headers.get('Cache-Control'), /max-age=15/);
});

test('a demo published at its shard alias is proxied through it', async () => {
  const { env } = fakeEnv({ demo: 'https://wx-demos-03.pages.dev' });
  const { calls, fetchFn } = recordingFetch();
  await handleRequest(new Request('https://demo.web-express.com.ar/x'), env, fakeCtx(), { fetchFn, cache: fakeCache() });
  assert.equal(calls[0].url, 'https://wx-demos-03.pages.dev/demo/x');
});

test('shard redirects come back with the public path', async () => {
  const { env } = fakeEnv({ demo: 'wx-demos-03' });
  const { fetchFn } = recordingFetch(() => new Response(null, { status: 308, headers: { Location: '/demo/about/' } }));
  const response = await handleRequest(new Request('https://demo.web-express.com.ar/about'), env, fakeCtx(), { fetchFn, cache: fakeCache() });
  assert.equal(response.status, 308);
  assert.equal(response.headers.get('Location'), '/about/');
});

test('an unknown demo host gets the branded 404 page and the miss is cached', async () => {
  const { env, queries } = fakeEnv({});
  const { calls, fetchFn } = recordingFetch();
  const cache = fakeCache();
  const ctx = fakeCtx();
  const response = await handleRequest(new Request('https://nobody.web-express.com.ar/x'), env, ctx, { fetchFn, cache });
  await Promise.all(ctx.pending);
  assert.equal(response.status, 404);
  assert.match(response.headers.get('Content-Type'), /text\/html/);
  assert.match(await response.text(), /Demo no encontrada/);
  const head = await handleRequest(new Request('https://nobody.web-express.com.ar/', { method: 'HEAD' }), env, fakeCtx(), { fetchFn, cache });
  assert.equal(head.status, 404);
  assert.equal(calls.length, 0);
  assert.equal(queries.length, 1);
  assert.match(cache.entries.values().next().value.headers.get('Cache-Control'), /max-age=15/);
});

test('the apex, www, PASSTHROUGH_SUBDOMAINS and non-slug hosts pass through without a lookup', async () => {
  const { env, queries } = fakeEnv({});
  env.PASSTHROUGH_SUBDOMAINS = 'mail';
  const { calls, fetchFn } = recordingFetch(() => new Response('origin'));
  const hosts = ['web-express.com.ar', 'www.web-express.com.ar', 'mail.web-express.com.ar', 'zmail._domainkey.web-express.com.ar', 'other.com'];
  for (const host of hosts) {
    const response = await handleRequest(new Request(`https://${host}/`), env, fakeCtx(), { fetchFn, cache: fakeCache() });
    assert.equal(await response.text(), 'origin', host);
  }
  assert.equal(calls.length, hosts.length);
  assert.equal(queries.length, 0);
});

test('an invalid published origin is never proxied: it counts as a failed lookup', async () => {
  const { env } = fakeEnv({ demo: 'https://evil.example.com' });
  const { calls, fetchFn } = recordingFetch();
  const request = new Request('https://demo.web-express.com.ar/');
  await handleRequest(request, env, fakeCtx(), { fetchFn, cache: fakeCache(), snapshot: {} });
  assert.deepEqual(calls, [request]);
  await handleRequest(request, env, fakeCtx(), { fetchFn, cache: fakeCache(), snapshot: { demo: ['wx-demos-03', DEPLOYMENT] } });
  assert.equal(calls[1].url, `${DEPLOYMENT}/demo/`);
});

test('non-GET/HEAD requests to a demo get 405 and never reach the shard', async () => {
  const { env } = fakeEnv({ demo: 'wx-demos-03' });
  const { calls, fetchFn } = recordingFetch();
  const response = await handleRequest(new Request('https://demo.web-express.com.ar/form', { method: 'POST', body: 'x' }), env, fakeCtx(), { fetchFn, cache: fakeCache() });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('Allow'), 'GET, HEAD');
  assert.equal(calls.length, 0);
});

test('a failed lookup for a slug with no fallback passes the request through and is not cached', async () => {
  const { env } = fakeEnv({});
  env.LOCATIONS = { get: async () => { throw new Error('kv down'); } };
  const cache = fakeCache();
  const ctx = fakeCtx();
  const { calls, fetchFn } = recordingFetch();
  const request = new Request('https://demo.web-express.com.ar/');
  await handleRequest(request, env, ctx, { fetchFn, cache });
  assert.equal(calls[0], request);
  assert.equal(ctx.pending.length, 0);
  assert.equal(cache.entries.size, 0);
});

const SHORT_KEY = `https://${BASE}/__demo-origin/demo`;
const LAST_GOOD_KEY = `https://${BASE}/__demo-origin-last-good/demo`;
const SNAPSHOT_ORIGIN = 'https://89abcdef.wx-demos-04.pages.dev';

/** An env whose locations and D1 answer until `state.down`, counting lookups in `state.lookups`. */
function flakyEnv(placements) {
  const { env } = fakeEnv(placements);
  const state = { down: false, lookups: 0 };
  const { prepare } = env.DB;
  const { get } = env.LOCATIONS;
  const failing = { bind: () => ({ run: async () => { throw new Error('d1 down'); } }) };
  env.DB.prepare = (sql) => (state.down ? failing : prepare(sql));
  env.LOCATIONS.get = async (slug) => {
    state.lookups += 1;
    if (state.down) throw new Error('kv down');
    return get(slug);
  };
  return { env, state };
}

async function visitDemo({ env, cache, snapshot = {}, host = 'demo' }) {
  const ctx = fakeCtx();
  const { calls, fetchFn } = recordingFetch(() => new Response('page', { headers: { 'Content-Type': 'text/html' } }));
  const response = await handleRequest(new Request(`https://${host}.${BASE}/`), env, ctx, { fetchFn, cache, snapshot });
  await Promise.all(ctx.pending);
  return { response, url: calls[0]?.url };
}

test('locations down: the last good origin wins over the snapshot, and they are not asked on every request', async () => {
  const { env, state } = flakyEnv({ demo: 'wx-demos-03' });
  const cache = fakeCache();
  await visitDemo({ env, cache });
  assert.match(cache.entries.get(LAST_GOOD_KEY).headers.get('Cache-Control'), /max-age=86400/);
  cache.entries.delete(SHORT_KEY);
  Object.assign(state, { down: true, lookups: 0 });
  for (let i = 0; i < 3; i += 1) {
    const { url } = await visitDemo({ env, cache, snapshot: { demo: ['wx-demos-04', SNAPSHOT_ORIGIN] } });
    assert.equal(url, `${DEPLOYMENT}/demo/`);
  }
  assert.equal(state.lookups, 1);
  assert.match(cache.entries.get(SHORT_KEY).headers.get('Cache-Control'), /max-age=15/);
});

test('locations and D1 down: without a last good origin the snapshot serves the page, also with visit tracking on', async () => {
  const { env, state } = flakyEnv({});
  state.down = true;
  env.VISIT_SALT = 'salt';
  const cache = fakeCache();
  const { response, url } = await visitDemo({ env, cache, snapshot: { demo: ['wx-demos-04', SNAPSHOT_ORIGIN] } });
  assert.equal(url, `${SNAPSHOT_ORIGIN}/demo/`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'page');
  assert.equal(cache.entries.has(LAST_GOOD_KEY), false);
});

test('locations down: slugs in no fallback, Object.prototype names and invalid fallback values are never proxied', async () => {
  const { env, state } = flakyEnv({});
  state.down = true;
  for (const [host, snapshot] of [['demo', {}], ['constructor', {}], ['demo', { demo: ['evil.example.com', 'https://evil.example.com'] }]]) {
    const cache = fakeCache();
    cache.entries.set(LAST_GOOD_KEY, new Response('https://evil.example.com'));
    const { url } = await visitDemo({ env, cache, snapshot, host });
    assert.equal(url, `https://${host}.${BASE}/`);
    assert.equal(cache.entries.has(`https://${BASE}/__demo-origin/${host}`), false);
  }
});

test('locations back: they are the truth again, and a removed demo is a 404 that also drops the last good origin', async () => {
  const { env, state } = flakyEnv({});
  const cache = fakeCache();
  cache.entries.set(LAST_GOOD_KEY, new Response(DEPLOYMENT));
  const snapshot = { demo: ['wx-demos-04', SNAPSHOT_ORIGIN] };
  state.down = true;
  assert.equal((await visitDemo({ env, cache, snapshot })).response.status, 200);
  state.down = false;
  cache.entries.delete(SHORT_KEY);
  assert.equal((await visitDemo({ env, cache, snapshot })).response.status, 404);
  assert.equal(cache.entries.has(LAST_GOOD_KEY), false);
});

test('the bundled snapshot holds only valid slugs, shards and deployment URLs of that shard', () => {
  const entries = Object.entries(PLACEMENTS_SNAPSHOT);
  assert.ok(entries.length > 0);
  for (const [slug, [shard, url]] of entries) {
    assert.equal(demoSlugFromHost(`${slug}.${BASE}`, BASE), slug);
    assert.ok(isShardName(shard), slug);
    assert.equal(upstreamOrigin(shard, url), url, slug);
  }
});

test('a shard 404 is replaced by the demo 404.html (status stays 404) when it exists', async () => {
  const { env } = fakeEnv({ demo: 'wx-demos-03' });
  const { calls, fetchFn } = recordingFetch((request) =>
    request.url.endsWith('/demo/404.html') ? new Response('custom', { status: 200, headers: { 'Content-Type': 'text/html' } }) : new Response('pages 404', { status: 404 }));
  const response = await handleRequest(new Request('https://demo.web-express.com.ar/nope'), env, fakeCtx(), { fetchFn, cache: fakeCache() });
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'custom');
  assert.equal(response.headers.get('Content-Type'), 'text/html');
  assert.deepEqual(calls.map((r) => r.url), [`${DEPLOYMENT}/demo/nope`, `${DEPLOYMENT}/demo/404.html`]);
});

test('a shard 404 stays as is when the demo has no 404.html', async () => {
  const { env } = fakeEnv({ demo: 'wx-demos-03' });
  const { fetchFn } = recordingFetch(() => new Response('pages 404', { status: 404 }));
  const response = await handleRequest(new Request('https://demo.web-express.com.ar/nope'), env, fakeCtx(), { fetchFn, cache: fakeCache() });
  assert.equal(response.status, 404);
  assert.equal(await response.text(), 'pages 404');
});

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const OWNER_SECRET = 'owner-secret';

function trackingEnv(options) {
  const fake = fakeEnv({ demo: 'wx-demos-03' }, options);
  Object.assign(fake.env, { VISIT_SALT: 'salt', OWNER_LINK_SECRET: OWNER_SECRET });
  return fake;
}

function demoRequest(path, headers = {}) {
  return new Request(`https://demo.web-express.com.ar${path}`, {
    headers: { 'User-Agent': CHROME_UA, 'CF-Connecting-IP': '203.0.113.7', ...headers },
  });
}

/** Shard serving HTML for `/` and `/about/`, anything else as an image. */
function shardFetch() {
  return recordingFetch((request) => {
    const isPage = /\/demo\/(about\/)?$/.test(new URL(request.url).pathname);
    return new Response('body', { headers: { 'Content-Type': isPage ? 'text/html; charset=utf-8' : 'image/webp' } });
  });
}

async function serve(request, env, { fetchFn = shardFetch().fetchFn, cache = fakeCache() } = {}) {
  const ctx = fakeCtx();
  const response = await handleRequest(request, env, ctx, { fetchFn, cache });
  await Promise.all(ctx.pending);
  return response;
}

const isInsert = (run) => run.sql.startsWith('INSERT INTO demo_visits');
const isUpdate = (run) => run.sql.startsWith('UPDATE demo_visits');

test('an HTML page view records one deduped INSERT with the visit fields', async () => {
  const { env, runs } = trackingEnv();
  const response = await serve(demoRequest('/about/?e=1'), env);
  assert.equal(await response.text(), 'body');
  assert.equal(runs.length, 1);
  assert.ok(isInsert(runs[0]));
  assert.match(runs[0].sql, /WHERE NOT EXISTS \(SELECT 1 FROM demo_visits WHERE slug = \? AND visitor_key = \? AND at > \?\)/);
  const [slug, leadSlug, at, source, path, country, asn, uaClass, isOwner, key, dedupeSlug, dedupeKey, cutoff] = runs[0].params;
  assert.deepEqual([slug, leadSlug, source, path, country, asn, uaClass, isOwner], ['demo', 'demo', 'email', '/about/', null, null, 'browser', 0]);
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.deepEqual([dedupeSlug, dedupeKey], ['demo', key]);
  assert.equal(Date.parse(at) - Date.parse(cutoff), 30 * 60 * 1000);
  assert.ok(!JSON.stringify(runs[0].params).includes('203.0.113.7'));
});

test('assets, HEAD, non-200 pages and a missing VISIT_SALT record nothing', async () => {
  const { env, runs } = trackingEnv();
  await serve(demoRequest('/img/a.webp'), env);
  await serve(new Request('https://demo.web-express.com.ar/', { method: 'HEAD' }), env);
  const { fetchFn } = recordingFetch(() => new Response('gone', { status: 404, headers: { 'Content-Type': 'text/html' } }));
  await serve(demoRequest('/nope'), env, { fetchFn });
  delete env.VISIT_SALT;
  await serve(demoRequest('/'), env);
  assert.equal(runs.length, 0);
});

test('a throwing D1 write still serves the page untouched', async () => {
  const { env } = trackingEnv({ run: async () => { throw new Error('d1 down'); } });
  const response = await serve(demoRequest('/'), env);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'body');
});

test('the owner link sets the owner cookie; a wrong or missing key falls through unchanged', async () => {
  const { env, runs } = trackingEnv();
  const { calls, fetchFn } = shardFetch();
  const owner = await serve(demoRequest(`/__wx-owner?k=${OWNER_SECRET}`), env, { fetchFn });
  assert.equal(owner.status, 200);
  assert.equal(owner.headers.get('Cache-Control'), 'no-store');
  assert.match(await owner.text(), /Owner mode on/);
  assert.match(owner.headers.get('Set-Cookie'),
    /^wx_owner=[0-9a-f]{64}; Domain=\.web-express\.com\.ar; Path=\/; Max-Age=34560000; Secure; HttpOnly; SameSite=Lax$/);
  assert.equal(calls.length, 0);
  assert.equal(runs.length, 0);
  for (const path of ['/__wx-owner?k=wrong', '/__wx-owner']) {
    const response = await serve(demoRequest(path), env, { fetchFn });
    assert.equal(response.headers.get('Set-Cookie'), null);
    assert.equal(calls.at(-1).url, `${DEPLOYMENT}/demo${path}`);
  }
  delete env.OWNER_LINK_SECRET;
  const noSecret = await serve(demoRequest('/__wx-owner?k=undefined'), env, { fetchFn });
  assert.equal(noSecret.headers.get('Set-Cookie'), null);
});

test('the owner cookie marks the visit is_owner = 1', async () => {
  const { env, runs } = trackingEnv();
  const owner = await serve(demoRequest(`/__wx-owner?k=${OWNER_SECRET}`), env);
  const cookie = owner.headers.get('Set-Cookie').split(';')[0];
  await serve(demoRequest('/', { Cookie: `theme=dark; ${cookie}` }), env);
  await serve(demoRequest('/', { Cookie: 'wx_owner=forged', 'CF-Connecting-IP': '198.51.100.1' }), env);
  assert.deepEqual(runs.map((run) => run.params[8]), [1, 0]);
});

test('an asset after a recorded page view runs the single asset_loaded UPDATE once', async () => {
  const { env, runs } = trackingEnv();
  const cache = fakeCache();
  await serve(demoRequest('/'), env, { cache });
  await serve(demoRequest('/img/a.webp'), env, { cache });
  await serve(demoRequest('/img/b.webp'), env, { cache });
  await serve(demoRequest('/img/a.webp', { 'CF-Connecting-IP': '198.51.100.1' }), env, { cache });
  assert.deepEqual(runs.map((run) => (isInsert(run) ? 'insert' : isUpdate(run) && 'update')), ['insert', 'update']);
  const [slug, key, cutoff] = runs[1].params;
  assert.deepEqual([slug, key], ['demo', runs[0].params[9]]);
  assert.match(runs[1].sql, /SET asset_loaded = 1\s+WHERE slug = \? AND visitor_key = \? AND asset_loaded = 0 AND at > \?/);
  assert.ok(Date.parse(cutoff) < Date.parse(runs[0].params[2]));
});

test('a 304 for a document is a page view; a 304 for anything else is only an asset', async () => {
  const notModified = recordingFetch(() => new Response(null, { status: 304 })).fetchFn;
  const { env, runs } = trackingEnv();
  const cache = fakeCache();
  const response = await serve(demoRequest('/?e=1', { 'Sec-Fetch-Dest': 'document' }), env, { fetchFn: notModified, cache });
  assert.equal(response.status, 304);
  await serve(demoRequest('/img/a.webp', { 'Sec-Fetch-Dest': 'image' }), env, { fetchFn: notModified, cache });
  assert.deepEqual(runs.map((run) => (isInsert(run) ? 'insert' : isUpdate(run) && 'update')), ['insert', 'update']);
  assert.deepEqual([runs[0].params[3], runs[0].params[4]], ['email', '/']);

  const { env: noDest, runs: noDestRuns } = trackingEnv();
  await serve(demoRequest('/'), noDest, { fetchFn: notModified });
  await serve(demoRequest('/img/a.webp', { 'Sec-Fetch-Dest': 'image' }), noDest, { fetchFn: notModified });
  assert.equal(noDestRuns.length, 0);
});

test('a deduped page view (no row inserted) leaves no asset marker', async () => {
  const { env, runs } = trackingEnv({ run: async () => ({ meta: { changes: 0 } }) });
  const cache = fakeCache();
  await serve(demoRequest('/'), env, { cache });
  await serve(demoRequest('/img/a.webp'), env, { cache });
  assert.equal(runs.filter(isUpdate).length, 0);
});

test('rotating the User-Agent from one IP keeps the same visitor_key (dedupe cannot be bypassed)', async () => {
  const { env, runs } = trackingEnv();
  await serve(demoRequest('/', { 'User-Agent': `${CHROME_UA} r1` }), env);
  await serve(demoRequest('/', { 'User-Agent': `${CHROME_UA} r2` }), env);
  await serve(demoRequest('/', { 'CF-Connecting-IP': '198.51.100.1' }), env);
  const keys = runs.filter(isInsert).map((run) => run.params[9]);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  assert.deepEqual([runs[0].params[10], runs[0].params[11]], ['demo', keys[0]]);
});

test('past VISIT_WRITE_LIMIT recorded visits per IP, page views still get the page but skip D1', async () => {
  const { env, runs } = trackingEnv();
  const cache = fakeCache();
  for (let i = 0; i < VISIT_WRITE_LIMIT + 5; i += 1) {
    const response = await serve(demoRequest('/', { 'User-Agent': `${CHROME_UA} ${i}` }), env, { cache });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'body');
  }
  assert.equal(runs.filter(isInsert).length, VISIT_WRITE_LIMIT);
  await serve(demoRequest('/', { 'CF-Connecting-IP': '198.51.100.1' }), env, { cache });
  assert.equal(runs.filter(isInsert).length, VISIT_WRITE_LIMIT + 1);
});

test('deduped page views (no row written) do not use up the visit-write budget', async () => {
  const { env, runs } = trackingEnv({ run: async () => ({ meta: { changes: 0 } }) });
  const cache = fakeCache();
  for (let i = 0; i < VISIT_WRITE_LIMIT + 5; i += 1) await serve(demoRequest('/'), env, { cache });
  assert.equal(runs.length, VISIT_WRITE_LIMIT + 5);
});

test('proxied demo responses (200, redirect, custom 404) carry the security headers; upstream CSP is kept', async () => {
  const { env } = fakeEnv({ demo: 'wx-demos-03' });
  const responders = [
    () => new Response('page', { headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "img-src 'self'" } }),
    () => new Response(null, { status: 308, headers: { Location: '/demo/about/' } }),
    (request) => (request.url.endsWith('/404.html') ? new Response('custom', { status: 200 }) : new Response('x', { status: 404 })),
  ];
  for (const respond of responders) {
    const response = await handleRequest(new Request('https://demo.web-express.com.ar/about'), env, fakeCtx(), { fetchFn: recordingFetch(respond).fetchFn, cache: fakeCache() });
    assert.equal(response.headers.get('X-Robots-Tag'), 'noindex, nofollow');
    assert.equal(response.headers.get('Strict-Transport-Security'), 'max-age=31536000');
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(response.headers.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.ok(response.headers.get('Content-Security-Policy').endsWith(FRAME_ANCESTORS));
  }
  const first = await handleRequest(new Request('https://demo.web-express.com.ar/'), env, fakeCtx(), { fetchFn: recordingFetch(responders[0]).fetchFn, cache: fakeCache() });
  assert.equal(first.headers.get('Content-Security-Policy'), `img-src 'self', ${FRAME_ANCESTORS}`);
});

test('passthrough hosts get no demo security headers', async () => {
  const { env } = fakeEnv({});
  const response = await handleRequest(new Request('https://lib.web-express.com.ar/library.js'), { ...env, PASSTHROUGH_SUBDOMAINS: 'lib' }, fakeCtx(), { fetchFn: recordingFetch(() => new Response('js')).fetchFn, cache: fakeCache() });
  assert.equal(response.headers.get('X-Robots-Tag'), null);
});

test('the Cookie header (owner token included) never reaches the shard; owner visits are still flagged', async () => {
  const { env, runs } = trackingEnv();
  const owner = await serve(demoRequest(`/__wx-owner?k=${OWNER_SECRET}`), env);
  const cookie = owner.headers.get('Set-Cookie').split(';')[0];
  const { calls, fetchFn } = recordingFetch((request) =>
    request.url.endsWith('/404.html') ? new Response('custom') : new Response('x', { status: 404, headers: { 'Content-Type': 'text/html' } }));
  await serve(demoRequest('/', { Cookie: `theme=dark; ${cookie}` }), env);
  await serve(demoRequest('/nope', { Cookie: cookie }), env, { fetchFn });
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.headers.get('Cookie'), null);
    assert.equal(call.headers.get('User-Agent'), CHROME_UA);
  }
  assert.deepEqual(runs.filter(isInsert).map((run) => run.params[8]), [1]);
});

test('publicLocation collapses leading slashes so a shard redirect never goes off-host', () => {
  const ctx = { origin: DEPLOYMENT, slug: 'demo', publicOrigin: 'https://demo.web-express.com.ar' };
  assert.equal(publicLocation('/demo//evil.com/x', ctx), '/evil.com/x');
  assert.equal(publicLocation('/demo/\evil.com', ctx), '/evil.com');
  assert.equal(publicLocation('/demo///evil.com', ctx), '/evil.com');
  assert.equal(publicLocation(`${DEPLOYMENT}/demo//evil.com`, ctx), 'https://demo.web-express.com.ar/evil.com');
  assert.equal(publicLocation('/demo/a//b', ctx), '/a//b');
});

test('page views and files of a demo never read D1; the only D1 statements are the visit writes', async () => {
  const { env, runs } = fakeEnv({ demo: 'wx-demos-03' });
  await visitDemo({ env, cache: fakeCache() });
  assert.equal(runs.length, 0);
  env.VISIT_SALT = 'salt';
  await visitDemo({ env, cache: fakeCache() });
  assert.deepEqual(runs.map(({ sql }) => sql.slice(0, 23)), ['INSERT INTO demo_visits']);
});

test('a visit write that never finishes does not hold up the page', async () => {
  const { env } = fakeEnv({ demo: 'wx-demos-03' }, { run: () => new Promise(() => {}) });
  env.VISIT_SALT = 'salt';
  const { fetchFn } = recordingFetch(() => new Response('page', { headers: { 'Content-Type': 'text/html' } }));
  const response = await handleRequest(new Request('https://demo.web-express.com.ar/'), env, fakeCtx(), { fetchFn, cache: fakeCache() });
  assert.equal(await response.text(), 'page');
});

test('isUpstreamOrigin accepts only shard deployment URLs and shard aliases', () => {
  assert.ok(isUpstreamOrigin(DEPLOYMENT));
  assert.ok(isUpstreamOrigin('https://wx-demos-03.pages.dev'));
  for (const bad of ['', null, 'https://evil.pages.dev', 'https://0123abcd.evil.pages.dev', 'https://evil.com', `${DEPLOYMENT}/x`, 'https://wx-demos-03.pages.dev.evil.com']) {
    assert.ok(!isUpstreamOrigin(bad), String(bad));
  }
});

test('a cached origin that fails validation is ignored and looked up again', async () => {
  const { env, queries } = fakeEnv({ demo: 'wx-demos-03' });
  const cache = fakeCache();
  await cache.put('https://web-express.com.ar/__demo-origin/demo', new Response('https://evil.example.com'));
  const { calls, fetchFn } = recordingFetch();
  const ctx = fakeCtx();
  await handleRequest(new Request('https://demo.web-express.com.ar/x'), env, ctx, { fetchFn, cache });
  await Promise.all(ctx.pending);
  assert.equal(calls[0].url, `${DEPLOYMENT}/demo/x`);
  assert.equal(queries.length, 1);
  assert.equal(await (await cache.match('https://web-express.com.ar/__demo-origin/demo')).text(), DEPLOYMENT);
});
