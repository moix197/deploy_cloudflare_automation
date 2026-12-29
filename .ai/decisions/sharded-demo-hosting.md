# Sharded demo hosting: 11 shared Pages projects + local manifests + D1 registry + routing Worker

## Context

One Pages project per demo hits the 100-projects-per-account cap. Pages
deployments are full replacements (each one carries the whole manifest), so
sharing a project between demos means every deploy must know every other
demo's files.

## Decision

Opt-in `--sharded` mode (default mode untouched):

- 11 projects `wx-demos-01..11` (`shards init`, idempotent; 11 is reserved, below). A demo lives at
  `/<slug>/` of one shard; the Worker in `worker/` serves it at
  `<slug>.web-express.com.ar` by proxying to the deployment URL it was published with,
  `https://<id8>.<shard>.pages.dev/<slug>/…` (Workers KV `LOCATIONS`, see 2026-12-29 below),
  or to the `<shard>.pages.dev` alias when no valid deployment URL was recorded.
- Each live demo's manifest is a file in this repo, committed to git:
  `state/manifests/<shard>/<slug>.json` = `{slug, shard, leadId, fileCount,
  fingerprint, deployedAt, deploymentUrl, files: {"/<slug>/<path>": hash}}`
  (`src/lib/sharded/manifestStore.js`). It is a snapshot of what is LIVE,
  written only after the deployment and the D1 commit succeeded, then
  auto-committed (best effort: `git add -A state/manifests` + `git commit --
  state/manifests` on whatever branch the checkout is on; never pushed; a
  failed commit does not fail the deploy, the file on disk is what counts).
  `fingerprint` = sha256 of the sorted `path\thash` lines. D1 is only the
  registry: `demo_placements` (+ `fingerprint`, migration 0014; `file_count`;
  `updated_at` = deployed_at), `shard_deployments`, `shard_locks`. A deploy
  still uploads and hashes only its own slug — no other demo's files needed.
- Placement: existing placement wins (demos never move); new slugs go to the
  shard with the fewest files under an 18,000 budget (Pages hard limit 20,000,
  headroom for growth on redeploy).
- Reserved shards (2026-12-18): `wx-demos-11` holds factory's showcase demos
  (leads `type = 'demo'`). `RESERVED_SHARDS` in `shards.js` keeps it out of
  the default picker (`poolShardNames()`); a new slug lands on it only with
  `deploy --sharded --shard wx-demos-11` (also `--plan`). An existing
  placement still wins and never moves: a redeploy without `--shard` stays
  put, a different `--shard` fails `SHARD_PIN_CONFLICT`, an unknown name
  `UNKNOWN_SHARD`. Why: showcases stay off client shards (a client deploy's
  stale-neighbour handling never touches them, and they never eat client
  file budget) with the smallest change (a flag factory passes, no new
  table). Adding it = `SHARD_COUNT` 11 + `shards init` + `manifests use d1
  --apply` (the old-code sentinel for the new shard); the Worker needs
  nothing (`SHARD_PATTERN` accepts any `wx-demos-NN`).
- Concurrency: a D1 lease per shard (`shard_locks`, atomic upsert-if-expired,
  5 min, renewed before the upsert and before and after creating the deployment,
  waited for up to ~5 min with backoff). The final D1 write embeds the lease as an `EXISTS`
  guard in every statement and re-reads the holder in the same transaction,
  so a writer that lost its lease records nothing (`SHARD_LOCK_LOST`).
- Deploy of slug A to shard S, under S's lease: read S's placements from D1,
  load every OTHER slug's local manifest and verify it (file present, its
  files hash to its own `fingerprint`, all paths under `/<slug>/`,
  `fingerprint` and `deployedAt` equal D1's `fingerprint` and `updated_at`);
  any problem aborts with `SHARD_STATE_MISMATCH` listing every bad slug
  (`--json` error `details: {shard, stale: [{slug, leadId, problem}]}`),
  before anything is deployed. Then merge A's new files, create the
  deployment, commit placement (+ fingerprint) + `shard_deployments` (2 rows,
  lease-guarded), write A's file. Delete: same verification, redeploy
  without A, delete its placement, remove its file.
