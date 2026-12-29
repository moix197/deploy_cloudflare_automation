# cloudflare-pages-deploy

A standalone Node package whose only job is talking to Cloudflare Pages:
given an already-built static directory and an explicit slug, publish it to
`https://<slug>.pages.dev` and report the real URL back. It does not build
sites and keeps no local state — every result it produces (including the
final URL) is read straight back from Cloudflare's API.

**Demos for web_factory/factory-cli no longer use this default mode:** `factory` deploys with `--sharded` (11 shared `wx-demos-NN` projects: 01..10 for client demos, 11 reserved for showcase demos served at `https://<slug>.web-express.com.ar`, see "Sharded demo hosting" below). The per-slug `*.pages.dev` mode documented first is the legacy/fallback path.

Usable both as a library (for a future monorepo to call directly) and as a
CLI (for AI-driven workflows that need a single machine-parseable JSON
result via `--json`).

## Install

```
pnpm install
```

Requires Node >=22 (uses the built-in `fetch` and test runner — no HTTP
client or test framework dependency). `wrangler` is the main runtime
dependency (plus `blake3-wasm`, the hash wrangler uses, for sharded mode); see [`.ai/decisions/wrangler-scope-limited-to-upload.md`](.ai/decisions/wrangler-scope-limited-to-upload.md)
for why it's scoped to just the file-upload step.

## Manual Setup (Cloudflare Dashboard)

Do this once, by hand, before `check-auth` can succeed against the real API:

1. Go to **Cloudflare Dashboard → My Profile → API Tokens**
   (`https://dash.cloudflare.com/profile/api-tokens`).
2. **Create Token → Create Custom Token.**
3. Under **Permissions**, add exactly:
   - `Account` — `Cloudflare Pages` — `Edit`
   - `Account` — `Account Settings` — `Read` (optional but recommended)
4. Under **Account Resources**, scope to **one specific account**.
5. Create the token and copy it immediately (shown once) — this is
   `CLOUDFLARE_API_TOKEN`.
6. Find your **Account ID** on any site's dashboard Overview page, right
   sidebar — this is `CLOUDFLARE_ACCOUNT_ID`.
7. Copy `.env.example` to `.env` and paste both values in. `.env` is
   gitignored — never commit it.

Note: on a brand-new Cloudflare account, project *creation* is throttled for
the first 48h.

## Usage

### `check-auth`

Resolves credentials (explicit args → package `.env` → `process.env`) and
verifies the token against Cloudflare's real `/user/tokens/verify` endpoint.

```
node bin/cloudflare-pages-deploy.js check-auth
node bin/cloudflare-pages-deploy.js check-auth --json
```

With no credentials configured, it exits non-zero and names the exact
missing variable (`CLOUDFLARE_API_TOKEN` or `CLOUDFLARE_ACCOUNT_ID`) instead
of crashing. With a set-but-rejected token, it exits non-zero with a message
that distinguishes "token set but Cloudflare rejected it" from "not
configured at all". With valid credentials, it exits 0 and prints the
account id and token status.

### `deploy`

Publishes an already-built static directory to Cloudflare Pages under an
explicit slug. Creates the Pages project first if it doesn't exist yet (see
[`.ai/decisions/no-auto-create-on-deploy.md`](.ai/decisions/no-auto-create-on-deploy.md)),
uploads the directory via `wrangler pages deploy`, then reads the real live
URL back from Cloudflare's API (see
[`.ai/decisions/hostname-read-back-not-constructed.md`](.ai/decisions/hostname-read-back-not-constructed.md)).
Re-running with the same `--slug` is idempotent — it does not error on
"project already exists".

```
node bin/cloudflare-pages-deploy.js deploy --dir <path> --slug <slug>
node bin/cloudflare-pages-deploy.js deploy --dir <path> --slug <slug> --json
```

`--json` output on success:

```json
{ "ok": true, "status": "deployed", "url": "https://<slug>.pages.dev", "slug": "<slug>" }
```

As a library:

```js
import { deploy } from 'cloudflare-pages-deploy';

const { url, status } = await deploy({ dir: '/abs/path/to/site', slug: 'my-app' });
```

`deploy()` also accepts `onStart`/`onProgress`/`onDone`/`onError` hooks so a
consumer can record status without polling.

