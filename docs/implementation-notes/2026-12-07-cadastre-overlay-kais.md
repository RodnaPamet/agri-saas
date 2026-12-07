# 2026-12-07 — the cadastre boundary overlay moves to КАИС OpenData

**Issue:** #3325. Related: #3307 (the lookup by identifier), #3314, #3307's
index, #3310.

## What was wrong

`GET /api/t/{slug}/cadastre/parcels?bbox=` proxied the free АГКК ArcGIS layer
behind `CADASTRE_PARCELS_URL` (spp.api.bg CadBaseMap MapServer/2) and turned
**every** upstream failure into an empty `200` FeatureCollection, under a
docblock saying "so the map degrades cleanly".

Measured from inside the production `agrent-app` container on 2026-12-03 and
again on 2026-12-06: that layer answers **403 Forbidden** to every query, an
nginx HTML page, 162 bytes. So the overlay had been silently empty for an
unknown period — the design note recorded the URL as live on 2026-10-24 — while
`…/parcels/config` went on answering `configured: true`, because it read the
same env var rather than anything that works.

Nothing detected it and nothing could have: an empty map is what an area with
nothing in it looks like. #3314 had already moved the LOOKUP by identifier off
this upstream for the same reason; the overlay was the other half.

Owner ruling (2026-12-07), asked with the measurement in hand: move the overlay
to КАИС OpenData rather than ask АГКК for access or retire the layer.

## Design

```
            bbox ──▶ parse / in Bulgaria / span cap        (cadastre-parcels.ts)
                       │
                       ▼
            tenant's OWN parcels ∩ bbox ──▶ ЕКАТТЕ codes   (geo.ts, raw, GiST)
                       │                    ↑ the gate, not just a lookup
                       ▼
            resolveSettlementIndexes ──▶ fresh | absent | pending | unavailable
                       │                 (shared with the lookup — ONE set of bounds)
                       ▼
            CadastreLookupParcel WHERE ekatte IN (…) AND <bbox overlap>
                       │                           ↑ four DERIVED columns
                       ▼
            FeatureCollection + `cadastre` foreign member (RFC 7946 §6.1)
```

Four states, because four different things present as zero features:
`noCoverage`, `pending`, `unavailable`, `capped` — booleans beside `features`,
not one enum, since a viewport spanning two settlements can draw one and
report the other. An `absent` settlement is the only case that draws nothing
while being neither pending nor unavailable.

## Files

| file | role |
|---|---|
| `src/lib/cadastre/parcel-bbox.ts` | **new** — the derived bbox, pure; walks any nesting depth, skips non-finite positions, `null` only when no usable position exists |
| `src/lib/cadastre/viewport-overlay.ts` | **new** — the caps and the row→feature mapping, counting unusable outlines rather than dropping them |
| `src/app-layer/usecases/cadastre-settlement-index.ts` | **new** — the bounded "get these settlements indexed" loop, EXTRACTED from the lookup so both surfaces share one copy |
| `src/app-layer/usecases/cadastre-overlay.ts` | **new** — the overlay usecase: resolve, read, report |
| `src/lib/dto/cadastre-overlay.dto.ts` | **new** — the response, keeping the published schema NAME so the change is additive |
| `src/app/api/t/[tenantSlug]/cadastre/parcels/route.ts` | rewritten: one response site, which requires a status |
| `src/app/api/t/[tenantSlug]/cadastre/parcels/config/route.ts` | reports the КАИС switch, not the dead env var |
| `src/lib/db/geo.ts` | `tenantParcelSettlementsInViewportSql` — the extent→settlement resolution |
| `src/lib/geo/cadastre-parcels.ts` | trimmed to the three extent rules; the ArcGIS URL builder, the trimmer and the Redis cache key are gone |
| `src/lib/geo/cadastre-source.ts`, `src/env.ts`, `deploy/env.prod.example` | `CADASTRE_PARCELS_URL` and its two helpers RETIRED |
| `src/app-layer/jobs/cadastre-lookup-index.ts` | writes the four derived columns beside each outline |
| `prisma/schema/agriculture.prisma`, `…/20261207090000_cadastre_lookup_parcel_bbox` | the columns, the index, and a PostGIS backfill of the settlements already indexed |
| `src/components/ui/map/MapCanvas.tsx` | reads the status, renders one `role="status"` line, retries once on `pending` |

