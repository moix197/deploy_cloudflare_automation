import { addDemoSecurityHeaders } from './headers.js';
import { demoNotFound } from './notFound.js';
import { noticeMode, shardCondition, withNotice } from './notice.js';
import { ownerLinkResponse } from './owner.js';
import {
  demoSlugFromHost, isShardName, isUpstreamOrigin, passthroughSubdomains, PROXIED_METHODS, publicLocation, upstreamOrigin, upstreamUrl,
} from './routing.js';
import { PLACEMENTS_SNAPSHOT } from './placementsSnapshot.js';
import { trackVisit } from './visits.js';

// A publish or removal shows once both have expired: LOOKUP_TTL_S here plus Workers KV's own
// cache (30 s is its minimum). Unknown slugs too, so a demo published after a visit shows as soon.
const LOOKUP_TTL_S = 15;
const LOCATION_CACHE_TTL_S = 30;
// The last origin published for a slug, read only while the locations cannot be read.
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

/** The slug's published origin (Workers KV, written by the deployer), or null. An unusable value counts as a failed read. */
async function readPublishedOrigin(slug, env) {
  const origin = await env.LOCATIONS.get(slug, { cacheTtl: LOCATION_CACHE_TTL_S });
  if (origin !== null && !isUpstreamOrigin(origin)) throw new Error(`invalid location for ${slug}`);
  return origin;
}

/** Keeps the answer: briefly for normal requests, and a published slug's for a day in case the locations fail. */
function rememberOrigin({ slug, origin, env, ctx, cache }) {
  const lastGood = lastGoodKey(env.DEMO_BASE_DOMAIN, slug);
  ctx.waitUntil(putText(cache, cacheKey(env.DEMO_BASE_DOMAIN, slug), origin ?? '', LOOKUP_TTL_S));
  ctx.waitUntil(origin ? putText(cache, lastGood, origin, LAST_GOOD_TTL_S) : cache.delete(lastGood));
}

/** While the locations fail: the last origin they gave for the slug, else the bundled snapshot's, else null. */
async function fallbackOrigin({ slug, env, cache, snapshot }) {
  const lastGood = await (await cache.match(lastGoodKey(env.DEMO_BASE_DOMAIN, slug)))?.text();
  if (isUpstreamOrigin(lastGood)) return lastGood;
  // hasOwn: "constructor" is a valid slug.
  const [shard, url] = Object.hasOwn(snapshot, slug) ? snapshot[slug] : [];
  return isShardName(shard) ? upstreamOrigin(shard, url) : null;
}

/**
 * slug → origin serving `/<slug>/` (the deployment it was last published with), or null. Never reads D1.
 * When the locations fail the answer comes from fallbackOrigin, cached as briefly as a normal one
 * so that they are retried soon but not on every request; with no fallback it throws.
 */
async function lookupOrigin({ slug, env, ctx, cache, snapshot }) {
  const key = cacheKey(env.DEMO_BASE_DOMAIN, slug);
  const cached = await cache.match(key);
  if (cached) {
    const value = await cached.text();
    // '' = cached miss. Anything else must pass the same check as a fresh value, else refetch.
    if (value === '') return null;
    if (isUpstreamOrigin(value)) return value;
  }
  let origin;
  try {
    origin = await readPublishedOrigin(slug, env);
  } catch (error) {
    const fallback = await fallbackOrigin({ slug, env, cache, snapshot });
    if (!fallback) throw error;
    ctx.waitUntil(putText(cache, key, fallback, LOOKUP_TTL_S));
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
 * `<slug>.<DEMO_BASE_DOMAIN>` → `<the demo's deployment URL>/<slug><path>`.
 * A slug with no published location gets the branded 404. The apex, PASSTHROUGH_SUBDOMAINS
 * and non-slug hosts go on to their origin untouched. When that lookup fails, the
 * slug's last known origin or the bundled snapshot is used; a slug in neither goes on
 * to its origin too (an outage must not turn a demo into a 404).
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
