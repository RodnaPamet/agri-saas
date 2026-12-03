# 2026-12-03 — Cadastre lookup by identifier (#3307)

## Design

`GET /api/t/{tenantSlug}/cadastre/parcels/lookup?ids=<id>[,<id>…]` finds parcels
anywhere in Bulgaria by their cadastral identifier (`ЕКАТТЕ.масив.имот`). The
phone's parcel map searches by number with it.

Its source is **КАИС OpenData** (`CADASTRE_OPENDATA_INDEX_URL`): the
«поземлени имоти» archive of the settlement each id starts with, the same
archive the КАИС import reads. A settlement's archive is parsed ONCE, by a
background job, into a global index already reprojected to WGS84; a lookup is
an indexed read of that index. A settlement nobody has asked about yet answers
`pending` while its archive is fetched.

```
phone ──GET …/lookup?ids=a,b,x──▶ getTenantCtx (MECHANISATOR already refused at the Edge)
                                   parseLookupIds → 400 CADASTRE_IDS_REQUIRED / CADASTRE_TOO_MANY_IDS
                                   configured? (CADASTRE_OPENDATA_INDEX_URL) ── no ─▶ 200 {configured:false, …}
                                   lookupCadastreParcels — group the valid ids by ЕКАТТЕ, then per settlement:
                                     fresh CadastreLookupSettlement (≤ 14 days, the import's rule)
                                        → CadastreLookupParcel rows WHERE cadastralId IN (…) → features / notFound
                                     absent marker (≤ 1 day: КАИС publishes no such settlement) → notFound
                                     in the negative cache (failed ≤ 10 min ago)                → unavailable
                                     otherwise → claim (Lua, ≤ 3 in flight) → enqueue cadastre-lookup-index
                                                 {ekatte}, deduplication id = ЕКАТТЕ        → pending
                                                 (≤ 3 NEW per request; the rest pending, unstarted)
                                ◀── 200 {configured, unavailable, features, notFound, invalid, pending, retryAfterSeconds}
                                    + Retry-After: 5 and no-store when anything is pending

worker ── cadastre-lookup-index {ekatte}   (own queue agrent-cadastre-lookup, concurrency 3)
            fresh marker already? → return (a second job queued in a race reads nothing)
            heartbeat: refresh the claim now and every 60 s while running
            resolveCadastreArchive (the IMPORT's code: cache-first CadastreArchive, else one walk + download)
            parseShapefileZip (the import's parser) → keep this settlement's three-part ids, usecode → nusetype
            source CRS: the .prj, else the PostGIS probe (the import's rule)
            reprojectedRepairedGeometrySql → ST_AsGeoJSON(…, 7), 200 outlines per query
            ONE transaction: delete the settlement's rows, insert the new ones, upsert its marker
            not_found (a COMPLETE walk) → absent marker, unless it was indexed with parcels → failure
            no_archive, protocol, any other failure → negative cache
            always: stop the heartbeat, release the claim, prune ≤ 20 settlements older than 30 days
```

## Files

