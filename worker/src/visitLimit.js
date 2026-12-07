import { sha256Hex } from './hash.js';

// Per client network and colo: enough for a real person to open every demo they were sent,
// far below what would dent D1's free 100k rows written/day.
export const VISIT_WRITE_LIMIT = 20;
const WINDOW_MS = 10 * 60 * 1000;

// IPv6 clients get a whole /64, so rotating addresses inside it buys no extra writes.
function ipv6Prefix64(ip) {
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${groups.slice(0, 4).map((group) => (parseInt(group, 16) || 0).toString(16)).join(':')}::/64`;
}

export function clientNetwork(ip = '') {
  return ip.includes(':') ? ipv6Prefix64(ip.toLowerCase()) : ip;
}

async function limitKey(baseDomain, salt, ip) {
  return `https://${baseDomain}/__visit-limit/${await sha256Hex(`${salt}|${clientNetwork(ip)}`)}`;
}

async function readWindow(cache, key, now) {
  const hit = await cache.match(key);
  const saved = hit ? await hit.json().catch(() => null) : null;
  return saved?.resetAt > now ? saved : { count: 0, resetAt: now + WINDOW_MS };
}

/**
 * Cache API counter of visit rows written per client network (free, no D1 access; per colo
 * and best-effort, since a read-then-put is not atomic). `allowed()` gates the write,
 * `spend()` counts one that happened.
 */
export async function visitWriteBudget({ cache, baseDomain, salt, ip, now }) {
  const key = await limitKey(baseDomain, salt, ip);
  const window = await readWindow(cache, key, now.getTime());
  return {
    allowed: () => window.count < VISIT_WRITE_LIMIT,
    spend: () => {
      const maxAge = Math.ceil((window.resetAt - now.getTime()) / 1000);
      const body = JSON.stringify({ count: window.count + 1, resetAt: window.resetAt });
      return cache.put(key, new Response(body, { headers: { 'Cache-Control': `max-age=${maxAge}` } }));
    },
  };
}