Every typed error class the package throws (`SlugTakenError`,
`ProjectNotFoundError`, `RateLimitError`, etc. — see the error tables below)
is exported from the package root too, so a consumer can branch on
`instanceof`/`.code` without reaching into `src/errors.js`:

```js
import { deploy, SlugTakenError } from 'cloudflare-pages-deploy';

try {
  await deploy({ dir: '/abs/path', slug: 'my-app' });
} catch (error) {
  if (error instanceof SlugTakenError) {
    // pick a different slug
  }
}
```

Slugs must be 1-58 characters, lowercase letters/digits/dashes only, and
cannot start or end with a dash — this is validated locally before any
network call. Note: whether `<slug>.pages.dev` uniqueness is scoped
per-account or global is undocumented by Cloudflare; community reports
(not confirmed fact) indicate it's global, since `.pages.dev` is a shared
namespace. A taken slug fails outright with `SlugTakenError` — Cloudflare
does not silently suffix it.

Also note the confirmed **100 Pages projects per account** cap (all plans,
"not routinely increased") and the **20,000 files / 25 MiB per file** limit
on the free tier — a directory that exceeds either surfaces wrangler's own
error message verbatim via `WranglerExecutionError`.

#### Error codes

| Error | Meaning |
| --- | --- |
| `INVALID_SLUG` | Slug fails the format rule above |
| `DIRECTORY_NOT_FOUND` | `--dir` doesn't exist or isn't a directory |
| `EMPTY_DIRECTORY` | `--dir` exists but has no files |
| `SLUG_TAKEN` | Project name is taken by a different account — choose another slug |
| `PROJECT_CREATE_ERROR` | Project creation failed for any other reason (e.g. the 100-project cap); carries Cloudflare's real code/message |
| `MISSING_SUBDOMAIN` | Cloudflare returned no subdomain for the project after upload — cannot build a live URL |
| `WRANGLER_EXECUTION_ERROR` | `wrangler pages deploy` exited non-zero; carries its stderr verbatim |
| `MISSING_WRANGLER_ENTRYPOINT` | Resolved wrangler entrypoint (`bin/wrangler.js`) does not exist on disk at the resolved path |
| `RATE_LIMIT` | Cloudflare rate-limited the upload (HTTP 429); not auto-retried — retry later |

### `list`

Lists every Pages project in the account, mapped to a stable shape
(`{name, subdomain, domains, productionBranch}`) rather than Cloudflare's raw
project object.

```
node bin/cloudflare-pages-deploy.js list
node bin/cloudflare-pages-deploy.js list --json
```

`--json` output:

```json
{ "ok": true, "projects": [{ "name": "my-app", "subdomain": "my-app.pages.dev", "domains": ["my-app.pages.dev"], "productionBranch": "main" }], "count": 1 }
```

As a library:

```js
import { listProjects } from 'cloudflare-pages-deploy';

// apiToken/accountId are optional — omit them and listProjects() resolves
// credentials itself (explicit args → .env → process.env). deploy() also
// self-resolves credentials, but it does not accept apiToken/accountId
// overrides the way listProjects()/deleteProject() do.
const projects = await listProjects();
const projectsForOtherAccount = await listProjects({ apiToken, accountId });
```

### `delete`

Deletes a Pages project by slug. Exists because of the confirmed **100
projects per account** cap — throwaway demo/test slugs should be deleted
once they're no longer needed rather than left to accumulate toward it.

```
node bin/cloudflare-pages-deploy.js delete --slug <slug>
node bin/cloudflare-pages-deploy.js delete --slug <slug> --json
```

`--json` output on success:

```json
{ "ok": true, "slug": "<slug>", "status": "deleted" }
```

Deleting a slug that doesn't exist (or was already deleted) fails cleanly
with `PROJECT_NOT_FOUND` — not a crash:

```json
{ "ok": false, "code": "PROJECT_NOT_FOUND", "message": "Cloudflare Pages project \"<slug>\" was not found" }
```

As a library:

```js
import { deleteProject } from 'cloudflare-pages-deploy';

// apiToken/accountId are optional here too — self-resolved when omitted.
await deleteProject({ slug: 'my-app' });
```