## Decisions

- **The extent→settlement resolution is the authorisation.** КАИС publishes per
  settlement and this repository has no ЕКАТТЕ boundaries, so there is no
  nationwide point-in-polygon available. Resolving from the farm's OWN parcels
  answers the product's real question and makes it impossible for a caller to
  name a settlement — no sequence of viewports makes this deployment walk
  arbitrary parts of the portal. The stated cost is `noCoverage` away from the
  farm's fields.
- **Four DERIVED bbox columns, not a PostGIS geometry column.** The `Parcel`
  precedent is `Unsupported("geometry(MultiPolygon,4326)")` with all `ST_*`
  confined to `geo.ts`, and following it here would have meant rewriting the
  lookup's reader and writer — a path that shipped three days earlier and
  works. Four numbers derived from the stored outline are a cache, not a second
  source of truth, and they need no raw SQL at the read site at all.
- **The backfill is a guarded loop, not one `UPDATE`.** `ST_GeomFromGeoJSON`
  raises on a value it cannot read, and a raise in a migration aborts the
  deploy. Every stored outline passed the published geometry schema before it
  was written, so no row is expected to fail; the per-row handler is there
  because "expected" is not a guarantee and the cost of being wrong is a
  deployment that cannot migrate.
- **The response keeps the schema name `CadastreFeatureCollection`.** Renaming
  it to match this module's vocabulary would have REMOVED a schema an installed
  app decodes, and an App Store binary cannot be rolled back the way a
  Watchtower-updated image can. Keeping it makes the change additive: the type
  gains a member and its `features` stop being `unknown`. The breaking-change
  gate agrees — it reported `schema-removed` on the first attempt, which is how
  this was caught before an acknowledgement entry got written instead.
- **A foreign member rather than a new envelope.** RFC 7946 §6.1 allows it, and
  MapLibre's GeoJSON source ignores what it does not know, so the server stops
  being silent without the client having to change shape first.
- **Not cached.** The proxy cached a day in Redis and a day in the browser
  because every request was an outbound call. This is an indexed read of our
  own Postgres, and a cached `pending` would keep an overlay empty for a day
  after its settlement finished indexing.
- **The bounded enqueue loop was EXTRACTED rather than copied.** Three new
  fetches per request, three in flight, one job per ЕКАТТЕ, a ten-minute
  negative cache: a second spelling is a second set of bounds on a public
  portal, and the one that gets relaxed is whichever its author was reading.
  #1664 is this repo's instance of two spellings of one rule, where the
  divergence was a disclosure rather than a wrong sentence.
- **`CADASTRE_PARCELS_URL` was removed, not left unread.** An env var nothing
  calls is an ingredient of the original defect: the config route answered
  `configured: true` from it for weeks after the upstream stopped working.
- **One retry on the client, not a poll.** `pending` schedules exactly one
  re-ask at the server's own `retryAfterSeconds`; a loop would keep asking
  about an extent nobody is looking at, and the next pan re-asks anyway.

## What is NOT claimed

- **Coverage is the farm's own fields.** Panning to a neighbouring region —
  looking at land before leasing it, say — shows no boundaries, reported as
  `noCoverage`. Giving that case coverage needs ЕКАТТЕ boundaries or a
  different source, and is a product decision rather than a gap in this change.
- **A settlement's FIRST view costs an archive download.** ~9.5 MB and a
  directory walk for a small village, on a background job, bounded as above.
  The overlay is `pending` until it lands, usually a few seconds, and permanent
  afterwards for 14 days.
- **Nothing here asks АГКК for anything.** The 403 is that service's access
  control and is not worked around; the raster WMS path
  (`CADASTRE_WMS_URL` / `CADASTRE_WMS_PREMIUM_URL`, including the paid №8002
  endpoint) is untouched and still operator-configured.