- Why local files (2026-11-15): D1 free tier caps rows written at 100k/day;
  `demo_files` cost one row per file (~1,215 rows per deploy before the
  delta-write fix 5000f03, still hundreds on a rebuild). Now a deploy writes
  2 registry rows + the lease's own rows (acquire, 4 renewals, release:
  ~6 single-row writes). The owner is on the free tier for good; paid plans
  are not an option.
- Why `updated_at` is checked too: a deploy that did not write this
  machine's file (another machine, or pre-manifest code during the switch)
  changes `updated_at` even when it cannot change `fingerprint`.
- Recovery from `SHARD_STATE_MISMATCH` (owner decision): rebuild + redeploy
  the affected demo. Never hand-edit a manifest or a fingerprint to make a
  deploy pass: the shard would be republished without that demo's real
  files. Caveat: the redeployed demo is excluded from the check, but every
  other slug on the shard still has to verify, so with two stale demos on one
  shard neither could be redeployed (deadlock).
- `--skip-stale` (owner decision 2026-11-17, opt-in; default unchanged): under
  the same lease, stale/missing neighbours named in
  `--skip-stale=<slug,...>` are left out of the deployment instead of
  aborting; a stale neighbour not in the list still aborts (listing only
  those), so a slug that went stale after the caller judged the first error
  is never taken offline unseen. No bare flag form. Pages deploys are full replacements, so they go
  offline (Worker 404). Their placement is kept (same shard, file budget
  reserved) and, in the same lease-guarded D1 transaction, their
  `fingerprint` is set to the sentinel `'offline'` (`OFFLINE_FINGERPRINT`);
  `updated_at` is untouched (factory's reconcile reads it as a deploy). An
  offline placement is not a neighbour: never verified, never merged, never
  blocks a deploy. Redeploying that slug writes a real fingerprint and it is a
  verified neighbour again. Deploy/delete JSON returns `skipped: [{slug,
  leadId, problem}]`. Why a sentinel and not NULL: NULL keeps meaning "no
  fingerprint recorded" (still a mismatch), and no migration is needed.
  factory-cli decides when to pass it (stage-based, see its
  `.ai/data/demo-shards.md`).
- Upload uses the Pages direct-upload REST flow wrangler uses internally
  (upload-token JWT → check-missing → upload → upsert-hashes → multipart
  deployment). Hashes and content types must equal wrangler's byte-for-byte;
  tests evaluate wrangler's own `hashFile` and mime@3 tables from the
  installed bundle, so a wrangler upgrade that changes them fails loudly.

- Why the deployment URL, not the alias: in the rollout test the production
  alias of shards 01/02 kept serving their first deployment from Pages' own
  edge cache (`s-maxage=604800`, `CF-Cache-Status: HIT`, `x-robots-tag:
  noindex`) after a redeploy and a delete; unique deployment URLs were always
  correct (`max-age=0`). Not reproducible on demand and not purgeable from our
  side, so the alias is not trusted. Deployment URLs are immutable, so no
  invalidation is needed: the Worker caches slug → URL for 15 s and a
  redeploy/delete is visible within that (measured: v2 at +7 s, removal at +1 s).
- The deployer waits (≤60 s, best effort) until a new deployment URL serves
  before recording it, since it answers 522 for a few seconds.

## D1 manifest store (audit A6, 2026-12-08; files store active until switched)

- factory-cli migration 0027: `demo_manifests` (one row per placed slug, the
  file's record; `files` = compact JSON; largest ~183 KB) and
  `shard_settings` (`manifest_store` = `files` | `d1`, default `files`).
- The active store is D1 state (`manifestStoreState.js`), changed only by
  `manifests use d1|files [--apply]` (`manifestSwitch.js`). Deploy/remove read
  it before uploading and again under the shard lease
  (`MANIFEST_STORE_CHANGED`). `DEMOS_MANIFEST_STORE` is only an assertion
  (`MANIFEST_STORE_ENV_MISMATCH`, before any upload); unset follows D1;
  no table or row = `files`. Why: a per-process flag let two runs use
  different stores, and factory auto-skips stale neighbours.
- `d1`: the row is upserted/deleted in the placement's lease-guarded batch
  (`manifestStores.js`, `manifestRows.js`); the lease row is `d1:<shard>`.
- Old code: `use d1` lands only if no `<shard>` lease is held and every live
  placement has a row of its current deploy, and in the same batch holds
  every `<shard>` lease row forever (holder `manifest-store-switch`). Code
  without A6 can then never take a shard (`SHARD_LOCK_TIMEOUT`, nothing
  deployed). `use files` holds every `d1:<shard>`, needs a complete export,
  flips back and frees both sets. `use <active store> --apply` reconciles the
  switch's lease rows with the active store (`sentinels.removed/asserted/
  notHeld`): the recovery when a flip did not land and its release failed,
  and the way to cover a shard added after the switch (run `manifests use d1
  --apply` after raising SHARD_COUNT + `shards init`).
- Stale neighbours explained by the other store raise
  `MANIFEST_STORE_MISMATCH`; an unparseable row raises `MANIFEST_ROW_INVALID`
  (slug named). Both ignore `--skip-stale`; factory never auto-skips them.
  `SHARD_STATE_MISMATCH` stays the integrity check.
- `deploy --sharded --plan`: the shard as the deploy would assemble it in
  the active store; uploads and writes nothing (no lease); reports
  `slugFiles.sameAsLive` (the dir is exactly the live build), the other
  store's aggregate and each neighbour's file vs row, with a `note` that
  those comparisons hold only until the first d1 deploy on the shard
  (`shardPlan.js`).
- `manifests backfill|verify|export|prune` (`manifestMigration.js`): the
  placements are the list of truth; unplaced files/rows are `orphan`s,
  reported, removed only by `prune --apply` (with the files store active,
  orphan files are re-checked and deleted under their shard's lease).
- `.gitattributes` `state/** -text`: with core.autocrlf=true a fresh
  checkout would otherwise CRLF the manifests and break byte comparison
  (adding it left the main checkout clean).
- Residuals: no manifest history in D1 (nothing read the git history; roll a
  demo back by redeploying an earlier build); a Pages upload followed by a
  failed D1 batch leaves an orphan Pages deployment while the old one keeps
  being served.
- Operator runbook: factory-cli `.ai/data/demo-shards.md`.

## Demo-visit tracking (2026-11-17)

Goal: see when a lead opens the demo link from a cold email
(`https://<slug>.web-express.com.ar/?e=1`). No pixels, open tracking,
redirects or shorteners: the Worker already sees every request.

- What: one D1 `demo_visits` row per page view (GET, upstream 200
  `text/html`, or 304 with request `Sec-Fetch-Dest: document`: Pages answers a
  browser revisit with a bare 304 that has no Content-Type; factory-cli migration 0016): slug, `lead_id` copied from
  `demo_placements`, `at` (ISO UTC), `source` (`email` iff `e=1`, `whatsapp` iff `w=1`; factory-cli migration 0017 widens the CHECK), pathname,
  `cf.country`, `cf.asn`, `ua_class`, `is_owner`, `visitor_key` =
  sha256(`VISIT_SALT|slug|ip`)[0..32]. Raw IPs are never stored.
- D1 budget (100k rows written/day, free tier for good; it is shared with the
  CRM/outreach, so exhausting it breaks them): at most one write per
  visit, never per asset. Dedupe is a `WHERE NOT EXISTS` inside the INSERT
  (same slug + visitor_key in the last 30 min), so no extra read round trip.
  (2026-12-07) The key used to include the User-Agent: a loop with random UAs
  wrote one row per request. Now no client-sent header is in it (two people
  behind one NAT on the same demo within 30 min count once; fine). On top,
  `worker/src/visitLimit.js` caps recorded visits at 20 per 10 min per IPv4
  address / IPv6 /64 per colo with a Cache API counter (free, no D1 access;
  read-then-put, so approximate). Over the cap the page is still served; only
  the write is skipped. The Workers rate-limit binding (`[[ratelimits]]`,
  supported by our wrangler 4.124) was not used: it needs config + deploy-side
  setup and its free-plan availability could not be confirmed locally.
- Noise: `ua_class` scanner (mail link scanners and cloud ASNs: Google,
  Microsoft, Proofpoint, Mimecast, Barracuda, AWS, DigitalOcean, OVH, Hetzner,
  plus scanner UA tokens) wins over bot (empty UA, bot/crawler/headless/tool/
  link-preview UAs). Lists in `worker/src/visitor.js`; best-effort only.
  `asset_loaded` is the second signal: scanners fetch only the HTML. A
  recorded page view leaves a 2 min Cache API marker; the visitor's first
  asset in that window deletes it and runs one UPDATE. Assets with no marker
  never touch D1. The "real visit" rule is applied at query time by the
  dashboard (factory-cli), not in the Worker.
- Owner visits: `/__wx-owner?k=<OWNER_LINK_SECRET>` (constant-time compare)
  sets `wx_owner=<sha256("wx-owner:"+secret)>` for `.web-express.com.ar`
  (400 days, Secure, HttpOnly, SameSite=Lax); visits with that cookie get
  `is_owner = 1`. A wrong/missing key is served like any other path (no hint).
  Rotating the secret logs every device out of owner mode.
- Safety: tracking runs in `ctx.waitUntil` with errors swallowed; it never
  changes the response. Missing `VISIT_SALT` → nothing tracked; missing
  `OWNER_LINK_SECRET` → owner link off. Until migration 0016 is applied the
  INSERT just fails silently.
- Setup (secrets, never in `wrangler.toml`):
  `pnpm exec wrangler secret put VISIT_SALT --config worker/wrangler.toml`,
  `pnpm exec wrangler secret put OWNER_LINK_SECRET --config worker/wrangler.toml`,
  redeploy the Worker, then open
  `https://<any-demo>.web-express.com.ar/__wx-owner?k=<secret>` once per
  browser/device. Changing `VISIT_SALT` (or the key formula, as on
  2026-12-07) changes every visitor_key (dedupe restarts; harmless: no query
  reads visitor_key except the Worker's own dedupe/asset UPDATE).
- Rejected: open-tracking pixels and redirect/shortener links (deliverability,
  scanners trigger them too); a D1 read before each insert (extra round trip
  for nothing); recording assets (rows/day).

## Rejected

- Trusting the `<shard>.pages.dev` alias (stale edge cache above); purging the
  zone (the stale cache is on pages.dev, not our zone).

- More accounts / per-demo projects: account sprawl, same cap per account.
- Rebuilding a shard from all demos' local dirs on every deploy: needs every
  demo checked out on the deploying machine.
- `wrangler pages deploy` of a merged temp dir: same problem (needs all files).

## Constraints it creates

- A demo's root `_headers`/`_redirects`/`functions` are ignored (they would
  only apply at the shard root).
- Uploaded assets are referenced only by the latest shard deployment, so
  the stored manifests are the only record of what each shard serves. With the
  `files` store (default) deploys must run from this checkout (`state/manifests` resolved from the package
  root, never cwd); another machine or worktree without current files gets
  `SHARD_STATE_MISMATCH`, never a silent drop.
- D1 is only the registry (`demo_placements`, `shard_locks`,
  `shard_deployments`). `demo_files` (0008) is unused by all code (the
  one-time export to local manifests ran 2026-11-15 and was removed); it stays
  in prod until the owner applies factory-cli `0015_drop_demo_files.sql`,
  which is safe to apply any time.
- The Worker trusts `demo_placements.shard` only if it matches `wx-demos-NN`,
  and a `shard_deployments.url` only if it is `https://<8 hex>.<that shard>.pages.dev`.
- An unknown or removed slug gets a branded 404 page (`worker/src/notFound.js`).
- (2026-12-07) Proxied demo responses get noindex, HSTS, nosniff,
  Referrer-Policy and CSP `frame-ancestors 'self' https://web-express.com.ar
  https://web-express-tracker.pages.dev` (`worker/src/headers.js`). An audit
  found no surface framing a demo today (dashboard frames the component
  showcase on pages.dev; TourDemo frames same-origin `/tours/`); the two
  origins are ours and kept so a preview there works. A new embedder needs
  its origin added. No full CSP (shared library.js, fonts, 3D).
  Real subdomains must be listed in the `PASSTHROUGH_SUBDOMAINS` wrangler var
  (`www` is always included) or they get that 404 too; anything that is not a
  single slug label still passes through to the `AAAA 100::` placeholder (522).
- (2026-12-29) Serving a demo never reads D1 (that day D1's free daily row reads ran out and every demo answered 522).
  The deployer publishes one Workers KV entry per demo and the Worker reads it; D1 stays the record, `locations sync`
  compares and repairs. If KV fails: last good origin (Cache API, 1 day), then the bundled `worker/src/placementsSnapshot.js`;
  a slug in neither passes through, not cached. Rejected: one static JSON on a Pages project (one list for all shards, so
  parallel deploys would need a global lock and an extra Pages deploy each) and a list built into the Worker only (a Worker
  deploy per publish; same race). Details and rollout: README "Published locations".
- The Worker serves `/<slug>/404.html` with status 404 for a shard 404 when it exists.
- Assets' content type comes from a curated subset of mime@3
  (`src/lib/sharded/contentType.js`); unlisted extensions upload as
  `application/octet-stream`.
- `resolveAuth` precedence: explicit args > `DEPLOYER_CLOUDFLARE_API_TOKEN`/
  `DEPLOYER_CLOUDFLARE_ACCOUNT_ID` (process.env) > package `.env` >
  `CLOUDFLARE_*` (process.env). Why: the package `.env` is shared with another
  project and must stay unchanged, yet it outranks process.env, so a parent
  (factory-cli) could not supply its own token. With `DEPLOYER_*` unset the
  chain is identical to before for every command.

## Operations (production state 2026-11-10)

- Deploy: `deploy --dir <d> --slug <s> --sharded --d1-database <id> --lead-id <n> --json`; check `https://<slug>.web-express.com.ar` (a redeploy shows in seconds; the `<shard>.pages.dev` alias can be stale, never verify through it).
- Remove: `delete --slug <s> --sharded --json` (shard redeployed without the slug, placement dropped, Worker 404s within seconds). Plain `delete --slug <s>` is for legacy per-demo projects.
- Limits: 18,000 files per shard placement budget, 20,000 Pages cap, 25 MiB per file; `SHARDS_FULL` means add shards.
- Tokens: needs Pages Edit + D1 Edit (factory passes its own as `DEPLOYER_CLOUDFLARE_*`); deploying the Worker needs Workers Scripts Edit + zone Workers Routes Edit + D1. Shared `.env` stays untouched.
- Rollback: per demo, deploy it without `--sharded` (legacy project) then `delete --sharded` the placement; Worker via `wrangler rollback` or redeploying an earlier `worker/`. Migrations 0008/0009 only add tables, 0014 only adds a column.
- Worker var `PASSTHROUGH_SUBDOMAINS` lists real subdomains (add one with every new DNS record and redeploy the Worker), or they get the branded 404.
- Old per-demo projects were deleted except `cucchiettiboats` and `rosarioagroindustrial` (still `*.pages.dev` until redeployed sharded).