#### Error codes (list/delete)

| Error | Meaning |
| --- | --- |
| `PROJECT_NOT_FOUND` | `delete` was called with a slug that doesn't exist in the account |
| `INVALID_SLUG` | `delete` was called with a slug that fails the format rule above |

## Sharded demo hosting (`--sharded`)

The default mode above spends one Pages project per slug, and an account is
capped at 100 projects. Sharded mode hosts many demos in **11 shared
projects** (`wx-demos-01` … `wx-demos-10` for client demos, plus the reserved
`wx-demos-11` for showcase demos, reached only with `--shard`): each demo is published under
`/<slug>/` of one shard and served publicly at
`https://<slug>.web-express.com.ar` by the routing Worker in `worker/`.
The default mode is unchanged; sharded mode is opt-in per call.

Each live demo's Pages manifest is a **local file in this repo, committed
to git**: `state/manifests/<shard>/<slug>.json` =
`{slug, shard, leadId, fileCount, fingerprint, deployedAt, deploymentUrl, files: {"/<slug>/<path>": hash}}`
(`fingerprint` = sha256 of the sorted `path<TAB>hash` lines). It is written
(and auto-committed, best effort, never pushed) only after a deploy is live,
so a deploy never needs other demos' files. Never edit these files by hand.

Once `manifests use d1 --apply` has run (the active store is D1 state,
`shard_settings.manifest_store`, default `files`), the same record is instead
one row of D1 `demo_manifests` (factory-cli `0027_demo_manifests.sql`),
written in the deploy's lease-guarded D1 transaction; no file is written or
committed and any checkout can deploy (`manifest` in the JSON output becomes
`{ "store": "d1", "fingerprint": "…" }`). `DEMOS_MANIFEST_STORE` (env or
package `.env`) is only an assertion: a value different from D1 aborts with
`MANIFEST_STORE_ENV_MISMATCH` before uploading.

The registry lives in factory-cli's D1 database (schema: factory-cli
`migrations/d1/0008_demo_shards.sql`, `0009_shard_deployments.sql`,
`0014_demo_manifest_fingerprints.sql`):

| Table | Holds |
| --- | --- |
| `demo_placements(slug, shard, lead_id, file_count, updated_at, fingerprint)` | which shard serves each slug and the fingerprint + deploy time its local manifest must match |
| `shard_locks(shard, holder, expires_at)` | a 5 min lease per shard serializing verify → deploy → write |
| `shard_deployments(shard, url, updated_at)` | each shard's latest deployment URL (`https://<id8>.<shard>.pages.dev`) |

Credentials resolve as explicit args > `DEPLOYER_CLOUDFLARE_API_TOKEN` /
`DEPLOYER_CLOUDFLARE_ACCOUNT_ID` in process.env > package `.env` >
`CLOUDFLARE_*` in process.env (all commands). This lets a parent process
(factory-cli, sharded mode) supply its own token without touching this
package's shared `.env`; with `DEPLOYER_*` unset nothing changes.

Extra configuration: `DEMOS_D1_DATABASE_ID` (package `.env`/env, or
`--d1-database <id>`), and the token needs **D1 Edit** and **Workers KV Storage Edit** (published locations, see "Routing Worker") on top of Pages Edit.

### `shards init`

Idempotently creates the 11 shard projects and fails with
`SHARD_SUBDOMAIN_MISMATCH` if any is not served at `<name>.pages.dev` (the
address the Worker proxies to).

```
node bin/cloudflare-pages-deploy.js shards init --json
```

### `deploy --sharded`

```
node bin/cloudflare-pages-deploy.js deploy --dir <path> --slug <slug> --sharded [--lead-id <n>] [--d1-database <id>] [--shard <wx-demos-NN>] [--skip-stale=<slug,...>] --json
```

```json
{ "ok": true, "status": "deployed", "url": "https://wx-demos-03.pages.dev/<slug>/", "slug": "<slug>", "shard": "wx-demos-03", "files": 412, "uploaded": 37,
  "lock": { "requestedAt": "…", "acquiredAt": "…", "releasedAt": "…" },
  "manifest": { "path": "…/state/manifests/wx-demos-03/<slug>.json", "fingerprint": "…", "committed": true },
  "skipped": [] }
```