| File | Role |
| --- | --- |
| `src/app/api/t/[tenantSlug]/cadastre/parcels/lookup/route.ts` | the route: validation, `configured`, `Retry-After`, `Cache-Control`; HEAD answered 405 |
| `src/app-layer/usecases/cadastre-lookup.ts` | per-settlement decision: index answer, absent, negative cache, claim + enqueue, the bounds |
| `src/app-layer/jobs/cadastre-lookup-index.ts` | the job: archive → parse → select → reproject → replace the settlement's index |
| `src/app-layer/jobs/cadastre-archive.ts` | `resolveCadastreArchive` + `looksProjected`, MOVED out of `cadastre-import.ts` so both jobs share one download path |
| `src/lib/cadastre/lookup-index.ts` | pure: the constants and why, freshness, `usecode` → `nusetype`, row selection, the answer per id |
| `src/lib/cadastre/lookup-state.ts` | Redis: the in-flight claim (one Lua script, which also reads the failure key), the job's heartbeat, the negative cache |
| `src/app-layer/jobs/queue.ts`, `scripts/worker.ts` | the job's own queue (`agrent-cadastre-lookup`) and worker, concurrency 3 |
| `src/lib/cadastre/archive-freshness.ts` | the import's 14-day reuse rule, pure, shared |
| `src/lib/cadastre/opendata-client.ts` | one shared walk; `not_found` only after a COMPLETE walk (an empty listing anywhere on the way makes it `protocol`); a settlement folder without the zip is `no_archive` |
| `src/lib/db/geo.ts` | `wgs84GeoJsonBatchSql`: the import's reprojection fragment, batched, read back as GeoJSON |
| `src/lib/geo/cadastre-parcel-lookup.ts` | `parseLookupIds` only; the ArcGIS `where` builder and its cache helpers are gone |
| `src/lib/dto/cadastre-lookup.dto.ts` | the response schema — `pending`, `retryAfterSeconds` added |
| `src/lib/openapi/paths/cadastre-reports.paths.ts`, `src/lib/openapi/paths/helpers.ts` | the operation's prose; `op()` can now declare success-response headers (`Retry-After`) |
| `prisma/schema/agriculture.prisma`, `prisma/migrations/20261203120000_cadastre_lookup_index/` | `CadastreLookupParcel`, `CadastreLookupSettlement` — global, no RLS, additive |
| `src/app-layer/jobs/{types,executor-registry}.ts` | the job's payload, defaults and executor |
| `src/generated/openapi.json`, `tests/contracts/__snapshots__/api-schemas.test.ts.snap` | regenerated |
| `tests/unit/cadastre-lookup-archive-to-answer.test.ts` | a fixture archive through pending → job → found / notFound, and a failure into the negative cache |
| `tests/unit/cadastre-lookup-usecase.test.ts`, `tests/unit/cadastre-lookup-index-job.test.ts`, `tests/unit/cadastre-parcel-lookup.test.ts` | each half, and the HTTP contract |
| `tests/integration/cadastre-lookup-index.test.ts`, `tests/integration/cadastre-lookup-claim.test.ts`, `tests/integration/bullmq-real-api.test.ts` | the real PostGIS transform and prune SQL, the real Lua and heartbeat, the real BullMQ deduplication |
| `tests/guards/cadastre-lookup-has-its-own-queue.test.ts` | the queue in `types.ts`, `queue.ts` and `scripts/worker.ts` agree, and the worker's concurrency equals the in-flight bound |
| `tests/unit/cadastre-opendata-client.test.ts` | empty oblast / община listings, a folder without the zip |

## Decisions

- **Why КАИС OpenData: the АГКК layer refuses production.** The first version
  of this PR asked the АГКК «Имоти (кадастър)» layer (`CADASTRE_PARCELS_URL`,
  spp.api.bg CadBaseMap `MapServer/2`) with `where=upi IN (…)`. Measured from
  inside the production `agrent-app` container on 2026-12-03, that layer
  answers **403 Forbidden** (an nginx HTML page) to every query — by `upi`, and
  the bbox route's own `where=1=1` plus an envelope as well (#3314, #3325).
  Getting past that refusal would be circumventing the service's access
  control, so nothing here tries. The same measurement found
  `CADASTRE_OPENDATA_INDEX_URL` present and the КАИС OpenData index answering
  200. So `configured` now means КАИС OpenData is configured, and the ArcGIS
  query is gone from the lookup path entirely. The bbox route is left as it is:
  its empty overlay is #3325's.
- **One fetch per settlement, through the import's own code.**
  `resolveCadastreArchive` moved from `cadastre-import.ts` to
  `jobs/cadastre-archive.ts` unchanged — the same cache-first read of the
  global `CadastreArchive`, the same 14-day reuse, the same client with its
  20 s per-request timeout, 64 MB cap and walk budget, the same storage keys.
  An archive the import already holds is indexed without touching the portal,
  and one the lookup fetched is reused by the next import.
- **The job is keyed by ЕКАТТЕ twice.** BullMQ `deduplication: { id }` keyed by
  the ЕКАТТЕ means a second add while the job waits or runs queues nothing, and
  the key is released when the job completes or fails (exercised against a real
  Redis in `bullmq-real-api`). `jobId` was the other way to key it and the
  wrong one: a finished job keeps its id while it is retained, which would block
  the next fetch of that settlement until the job was pruned. In front of that,
  the lookup CLAIMS the settlement in one Lua script, so it knows whether this
  request started a fetch (which counts against the bound) or found one in
  flight (which does not).
