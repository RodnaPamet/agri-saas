# 2026-12-03 — КАИС OpenData: paced requests and a settlement folder map

**Issue:** #3333 (follows #3307, #3310)

## Design

The national cadastre lookup (#3307, rebuilt on OpenData in #3310) failed in
production on its first real settlement. Measured from production and from a
developer Mac: the КАИС OpenData portal answers a burst of reads with 403
(read #56 of an unpaced walk, 1.6 s in) and then refuses the address for a
while; afterwards even a single read is 403. Finding one settlement meant
walking oblast → община → settlement with no index by ЕКАТТЕ, so a lookup,
the КАИС import and the ownership fetch each cost dozens to hundreds of reads.

Three changes, in the client and one new job:

```
CadastreOpenDataClient
  pace()            every request waits for its slot, READ_INTERVAL_MS (2 s)
                    apart, shared by every client in the process
  refusal()         403 / 429 → `rate_limited`; anything else stays `http`
  folders?          a SettlementFolderSource: with one, a settlement is ONE
                    read of its folder; the map is asked BEFORE a session is
                    opened, so a lookup waiting on the map costs the portal 0
  walkSettlementFolders()   the paced, resumable walk that builds the map

cadastre-folder-map job (agrent-cadastre-lookup queue)
  walk → upsert CadastreSettlementFolder per commune → completedAt when no
  listing on the way was empty
```

A lookup whose settlement is not in an incomplete map gets `map_pending`:
the index job queues the map build and returns `waiting-for-map` with no
negative-cache entry, so the lookup keeps answering `pending` and the phone
keeps polling. Once the map exists, an index build is a session, one folder
read and one download.

## Files

| File | Role |
|---|---|
| `src/lib/cadastre/opendata-client.ts` | Pacing, `rate_limited`, the folder source, the map walk, `settlementFolder` |
| `src/app-layer/jobs/cadastre-folder-map.ts` | The map job, `prismaFolderSource`, `isFolderMapStale`, `queueFolderMapBuild` |
| `prisma/schema/agriculture.prisma` + migration `20261203180000_cadastre_folder_map` | `CadastreSettlementFolder`, `CadastreFolderMap` (global, no RLS) |
| `src/app-layer/jobs/types.ts`, `executor-registry.ts` | Payload, defaults (8 attempts, exponential from 10 min), queue routing, executor |
| `src/app-layer/jobs/cadastre-lookup-index.ts` | Reads through the map; `waiting-for-map`; queues a refresh when the map is stale |
| `src/app-layer/jobs/cadastre-import.ts`, `usecases/cadastre-owners.ts` | Read through the map; queue the build on `map_pending` |

## Decisions

- **A map, not just pacing.** Pacing alone keeps one walk under the limit, but a
  lookup would still take ~5 minutes per settlement (~150 reads at 2 s). The
  tree changes rarely, so walking it once and reading one folder per
  settlement afterwards is both faster and kinder to the portal.
- **No cron.** `scripts/scheduler.ts` registers repeatables on the main queue
  only, and this job belongs on the cadastre queue. The map is built and
  refreshed on DEMAND: a lookup that finds it missing queues it, and a
  successful index build queues a refresh once the map is older than 30 days.
  BullMQ deduplication (`FOLDER_MAP_JOB_KEY`) keeps it to one walk.
- **Retried, unlike the index job.** A walk cut short by the portal's block is
  the expected case. Eight attempts with exponential backoff from 10 minutes
  wait out the block; each retry skips communes listed within 28 days, so it
  resumes rather than starting over.
- **Complete only after a walk with no empty listing.** An empty listing is
  what a portal outage that still answers 200 looks like (#3307). Only a
  complete map lets a missing ЕКАТТЕ be `not_found` ("КАИС does not publish
  it"), which the lookup believes for a day; an incomplete one says
  `map_pending`. An incomplete refresh keeps the previous `completedAt`: the
  map still describes the tree as it was then.
- **Pacing is per process, not per address.** Two processes read the portal:
  the worker (lookup index, map, import, and the import's owner fetch) and the
  app, where a parcel edit that links a cadastral number fetches the
  settlement's owners inline (`usecases/parcel.ts`). So the address sees at
  most two slots per interval. That is well under the measured limit, and
  with the map the app's fetch is three requests, not a walk: before this it
  walked the tree inside the edit request. A shared (Redis) slot is the next
  step if a second worker replica appears.
- **The import's unresolved settlement still reads as `notFound`.** That was
  already true for any portal error; it is tracked on #3334 (closed) rather than
  widened here.