`--skip-stale=<slug,...>` (opt-in): those neighbours, if their local manifest
is missing/stale, are left out of the deployment (taken offline) instead of
aborting with `SHARD_STATE_MISMATCH` (any other stale neighbour still aborts:
the list is what the caller judged, so a slug that went stale since is never
dropped unseen); they keep their placement, get D1 `fingerprint =
'offline'` (no longer verified, never block a later deploy) and are listed in
`skipped: [{slug, leadId, problem}]`. Redeploying a skipped slug restores it.

`--shard <name>` (also with `--plan`) pins a NEW slug to that shard; it is the
only way onto a reserved shard (`RESERVED_SHARDS` in `src/lib/sharded/shards.js`,
today `wx-demos-11` = factory's showcase demos). The default picker never
chooses a reserved shard. An already-placed slug never moves: its placement
wins without `--shard`, and a different `--shard` fails with
`SHARD_PIN_CONFLICT`; an unknown name fails with `UNKNOWN_SHARD`.

`url` is the raw shard path (assets referenced from `/` only resolve through
the Worker); the public URL is `https://<slug>.web-express.com.ar`.

Steps: hash every file exactly like `wrangler pages deploy` (blake3 of
base64 contents + extension, 32 hex; `blake3-wasm` is a dependency for this)
→ choose the shard (existing placement wins; else `--shard` if given; otherwise
the non-reserved shard with the fewest files, skipping any shard that would pass 18,000 files) → Pages direct upload of this slug
only (upload JWT → check-missing → upload missing → upsert-hashes) → take
the shard lease (retried with backoff up to ~5 min) → load the local
manifest of every other slug placed on the shard and verify it against D1
(fingerprint + `updated_at`; any missing/stale one aborts with
`SHARD_STATE_MISMATCH` before deploying) → merge this slug's new files →
create the deployment → wait (≤60 s) until the new deployment URL serves →
write placement (+ fingerprint) + the shard's deployment URL (2 rows) in one
D1 transaction guarded by the lease → write and commit
`state/manifests/<shard>/<slug>.json` → release. `lock` timestamps show when
the lease was requested, acquired and released (a concurrent deploy to the
same shard acquires only after the other released).

### `delete --sharded`

```
node bin/cloudflare-pages-deploy.js delete --slug <slug> --sharded [--skip-stale=<slug,...>] --json
```

Verifies the other slugs' manifests like a deploy, redeploys the slug's
shard without `/<slug>/…`, drops its placement and removes (and commits the
removal of) its manifest file. Unknown slug → `PLACEMENT_NOT_FOUND`.
`--skip-stale` and `skipped` as in deploy.

### `deploy --sharded --plan`

```
node bin/cloudflare-pages-deploy.js deploy --dir <path> --slug <slug> --sharded --plan [--d1-database <id>] --json
```

Uploads and writes nothing (no lease): reports the active `store`, the
`shard`, `slugFiles` (`sameAsLive`: the dir hashes to the slug's live
placement fingerprint), `aggregate` (files, hash, `withinPagesLimit`, `stale`), the other
store's aggregate (`sameAsActive`), each neighbour's file vs row
(`identical` / `differs` / `row missing` / `file missing` / `invalid row`)
the shard's current `shardDeployment` and a `note` (the file-vs-row
comparisons mean something only until the first d1 deploy on the shard).

### `manifests backfill|verify|export|prune|use`

```
node bin/cloudflare-pages-deploy.js manifests backfill|verify|export|prune [--apply] [--d1-database <id>] [--manifests-dir <dir>] --json
node bin/cloudflare-pages-deploy.js manifests use d1|files [--apply] [--d1-database <id>] --json
```

Never touch Pages or placements. Dry run (or read only) unless `--apply`.
The placements are the list of truth: a file or row whose slug is not placed
is an `orphan` (reported, never a failure).

- `backfill`: per live placed slug `insert` / `update` / `unchanged` / `skip`
  (+ `problem`: no file, edited file, fingerprint or deployed_at differing
  from the placement). With `--apply` each row is a compare-and-set on the
  placement's fingerprint + `updated_at` (`result`: `written` / `conflict` /
  `error: …`). Mismatches are reported, never fixed.
