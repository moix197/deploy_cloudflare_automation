import { NOTICE_VERSION, forbidsInline, withDemoNotice, withoutDemoNotice } from './demoNotice.js';

// The demo banner, put into a page while it is delivered: no file of a demo changes. Two lists in wrangler.toml, both empty by
// default: DEMO_NOTICE_ON (recent demos built without it) and DEMO_NOTICE_OFF (sold: one built in is taken out).
const EDITS = { on: withDemoNotice, off: withoutDemoNotice };
// In the ETag: a browser that kept the page as it was before a switch must not be told "304, unchanged".
const MARK = /-wxn-(?:on|off)-[0-9a-f]+(?="$)/;

const listed = (value, slug) => String(value ?? '').split(',').some((name) => name.trim().toLowerCase() === slug);

/** 'on', 'off' or null (the page is delivered as it is). OFF wins. */
export function noticeMode(slug, env) {
  if (listed(env.DEMO_NOTICE_OFF, slug)) return 'off';
  return listed(env.DEMO_NOTICE_ON, slug) ? 'on' : null;
}

const markOf = (mode) => `-wxn-${mode}-${NOTICE_VERSION}`;
const isPagePath = (pathname) => pathname.endsWith('/') || /\.html?$/i.test(pathname) || !/\.[^/]*$/.test(pathname);

/** The ETag condition for the shard: ours turned back into its own; one from before a switch is dropped, so the page comes anew. */
export function shardCondition(headers, mode, pathname) {
  const condition = headers.get('If-None-Match');
  if (condition && MARK.test(condition)) {
    if (mode && condition.endsWith(`${markOf(mode)}"`)) headers.set('If-None-Match', condition.replace(MARK, ''));
    else headers.delete('If-None-Match');
  } else if (mode && isPagePath(pathname)) headers.delete('If-None-Match');
  if (mode && isPagePath(pathname)) headers.delete('If-Modified-Since');
  return headers;
}

/** A document of its own: not a frame inside the demo itself, not a piece a script fetches. */
function isWholePage(request) {
  const dest = request.headers.get('Sec-Fetch-Dest');
  if (!dest || dest === 'document') return true;
  return dest === 'iframe' && request.headers.get('Sec-Fetch-Site') !== 'same-origin';
}

function markEtag(headers, mode) {
  const etag = headers.get('ETag');
  if (etag) headers.set('ETag', `W/${etag.replace(/^W\//, '').replace(/"$/, `${markOf(mode)}"`)}`);
}

/** The response with the banner put in or taken out; as it came whenever anything is not as expected. */
export async function withNotice(request, response, mode) {
  if (!mode || request.method !== 'GET' || !isWholePage(request)) return response;
  if (response.status === 304 && isPagePath(new URL(request.url).pathname)) {
    markEtag(response.headers, mode);
    return response;
  }
  if (response.status !== 200 || !/^text\/html/i.test(response.headers.get('Content-Type') ?? '')) return response;
  // A policy of the demo's own that forbids the bar's style or script: no bar, or it would stand there without its look and its X.
  if (mode === 'on' && forbidsInline(response.headers.get('Content-Security-Policy') ?? '')) return response;
  const html = await response.text();
  const headers = new Headers(response.headers);
  // The body is read and written anew: the edge packs it again for the visitor.
  for (const name of ['Content-Length', 'Content-Encoding']) headers.delete(name);
  try {
    const page = EDITS[mode](html);
    markEtag(headers, mode);
    return new Response(page, { status: 200, headers });
  } catch {
    return new Response(html, { status: 200, headers });
  }
}
