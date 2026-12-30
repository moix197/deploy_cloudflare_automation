import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { NOTICE_VERSION, hasDemoNotice, withDemoNotice } from './demoNotice.js';
import { handleRequest } from './index.js';

const PAGE = '<!doctype html><html><head><title>Demo</title></head><body><main>Hola</main></body></html>';
const SHARD_ETAG = '"abc"';
const ON = `W/"abc-wxn-on-${NOTICE_VERSION}"`;
const env = (vars) => ({ DEMO_BASE_DOMAIN: 'web-express.com.ar', ...vars, DB: { prepare: () => ({ bind: () => ({ first: async () => ({ shard: 'wx-demos-03', url: 'https://0123abcd.wx-demos-03.pages.dev' }) }) }) } });
const cache = { match: async () => undefined, put: async () => {} };

/** Asks the Worker for a page of `demo`; the shard answers like Pages: 304 on its own ETag. */
async function ask({ vars = {}, path = '/', headers = {}, html = PAGE, type = 'text/html; charset=utf-8', method = 'GET', status = 200, policy } = {}) {
  const asked = [];
  const fetchFn = async (request) => {
    asked.push(request.headers);
    if (request.headers.get('If-None-Match')?.replace(/^W\//, '') === SHARD_ETAG) return new Response(null, { status: 304, headers: { ETag: SHARD_ETAG } });
    return new Response(method === 'HEAD' ? null : html, { status, headers: { 'Content-Type': type, ETag: SHARD_ETAG, 'Content-Length': String(html.length), ...(policy && { 'Content-Security-Policy': policy }) } });
  };
  const response = await handleRequest(new Request(`https://demo.web-express.com.ar${path}`, { method, headers }), env(vars), { waitUntil() {} }, { fetchFn, cache });
  return { response, asked: asked[0], text: await response.text() };
}
const LISTED = { vars: { DEMO_NOTICE_ON: 'other, demo' } };

test('the copied banner file is the one its own hash names', () => {
  const [first, version, ...rest] = readFileSync(new URL('./demoNotice.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n').split('\n');
  const hash = createHash('sha256').update(rest.join('\n')).digest('hex');
  assert.ok(first.includes(hash), 'edited here; copy it again from factory-cli (scripts/demo-notice-copy.mjs)');
  assert.equal(version, `export const NOTICE_VERSION = '${hash.slice(0, 8)}';`);
});

test('only a listed demo gets the banner, and nothing else of the page changes', async () => {
  const plain = await ask(), other = await ask({ vars: { DEMO_NOTICE_ON: 'demo-two' } }), on = await ask(LISTED);
  assert.deepEqual([plain.text, plain.response.headers.get('ETag'), other.text], [PAGE, SHARD_ETAG, PAGE]);
  assert.equal(on.text, withDemoNotice(PAGE));
  assert.deepEqual([on.response.headers.get('ETag'), on.response.headers.get('Content-Length'), on.response.headers.get('X-Robots-Tag')], [ON, null, 'noindex, nofollow']);
  assert.equal((await ask({ ...LISTED, html: on.text })).text, on.text, 'a page that has it built in gets no second one');
});

test('OFF takes a built-in banner out, also when the demo is on both lists', async () => {
  const built = withDemoNotice(PAGE);
  for (const vars of [{ DEMO_NOTICE_OFF: 'demo' }, { DEMO_NOTICE_ON: 'demo', DEMO_NOTICE_OFF: 'demo' }]) assert.equal((await ask({ vars, html: built })).text, PAGE);
  assert.ok(hasDemoNotice((await ask({ html: built })).text), 'on no list: as it was built');
});

test('files, frames inside the demo, fetched pieces, errors and unexpected pages are delivered as they are', async () => {
  const same = async (options) => assert.equal((await ask({ ...LISTED, ...options })).text, options.html ?? PAGE);
  await same({ path: '/a.js', type: 'text/javascript' });
  await same({ headers: { 'Sec-Fetch-Dest': 'empty' } });
  await same({ headers: { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-origin' } });
  await same({ html: '<p>a piece without a head</p>' });
  await same({ status: 500 });
  await same({ policy: "default-src 'self'" });
  await same({ html: PAGE.replace('<title>', '<meta http-equiv="Content-Security-Policy" content="script-src \'self\'"><title>') });
  assert.ok(hasDemoNotice((await ask({ ...LISTED, policy: "frame-ancestors 'self'" })).text), 'a policy that lets it stand');
  const framed = await ask({ ...LISTED, headers: { 'Sec-Fetch-Dest': 'iframe', 'Sec-Fetch-Site': 'same-site' } });
  assert.ok(hasDemoNotice(framed.text), 'the dashboard shows the demo in a frame');
  assert.equal((await ask({ ...LISTED, method: 'HEAD' })).text, '');
});

test('a page a browser kept is asked for anew after a switch, and only then', async () => {
  const kept = await ask({ ...LISTED, headers: { 'If-None-Match': SHARD_ETAG } });
  assert.deepEqual([kept.response.status, kept.text], [200, withDemoNotice(PAGE)], 'kept from before the switch');
  const again = await ask({ ...LISTED, headers: { 'If-None-Match': ON } });
  assert.deepEqual([again.response.status, again.response.headers.get('ETag')], [304, ON], 'kept with the banner');
  const off = await ask({ headers: { 'If-None-Match': ON } });
  assert.deepEqual([off.response.status, off.text, off.asked.get('If-None-Match')], [200, PAGE, null], 'switched off again');
  const older = await ask({ ...LISTED, headers: { 'If-None-Match': 'W/"abc-wxn-on-00000000"' } });
  assert.equal(older.response.status, 200, 'an older banner');
  const file = await ask({ ...LISTED, path: '/a.webp', headers: { 'If-None-Match': SHARD_ETAG } });
  assert.deepEqual([file.response.status, file.response.headers.get('ETag')], [304, SHARD_ETAG], 'files stay kept');
});

test('the bar is drawn only once all of it has arrived: a page cut inside the sentence shows no half line that widens', () => {
  const bar = /<template shadowrootmode="open">([\s\S]*)<\/template>/.exec(withDemoNotice(PAGE))[1];
  const shownBy = (part) => [...part.matchAll(/<style>([\s\S]*?)<\/style>/g)].flatMap(([, css]) => [...css.matchAll(/(?:^|[\n}])\.bar\{[^}]*?display:(\w+)/g)]).at(-1)?.[1];
  const end = bar.indexOf('</div>') + '</div>'.length;
  assert.ok(bar.indexOf('Este sitio') > 0 && bar.indexOf('</button>') < end, 'sentence, link and X stand in it');
  for (let cut = bar.indexOf('<div class="bar">'); cut <= end; cut += 1) assert.equal(shownBy(bar.slice(0, cut)), 'none', `cut at ${bar.slice(cut - 20, cut)}`);
  assert.equal(shownBy(bar), 'flex');
});