- `verify`: `ok` when every live placed slug's row serializes to its file
  byte for byte and, per shard, the aggregate from files and from rows have
  the same hash and verify clean.
- `export`: rows that match their placement → files, one git commit;
  `complete` when every placed slug's file equals its row.
- `prune`: deletes orphan rows (only while still unplaced) and orphan files
  (one commit; with the files store active, re-checked under the shard's
  lease).
- `use d1`: refuses unless `verify` is ok; lands only if no shard lease is
  held and every live placement still has a row of its current deploy, and
  then holds every `<shard>` lease row forever so code without the D1 store
  cannot deploy (`SHARD_LOCK_TIMEOUT`). `use files`: freezes d1 deploys,
  refuses unless `export` is complete, flips back and frees the lease rows.
  `use <active store> --apply` reconciles the switch's lease rows with the
  active store (recovery after a failed release; after adding a shard with
  d1 active, run `manifests use d1 --apply`).

#### Error codes (sharded)

| Error | Meaning |
| --- | --- |
| `SHARDS_FULL` | No shard has room for this demo under the 18,000-file budget — add shards |
| `UNKNOWN_SHARD` | `--shard` names no shard of `shards.js` (`wx-demos-01..11`) |
| `SHARD_PIN_CONFLICT` | `--shard` differs from the slug's existing placement (a placed demo never moves) |
| `SHARD_FILE_LIMIT` | The merged manifest would exceed Pages' 20,000 files |
| `SHARD_LOCK_TIMEOUT` | Another deploy held the shard for over ~5 min |
| `SHARD_LOCK_LOST` | The lease was taken over before the D1 write; nothing was recorded — redeploy |
| `PLACEMENT_CONFLICT` | A concurrent first deploy of the same slug placed it on another shard — rerun |
| `PLACEMENT_NOT_FOUND` | `delete --sharded` for a slug with no placement |
| `SHARD_STATE_MISMATCH` | Another demo on the shard has a missing/stale manifest (local file, or with the `d1` store its `demo_manifests` row) (lists each; `--json` adds `details: {shard, stale: [{slug, leadId, problem}]}`); nothing was deployed — rebuild + redeploy the listed demo(s), or rerun with `--skip-stale=<those slugs>` to take them offline; never hand-edit |
| `SHARD_SUBDOMAIN_MISMATCH` | A shard project is not served at `<name>.pages.dev` |
| `INVALID_MANIFEST_STORE` | `DEMOS_MANIFEST_STORE` is neither `files` nor `d1` |
| `MANIFEST_STORE_MISMATCH` | A neighbour's current deploy is recorded only in the other manifest store (two stores used at once); never skippable — run `manifests verify` |
| `MANIFEST_ROW_INVALID` | A neighbour's `demo_manifests` row does not parse; never skippable |
| `MANIFEST_STORE_ENV_MISMATCH` | `DEMOS_MANIFEST_STORE` differs from the active store in D1; nothing uploaded |
| `MANIFEST_STORE_CHANGED` | The active store was switched while the deploy waited for the lease; rerun |
| `MANIFEST_SWITCH_REFUSED` / `MANIFEST_SWITCH_BUSY` | `manifests use` preconditions failed, or a lease/placement changed meanwhile; nothing switched |
| `FILE_TOO_LARGE` | A file is over Pages' 25 MiB limit |

### Routing Worker (`worker/`)