- **At most 3 NEW settlement fetches per request, and 3 running across the
  deployment — the second bound is the worker, not the claim.** A new settlement costs a walk of the КАИС directory tree
  (oblast → община → settlement; ЕКАТТЕ has no arithmetic mapping to either, so
  about 150 directory reads on average and up to ~300, one request each) plus
  one download. Three lets the common case — a farm's parcels in a few
  neighbouring settlements — start at once, while twenty ids in twenty
  settlements cannot start twenty walks; the rest stay `pending` UNSTARTED, and
  the client's next request (it is told when) starts them. The per-request
  bound alone bounds nothing across requests: 120 reads a minute times three is
  360 walks a minute from one person cycling ЕКАТТЕ codes.

  The first version put the job on the main worker (`concurrency: 5`, shared
  with `process-outbox`, the email path) and bounded it with the Redis claim
  alone, with claims going stale after 15 minutes. Review found the hole: a
  walk is 150–300 SEQUENTIAL reads with a 20 s timeout each, so on a slow
  portal (an average read over ~3 s) a job legitimately outlives 15 minutes,
  every claim goes stale while its job still runs, and three more settlements
  can start every 15 minutes — until the main worker's five slots are all
  walks and email waits. So the bound is structural now: the job has its own
  queue, `agrent-cadastre-lookup`, whose worker runs at concurrency 3 (the soil
  and push queues are the precedent), and a guard holds that number equal to
  `CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT`. However slow the portal, at most
  three lookup walks run, and none on the email worker. The claim stays, for
  what only it can do — tell a request that a settlement is already being
  fetched (so it is `pending`, not started again) and keep the queue no longer
  than three — and the running job refreshes it every minute, so a slow walk
  never goes stale. Only a dead job's claim goes stale; that can let one more
  job WAIT, never one more run, and never a second job for the same
  settlement, because the BullMQ key still holds.
- **The three slots are global, not per caller — a trade-off, logged.** One
  caller sending a fresh unknown ЕКАТТЕ every few seconds keeps all three busy
  (an unknown code costs a full walk before its absent verdict is cached), and
  every other tenant's new settlement waits `pending`. A per-actor share would
  need the job to know who claimed it, and the payload deliberately carries
  nothing but the ЕКАТТЕ; the Edge read tier already caps a user at 120
  requests a minute. So instead every at-capacity answer logs
  `cadastre.lookup_at_capacity` with the tenant and user who asked, which is
  where starvation would show.
- **An enqueue that times out keeps its claim.** Queueing has a 2 s budget, but
  the `queue.add` is not cancelled when it runs out and may still land. So a
  timeout keeps the claim (the job's `finally` releases it, or it goes stale if
  the add never landed) and reports the ids `pending`; only an add that throws
  releases the claim and reports `unavailable`. Releasing on a timeout would
  let a job run outside the bound while the response called its ids
  unavailable.
- **Two races closed where the state lives.** A request reads the markers and
  the failure keys, then claims. If the settlement's job commits, or records a
  failure, and releases in between, the claim succeeds and the BullMQ key is
  free. For a failure the claim script itself now reads the failure key (the
  job records it before it releases), so the race cannot start a second walk
  of a failing portal. For a success or an absent verdict, which live in
  Postgres where the script cannot see, the job starts by reading the marker
  and returns at once if it is fresh.
- **The index is in Postgres, per settlement — not Redis per id.** The
  production Redis is `--maxmemory 512mb --maxmemory-policy noeviction`
  (`deploy/docker-compose.vm.yml`): a full Redis refuses EVERY write, BullMQ's
  included. One real «поземлени имоти» archive measured here — a village —
  held 1,845 parcels behind a 9.5 MB attribute table, about 1 MB of outline
  JSON; a town is tens of thousands. Caching every parcel of every settlement
  asked about, per id, would be the one cache in this product that can stop the
  job queue. A per-id cache of only the ids ASKED for would not make the next
  lookup in the same settlement cheap, which is the point. So
  `CadastreLookupParcel` holds one row per parcel (normalised id, WGS84 outline,
  land-use code), indexed on `cadastralId`, and a lookup reads at most twenty
  ids' rows in one query. The rows live as long as their archive is fresh — 14
  days, not Redis's day — because the archive is what they are a copy of.
