import { addDemoSecurityHeaders } from './headers.js';
import { demoNotFound } from './notFound.js';
import { noticeMode, shardCondition, withNotice } from './notice.js';
import { ownerLinkResponse } from './owner.js';
import {
  demoSlugFromHost, isShardName, isUpstreamOrigin, passthroughSubdomains, PROXIED_METHODS, publicLocation, upstreamOrigin, upstreamUrl,
} from './routing.js';
import { PLACEMENTS_SNAPSHOT } from './placementsSnapshot.js';
import { trackVisit } from './visits.js';

// Short: the cached origin names a deployment, so a redeploy/delete shows once it expires.
const KNOWN_TTL_S = 15;
// Short, so a demo deployed seconds after someone visited its host shows up quickly.
const UNKNOWN_TTL_S = 60;
// The last origin D1 gave for a slug, read only while D1 fails.
const LAST_GOOD_TTL_S = 24 * 60 * 60;

function cacheKey(baseDomain, slug) {
  return `https://${baseDomain}/__demo-origin/${slug}`;
}

function lastGoodKey(baseDomain, slug) {
  return `https://${baseDomain}/__demo-origin-last-good/${slug}`;
}

function putText(cache, key, text, ttl) {
  return cache.put(key, new Response(text, { headers: { 'Cache-Control': `max-age=${ttl}` } }));
}

const LOOKUP_SQL = `SELECT p.shard, d.url FROM demo_placements p
  LEFT JOIN shard_deployments d ON d.shard = p.shard WHERE p.slug = ?`;

async function readOriginFromD1(slug, env) {
  const row = await env.DB.prepare(LOOKUP_SQL).bind(slug).first();
  return isShardName(row?.shard) ? upstreamOrigin(row.shard, row.url) : null;
}

/** Keeps D1's answer: briefly for normal requests, and a placed slug's for a day in case D1 fails. */
function rememberOrigin({ slug, origin, env, ctx, cache }) {
  const lastGood = lastGoodKey(env.DEMO_BASE_DOMAIN, slug);
  ctx.waitUntil(putText(cache, cacheKey(env.DEMO_BASE_DOMAIN, slug), origin ?? '', origin ? KNOWN_TTL_S : UNKNOWN_TTL_S));
  ctx.waitUntil(origin ? putText(cache, lastGood, origin, LAST_GOOD_TTL_S) : cache.delete(lastGood));
}

/** While D1 fails: the last origin it gave for the slug, else the bundled snapshot's, else null. */
async function fallbackOrigin({ slug, env, cache, snapshot }) {
  const lastGood = await (await cache.match(lastGoodKey(env.DEMO_BASE_DOMAIN, slug)))?.text();
  if (isUpstreamOrigin(lastGood)) return lastGood;
  // hasOwn: "constructor" is a valid slug.
  const [shard, url] = Object.hasOwn(snapshot, slug) ? snapshot[slug] : [];
  return isShardName(shard) ? upstreamOrigin(shard, url) : null;
}

/**
 * slug → origin serving `/<slug>/` (the shard's latest deployment), or null.
 * When D1 fails the answer comes from fallbackOrigin, cached as briefly as D1's own
 * so that D1 is retried soon but not on every request; with no fallback it throws.
 */
async function lookupOrigin({ slug, env, ctx, cache, snapshot }) {
  const key = cacheKey(env.DEMO_BASE_DOMAIN, slug);
  const cached = await cache.match(key);
  if (cached) {
    const value = await cached.text();
    // '' = cached miss. Anything else must pass the same check as a fresh D1 value, else refetch.
    if (value === '') return null;
    if (isUpstreamOrigin(value)) return value;
  }
  let origin;
  try {
    origin = await readOriginFromD1(slug, env);
  } catch (error) {
    const fallback = await fallbackOrigin({ slug, env, cache, snapshot });
    if (!fallback) throw error;
    ctx.waitUntil(putText(cache, key, fallback, KNOWN_TTL_S));
    return fallback;
  }
  rememberOrigin({ slug, origin, env, ctx, cache });
  return origin;
}