`worker/wrangler.toml` routes `*.web-express.com.ar/*` to `worker/src/index.js`,
which maps `<slug>` → the deployment URL the demo was published with (see "Published locations";
D1 is never read to serve a page or file) and proxies GET/HEAD to
`https://<id8>.<shard>.pages.dev/<slug><path>?<query>` (the `<shard>.pages.dev`
alias only when no valid deployment URL is recorded: the alias can keep serving a
superseded deployment from Pages' edge cache, `s-maxage=604800`), rewriting Pages' own
redirects back to public paths. A slug with no published location gets a branded
"Demo no encontrada" page with status 404 (`worker/src/notFound.js`). The apex,
`www` and the names in the `PASSTHROUGH_SUBDOMAINS` wrangler var (comma-separated;
add a name there whenever a real DNS record is added, then redeploy the Worker) pass
through with `fetch(request)`; when the lookup fails see "Published locations"; other methods on a demo get 405. Every proxied demo response gets
`X-Robots-Tag: noindex, nofollow`, HSTS (1 year), `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin` and a CSP holding only
`frame-ancestors 'self' https://web-express.com.ar https://web-express-tracker.pages.dev`
(appended to any upstream CSP; `worker/src/headers.js`). No full CSP: it could
break the shared `library.js`, fonts and 3D assets. Framing a demo from another
of our origins means adding it there and redeploying the Worker. The `Cookie`
header (incl. the `wx_owner` token) is stripped from the request to the shard.
A cached origin is re-checked like a fresh value (shard deployment URL or
alias, else looked up again), and rewritten redirects collapse leading `//`
(or `/\`) so a Location can never become protocol-relative.

#### Published locations

Workers KV namespace `LOCATIONS` holds one entry per demo, `<slug>` -> `https://<id8>.<shard>.pages.dev`
(`src/lib/sharded/locations.js`). `deploy --sharded` writes the demo's own entry and `delete --sharded` removes it
(also those of `--skip-stale` neighbours taken offline), under the shard's lease and after the D1 commit, so deploys at
the same time never overwrite each other. Other demos keep their entry: a deployment is immutable and still holds them.
The Worker keeps an answer 15 s (Cache API) on top of KV's own 30 s cache, so a change usually shows within 45 s;
Cloudflare gives no upper bound for KV. Free plan per day: 100,000 reads (at most one per request) and 1,000 writes (one per publish).

Both sides take the namespace id from `worker/wrangler.toml`. While it is the placeholder, publishing works as before,
writes no entry (`location: null` in the JSON output) and the Worker cannot be deployed. If only the entry fails, the
command ends with `LOCATION_NOT_PUBLISHED`: the demo is live and recorded in D1; run the sync.

D1 stays the record. Compare the entries with it (read only), and repair or fill them for the first time with `--apply`:

```
node bin/cloudflare-pages-deploy.js locations sync [--apply] [--d1-database <id>] --json
```

It prints `{status: same|different|repaired, placed, published, write: [slugs], remove: [slugs]}`. Run it after anything
that published with an older checkout of this repo.

When the lookup fails, the Worker takes the origin from, in order:

1. the last origin published for the slug (Cache API, up to 1 day, per Cloudflare location; dropped when the slug has no entry);
2. `worker/src/placementsSnapshot.js`, a generated list bundled with the Worker;
3. nothing: the request passes through (522), never cached.

The answer is cached 15 s like a normal one. During an outage a demo removed after the snapshot was made can show again.
Regenerate the snapshot from D1 (read only) before a Worker deploy, and commit it:

```
node worker/scripts/updatePlacementsSnapshot.js
```

Switching a running Worker from D1 to the locations, in order:

1. `pnpm exec wrangler kv namespace create LOCATIONS`; put its id in `worker/wrangler.toml`; add Workers KV Storage Edit to the deployer's token.
2. Merge and pull every checkout that publishes (factory-cli's `FACTORY_DEPLOYER_DIR`): from here publishes write entries.
3. `locations sync --apply`, then `locations sync` must say `same`.
4. Regenerate the snapshot, commit, `pnpm exec wrangler deploy --config worker/wrangler.toml`.

Way back: `pnpm exec wrangler rollback --config worker/wrangler.toml`; the earlier Worker reads D1, which is kept as before.

#### Demo-visit tracking

D1 rows per visit (measured on a local D1 with 5,000 visits; index use keeps it independent of the table's size): a new
visit reads 5 and writes 4 (row + indexes), its first asset reads 2 and writes 1, a repeat within 30 min reads 3 and writes 0.

Each demo page view (GET answered 200 `text/html`, or 304 when the request
has `Sec-Fetch-Dest: document`, i.e. a browser revisit) writes at most one row to
D1 `demo_visits` (factory-cli `migrations/d1/0016_demo_visits.sql`): slug,
`lead_id` (from `demo_placements`), time, `source` (`email` when the URL has
`?e=1`, else `direct`), path, `cf.country`, `cf.asn`, `ua_class`
(`browser`/`bot`/`scanner`, `worker/src/visitor.js`), `is_owner` and
`visitor_key` (first 32 hex of sha256 of `VISIT_SALT|slug|ip`; the IP is never
stored, and no client-sent header goes in, so rotating the User-Agent cannot
bypass dedupe). The same IP on the same demo within 30 min is not recorded
again (deduped inside the INSERT). Each client network (an IPv4 address or an
IPv6 /64) gets at most 20 recorded visits per 10 min per Cloudflare colo
(`worker/src/visitLimit.js`, a Cache API counter: no D1 access); past that the
page is still served, only the visit write is skipped. Assets are never recorded; the first asset
from a visitor within 2 min of a recorded page view sets `asset_loaded = 1`
(one UPDATE; assets without that Cache API marker never touch D1). Tracking
runs in `ctx.waitUntil` and never changes or fails the response.

Owner mode keeps your own visits out of the numbers (`is_owner = 1`). Setup
(secrets, never in `wrangler.toml`):

```
pnpm exec wrangler secret put VISIT_SALT --config worker/wrangler.toml
pnpm exec wrangler secret put OWNER_LINK_SECRET --config worker/wrangler.toml
```

Then open `https://<any-demo>.web-express.com.ar/__wx-owner?k=<secret>` once
per browser/device: it sets the `wx_owner` cookie for every demo host (400
days). A wrong or missing key is served like any other path. Without
`VISIT_SALT` nothing is tracked; without `OWNER_LINK_SECRET` the owner link is off.

#### Demo banner (`worker/src/notice.js`)

Two comma-separated slug lists in `worker/wrangler.toml`, both empty by default:

- `DEMO_NOTICE_ON`: recent demos built without the banner get it while their pages are delivered. No file, manifest or placement changes. A page that has it built in never gets a second one.
- `DEMO_NOTICE_OFF`: demos whose client bought the site; a built-in banner is taken out. It wins over `ON`.

`ON` holds only addresses whose published page was measured with nothing under the banner. Never a page that draws its whole body by script
(old library, no ready-made HTML): it wipes the banner.

When a site is sold (`factory outreach <id> sold` prints these steps): at our address, put its slug on `OFF`, take it off `ON`, deploy. At the client's own
domain this Worker is not in the way: publish a build made with `demoNotice({ sold: true })`; a demo that only got the banner here has none in its files.

Only whole HTML pages (GET, 200) are touched: not files, frames inside a demo or pieces fetched by a script. A page without
`</head>`/`</body>`, or whose own security policy forbids inline style or script, is delivered as it came. The page's ETag gets a mark, so a browser that kept the page from before a switch asks for it anew.

Switch on, off for one page, off for all: edit the lists, commit, then `pnpm exec wrangler deploy --config worker/wrangler.toml`
(token as in "Rollout"). `pnpm exec wrangler rollback --config worker/wrangler.toml` brings the previous Worker back whole.

`worker/src/demoNotice.js` is a copy of factory-cli `src/demo/skeleton/demo-notice.js`: never edit it here (a test compares its hash), write it
with `node scripts/demo-notice-copy.mjs <this folder>` in factory-cli.

### Rollout (production, in order)

1. Apply factory-cli `migrations/d1/0008_demo_shards.sql` to D1 `web-express` (plain execute, not `migrations apply`): from this repo, `pnpm exec wrangler d1 execute web-express --remote --file ../web_factory/factory-cli/migrations/d1/0008_demo_shards.sql`.
2. Give the deployer token **D1 Edit**; set `DEMOS_D1_DATABASE_ID` (or let factory-cli pass `--d1-database`).
3. `node bin/cloudflare-pages-deploy.js shards init --json`.
4. DNS on `web-express.com.ar`: proxied wildcard `*` record (e.g. `AAAA * 100::`, proxied) so every subdomain reaches Cloudflare.
5. `pnpm exec wrangler deploy --config worker/wrangler.toml` with a token holding Workers Scripts Edit + Workers Routes Edit (zone) + D1.
6. Deploy one demo with `--sharded`, check `https://<slug>.web-express.com.ar`, then switch factory-cli to sharded (its default since 2026-11-10; `FACTORY_DEPLOY_MODE=project` falls back).

## Development

```
pnpm test
```

Uses Node's built-in test runner (`node --test`) — no test framework
dependency.