- **Parsing per request is not an option.** The same village archive took
  0.6–0.9 s to parse on a developer machine, before any reprojection; a town is
  ten times that. And a parse per request is a parse per POLL while the phone
  waits, so the work is done once, in the job.
- **`CadastreLookupSettlement` is what turns "no row" into `notFound`.** Rows
  alone cannot tell a settlement that was indexed and lacks the parcel from one
  that was never indexed. The marker is written in the SAME transaction as the
  rows, so a lookup sees the old index or the new one, never half of either.
  Its `archiveFetchedAt` is the archive's `fetchedAt`, and the 14-day rule is
  applied to that, so an index is never fresher than its archive: an index
  built from an archive the import fetched thirteen days ago is good for one
  more day, then rebuilt.
- **`pending` is honest about what is happening, and says when to ask again.**
  `pending` lists the valid ids whose settlement is being fetched or indexed —
  or waiting its turn behind the bounds. `retryAfterSeconds` is 5 exactly when
  `pending` is non-empty, null otherwise, and a `Retry-After` header carries the
  same number. Five seconds because an archive already in storage is indexed in
  a few seconds, and one that must be fetched takes a walk first: a client
  polling at that rate sees most answers on its first or second retry. Such an
  answer is `no-store`, like an `unavailable` one; only a complete answer may
  sit in the caller's cache (`private, max-age=3600`).
- **`unavailable` is per SETTLEMENT now, not per request.** The ArcGIS version
  made one query for every id, so a failure said nothing about any of them and
  the whole answer was emptied. Here each settlement is its own source: one
  whose fetch or read failed puts its ids in NONE of `features`, `notFound` and
  `pending`, sets `unavailable`, and leaves every other settlement's answers in
  place. A failure is never a `notFound`. The cases: the portal failed, timed
  out, broke protocol, sent an archive over the cap or blew the walk budget;
  the archive could not be parsed, or yielded no parcel of its settlement (a
  reading problem, not an empty settlement); the CRS could not be resolved;
  Redis or the queue could not take the job; the index read came back capped;
  or the archive HAS the parcel but its outline is not a usable polygon after
  reprojection — that row is stored with no geometry, so the answer is
  `unavailable` rather than a false `notFound`.
- **A failed settlement is not retried on every request.** The job records the
  failure in Redis for ten minutes, and a lookup inside that window answers
  `unavailable` without queueing anything. Short, because most failures are a
  portal blip; long enough that a portal which is slow rather than down is not
  walked again by every poll. The job itself does not retry (`attempts: 1`):
  the next lookup after the window is the retry, so the portal is only walked
  again while somebody is still asking.
- **"КАИС publishes no such settlement" is a definite answer — and only a
  COMPLETE walk may give it.** A walk that lists every oblast and община and
  finds no folder for the ЕКАТТЕ writes an `absent` marker, and its ids are
  `notFound` for a day (clients may also cache that complete answer for an
  hour). That walk is the most expensive outcome, so a mistyped ЕКАТТЕ is not
  walked again on every request. Because the verdict is believed that long,
  everything short of a complete walk is a failure instead:
    - a listing with no directory in it — the top level (no oblast), an oblast
      (no община) or an община (no settlement) — is what an outage that still
      answers 200 looks like. The walk carries on past it, so a settlement
      further on is still found, but if the ЕКАТТЕ is then not found the
      client throws `protocol`, not `not_found`. Failing on any empty listing
      outright was the other option and the worse one: the import walks the
      same tree, and one legitimately empty община would then break every
      import of a settlement walked after it;
    - a settlement folder WITHOUT the «поземлени имоти» zip is `no_archive`,
      a failure: КАИС regenerates archives per oblast on a rolling cycle
      (`archive-freshness.ts`), so that can be a folder caught
      mid-regeneration. The first version called it absent. (Both callers of
      the client's other walk, the ownership register, get the same codes;
      neither branches on them.)
    - and an absent verdict never REPLACES a settlement that was indexed with
      parcels: a village does not stop existing, a portal misbehaving does. The
      job keeps the old rows (stale, so not served) and records a failure
      (`absent-after-indexed`), so the ids are `unavailable` and retried after
      the window.
  The job still logs every absent settlement at WARN — a portal that renamed
  its settlement folders would make EVERY settlement absent, and the log is
  the only place that would show.
