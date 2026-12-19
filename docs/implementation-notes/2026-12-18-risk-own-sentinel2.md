# 2026-12-18 — «Риск» off Earth Engine, onto our own Sentinel-2 pipeline

#3585. Owner rulings 2026-12-18: Earth Engine is registered non-commercially
and stays research-only; EVERYTHING farmer-facing moves to our own pipeline,
«Риск» first, then the briefing (#3594) and the five map layers (#3595). Each
stays on Earth Engine until its replacement ships.

## Design

```
parcelFootprintsSql ─ outline + 9 WGS84 cells, reprojected to UTM 34 and 35
        │
STAC search (eo:cloud_cover < 90) ─ scenes in the window
        │ per scene (4 at a time)
SCL window over the parcel (20 m) ─ clear share OVER THE PARCEL ≥ 0.5?
        │ yes                                   no → one cheap read, dropped
B04 + B08 (10 m, averaged 2×2) + B11 (20 m) ─ NDVI, NDMI per 20 m pixel
        │
one pass per date (the clearer), newest first
        ├─ passMeans ─────────────── history (ParcelIndexReading, version 3)
        └─ per-pixel median ─ mean, p10/50/90, share < 0.35, coverage, 9 zones
```

## Decisions

- **The 20 m grid**, because Earth Engine reduced at `scale: 20` and
  `pickWeakestZone`'s materiality floor counts 20 m pixels. B04/B08 are
  averaged 2×2 rather than sampled.
- **A pixel belongs by its CENTRE**, ray-cast in TypeScript against the UTM
  outline PostGIS hands over. The zone cells are the WGS84 thirds of the
  parcel's box, also reprojected by PostGIS, so there is no projection maths
  outside the database.
- **The field reading and the zones come from ONE composite.** Earth Engine
  needed two calls, and the second had its own try/catch so a zone failure
  could not cost the card; with one read there is nothing to fail separately.
- **Passes from two UTM zones are not stacked.** A parcel on the 34/35 boundary
  is imaged on two grids; the grid with more kept passes wins the composite.
- **Version 3 replaces, it does not mix.** A complete read under a new
  `SCENE_SELECTION_VERSION` deletes the parcel's stored passes before writing
  its own — including when it found none — because a pass the old rules kept
  and these rules drop would otherwise stay on the chart for ever. A failed
  read keeps the old record on screen.
- **The nightly NDVI job pre-fills 120 days.** Measured on live imagery over a
  field near Pleven: the 30-day composite is ~8 s and 48 range requests, the
  120-day series ~37 s and 388 — fine for a job, not for a request. After the
  first night a request reads only the 7-day tail.
- **`configured` is always true** (the archive needs no credentials) and stays
  in the API because clients branch on it. **`source: 'computed'`** replaces
  `earthengine`, which stays in the enum, documented as no longer produced, so
  an older client keeps decoding.
- **Cache keys moved** (`parcel-risk:v5`, `parcel-risk-history:v2`), so a
  day's Earth Engine answer is not served beside ours.

## The briefing (#3594)

The field briefing's per-block NDVI/NDMI moved to the same pipeline through
`readBlockIndexMeans`: ONE composite over the union of the block's parcel
outlines (`locationFootprintsSql`), where Earth Engine read the block's whole
bounding box — roads, neighbours and tracks included. A block with no outline
is not read. `satelliteConfigured` is always true.

## The map layers (#3595)

The five layers (NDVI, NDMI, NDRE, GNDVI, EVI) are our own 10 m composite of
the block's fields (`index-composite.ts`), rendered to PNG tiles
(`index-tiles.ts`), on the routes the clients already call.

- **Same shape as Earth Engine's.** The layer route still answers
  `{configured, tileUrl, date}`; `tileUrl` is now
  `/api/public/index-tiles/{token}/{z}/{x}/{y}` on our own origin. The token
  is HMAC-signed (key derived from `AUTH_SECRET`, label
  `agrent/index-tiles/v1`), names tenant, block, index and day, and expires in
  six hours — so MapLibre and MapKit load tiles with no session, as they
  loaded Earth Engine's mapid URL, and no client changes.
- **Same rules as «Риск»**, on the 10 m grid: SCL 4–7 judged over the fields
  (at least half clear), one pass per date, per-pixel median. 20 m bands
  (B05, B11, SCL) are read at 20 m and each 10 m pixel takes the one it falls
  in. The 30 days ending on `date`, then 90 when those had no clear pass.
- **One UTM zone.** Near a zone edge every pass arrives twice, once per
  zone's MGRS tile (Pleven: 35TLJ and 34TGP). Reading both split the passes
  between two grids, and the zone with more won — so half the passes were
  lost. `inNaturalZone` keeps the field's own zone (by its box centre), which
  sees every pass; «Риск» uses it too.
- **Cached as one byte a pixel** (`index-composite:v1:…`, six hours, `none`
  for nothing), so a block's layer is a few kB and a map's dozens of tiles
  cost one imagery read. A block near Pleven: ~2 kB, 5–7 s cold.
- **Projection** is the Krüger series in `utmFromLonLat`, pinned against
  PostGIS `ST_Transform` to the millimetre.
- **Public route.** Edge-open like `/api/public/media/` and in its rate-limit
  budget; the handler verifies the token itself (`verifyTileToken`, added to
  the self-authenticate guard's detector). A bad token or a non-tile is one
  404; a tile off the fields is a 204.

## Earth Engine stays, as the fallback (owner 2026-12-19)

The removal (#3607) was closed unmerged: "We can keep earth engine as a
fallback option just in case" — automatic on failure.

`withEarthEngineFallback` (`usecases/imagery-fallback.ts`) wraps each of the
four reads: «Риск»'s card and history, the briefing, the map layers. Our
pipeline first; if it THROWS (STAC or a band read failing, 5xx, a timeout)
and the deployment has `GEE_*` credentials, the same read is asked of Earth
Engine; every fallback is logged `imagery.fallback`, and both failing rethrows
the original error, so each caller degrades as before.

- **Not on an empty answer.** No clear pass in the window is a real answer
  (our pipeline returns nulls for it) and Earth Engine sees the same satellite.
- **Marked.** The card carries `imagerySource` (`sentinel2` | `earthengine`;
  `weakest` is null on Earth Engine, the zones being ours); history passes
  come back `source: 'earthengine'`; the briefing's block read says `source`;
  the map gets Earth Engine's own tile URL, as before #3595.
- **Never stored as ours.** Earth Engine passes are not written to the
  readings table and the coverage watermark does not move, so our pipeline
  searches that range again next time; such a series is not cached.
- **The platform farm only** (owner 2026-12-19, asked the same night): the
  Earth Engine project is registered non-commercially, so `fallbackFor(ctx)`
  lets Earth Engine answer only for `PLATFORM_TENANT_SLUG`'s farm. Every other
  farm degrades on a failure as before, until a commercial plan (#3523).
- The outline Earth Engine needs comes with the footprint query
  (`footprintsSql` now returns `wgs84`, the lon/lat GeoJSON).