// Demos are static: cookies (the wx_owner token above all) have no business on *.pages.dev.
// Owner detection reads them from the original request, which keeps them.
function upstreamHeaders(request, mode) {
  const headers = new Headers(request.headers);
  headers.delete('Cookie');
  return shardCondition(headers, mode, new URL(request.url).pathname);
}

function fetchUpstream(request, upstream, { fetchFn, mode }, redirect = 'manual') {
  return fetchFn(new Request(upstream, { method: request.method, headers: upstreamHeaders(request, mode), redirect }));
}

/**
 * Pages serves its own 404 for unknown paths; a demo's `/<slug>/404.html` replaces it when present.
 * Follows redirects because Pages rewrites `/404.html` to `/404`.
 */
async function customNotFound(request, { origin, slug, url, ...via }) {
  const page = await fetchUpstream(request, upstreamUrl(origin, slug, new URL('/404.html', url)), via, 'follow');
  return page.status === 200 ? new Response(page.body, { status: 404, headers: page.headers }) : null;
}

async function shardResponse(request, { origin, slug, url, ...via }) {
  const upstream = await fetchUpstream(request, upstreamUrl(origin, slug, url), via);
  if (upstream.status === 404) {
    const notFound = await customNotFound(request, { origin, slug, url, ...via });
    if (notFound) return notFound;
  }
  const response = new Response(upstream.body, upstream);
  const location = response.headers.get('Location');
  if (location) response.headers.set('Location', publicLocation(location, { origin, slug, publicOrigin: url.origin }));
  return response;
}

async function proxyToShard(request, target) {
  const response = await withNotice(request, await shardResponse(request, target), target.mode);
  addDemoSecurityHeaders(response.headers);
  return response;
}

/**
 * `<slug>.<DEMO_BASE_DOMAIN>` → `<shard's latest deployment URL>/<slug><path>`.
 * A slug with no placement gets the branded 404. The apex, PASSTHROUGH_SUBDOMAINS
 * and non-slug hosts go on to their origin untouched. When the D1 lookup fails, the
 * slug's last known origin or the bundled snapshot is used; a slug in neither goes on
 * to its origin too (a D1 outage must not turn a demo into a 404).
 * `/__wx-owner?k=<secret>` on a demo host turns on owner mode (see owner.js);
 * pages on DEMO_NOTICE_ON get the demo banner, those on DEMO_NOTICE_OFF lose a built-in one (notice.js);
 * demo responses feed visit tracking, which never changes them (visits.js).
 * `fetchFn`/`cache`/`snapshot` are injectable for tests; the Worker runtime passes the real ones.
 */
export async function handleRequest(request, env, ctx, { fetchFn = fetch, cache = caches.default, snapshot = PLACEMENTS_SNAPSHOT } = {}) {
  const url = new URL(request.url);
  const slug = demoSlugFromHost(url.hostname, env.DEMO_BASE_DOMAIN, passthroughSubdomains(env.PASSTHROUGH_SUBDOMAINS));
  if (!slug) return fetchFn(request);
  const ownerPage = await ownerLinkResponse(url, env);
  if (ownerPage) return ownerPage;
  let origin;
  try {
    origin = await lookupOrigin({ slug, env, ctx, cache, snapshot });
  } catch {
    return fetchFn(request);
  }
  if (!origin) return demoNotFound(request, env.DEMO_BASE_DOMAIN);
  if (!PROXIED_METHODS.has(request.method)) {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const response = await proxyToShard(request, { origin, slug, url, fetchFn, mode: noticeMode(slug, env) });
  trackVisit({ request, response, url, slug, env, ctx, cache });
  return response;
}

export default {
  fetch: (request, env, ctx) => handleRequest(request, env, ctx),
};