- **The land-use code is the archive's `usecode`.** Measured on that real
  archive: the attribute table carries `usecode` (the НТП code — `2500` for a
  field, «Нива») beside `usetype`, its Bulgarian label. The code is what
  `nusetype` has always published ("a code, not a label"), so it is mapped
  verbatim, matched case-insensitively because a DBF field name's case is the
  exporter's. The identifier column is `cadnum`, which the import's parser
  already reads. Only the identifier, the outline and the code reach the index:
  the archive's address and ownership-type columns never leave the job.
- **No injection surface — there is nothing left to inject into.** The ArcGIS
  `where` clause and its two-layer defence are gone with the ArcGIS query. A
  valid id is still only `\d{5}\.\d+\.\d+` after normalisation (the parser is
  unchanged, and its hostile-input tests still run through a real request), and
  it reaches the database as a bound parameter of `cadastralId IN (…)`, matched
  by exact equality against ids the job normalised the same way. `…10.1` does
  not match `…10.10`; a four-part building id in the archive is never indexed;
  and a feature filed under another settlement's prefix is never read out of a
  neighbour's archive.
- **The geometry is the import's, so a parcel found here can be posted as a
  parcel.** The outline goes through `reprojectedRepairedGeometrySql` — the
  fragment the import writes with: `ST_Transform` from the `.prj`'s CRS (or the
  probe's) to 4326, then `ST_MakeValid`, polygons only, `ST_Multi` — and is read
  back with `ST_AsGeoJSON(…, 7)`, about a centimetre. It is validated with the
  response's own geometry schema before it is stored and again before it is
  sent. The schema still documents Polygon or MultiPolygon (the feature shape is
  unchanged), though this pipeline only ever yields a MultiPolygon.
- **Kept from the first version.** Validation before the configuration check,
  the two coded 400s and their catalogue entries, `invalid` echoed as received,
  the limit of 20 counting distinct valid ids, MECHANISATOR refused at the Edge
  (both lockdown suites pin the route), and HEAD answered 405 without resolving
  a context — #3315 is still the repo-wide gap. HEAD matters more now: each
  request with new settlements can start portal walks.
- **The index is pruned, by every job.** Real ЕКАТТЕ codes are public, so
  without a sweep anyone cycling them — a few settlements a minute even under
  the bounds — would grow the global index toward the whole national cadastre
  (~5,000 settlements; one small village is ~1 MB of outlines) with nothing to
  remove it. Every index job therefore ends by deleting the rows and markers
  of up to 20 settlements whose `indexedAt` is over 30 days old. Thirty rather
  than fourteen keeps a stale index around long enough for the "never replace
  an indexed settlement with absent" rule to have something to protect. The
  prune is two statements, rows first: the rows' DELETE picks its settlements
  and their rows from one snapshot, so it cannot remove a concurrent rebuild's
  new rows, and the marker DELETE removes only markers still old AND left
  without rows, so a fresh marker is never left vouching for rows that are
  gone. Best-effort: a failed prune is logged, never the job's failure.
- **A parcel the parser drops is `notFound`, and that gap is logged, not
  closed.** The import's parser drops a feature with no polygonal geometry and
  reports only how many (`skipped`), not which. Such an id gets no row, so it
  is answered `notFound`, unlike a parcel whose outline is merely unusable
  (stored without geometry, answered `unavailable`). Closing it needs the
  shared parser to report dropped identities, which is a change to the
  import's parser for an edge case that measured zero on the one real
  archive; the job logs the count as `droppedNoPolygon` on
  `cadastre.lookup_index_built` so it is visible.
- **Not done here.** The import and a lookup job can still fetch the SAME
  settlement at the same moment — each is single-flight on its own path, and
  both would have to find the archive stale within the same minute or two. And
  a very large settlement is parsed whole in memory, as the import already
  parses it.
