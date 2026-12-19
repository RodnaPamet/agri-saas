# 2026-12-18 — Landscape features from canopy heights (туфи, step 5a)

Roadmap step 5 (#3521, server half #3575). Owner rulings 2026-12-18: Meta's
canopy-height map only (no Copernicus Small Woody Features, which would need
the owner's CLMS account); a parcel's features are those inside it and up to
5 m outside; the phone confirms or deletes, the web also redraws.

## Design

```
nightly sweep / first read ──► landscape-feature-scan job
   tx 1: outline hash + 5 m-grown box (web mercator)        landscapeScanAreaSql
   no tx: canopy rows under the box over HTTPS (~2 MB)      readChmWindow
          imagery-date patches for the tile                 chmMetadataUrl
   tx 2 (60 s): polygonise ≥ 2 m, close 0.75 m, clip,       canopyPatchesSql
          measure, DBSCAN 5 m for rows → classify (TS)      classifyCanopyPatches
          replace SUGGESTED rows, never over a decision     insertLandscapeFeatureSql
```

## Source, measured

`s3://dataforgood-fb-data/forests/v1/alsgedi_global_v6_float/chm/<z9 quadkey>.tif`:
BigTIFF, 65 536² uint8 metres, EPSG:3857 at 1.194 m (0.87 m on the ground at
43°N), one row per strip, deflate + predictor 2, ~355 MB. Per-patch imagery
dates in `metadata/<quadkey>.geojson`; over the owner's fields 2010–2020.

The reader matched GDAL exactly on a real window over 15655-19 (560 × 514
px, same sum, max 20 m), reading 2.0 MB in 2.6 s.

## Decisions

- **Not GDAL inside Postgres.** An out-db raster over the tile hits two walls:
  a raster's size is 16-bit (65 536 wraps to 0; 65 535 works) and ST_Clip
  materialises the whole band — a 4 GB allocation. Grid-aligned window rasters
  do work, but the database image has no CA store, so its GDAL can only fetch
  over plain HTTP. Node reads the rows over HTTPS with its own zlib and hands
  PostGIS the window as hand-built raster WKB.
- **No connection held while fetching.** Read the plan, fetch, then write —
  #1191's P0.8 is what a pinned connection costs.
- **The write transaction gets 60 s.** Measured on real canopy: polygonising a
  ~20 ha field took 4 s, past the 5 s interactive default with the inserts.
- **2 m is "woody".** Below it the map cannot tell a bush from a standing crop.
- **The shape rules are this module's reading**, the thresholds the orders':
  under 4 m across is noise, over 0.3 ha is woodland (reported, not stored),
  three or more crowns within 5 m in a long, narrow line are one tree row, a
  continuous long strip 1–15 m wide is a hedge, otherwise up to ~20 m across a
  single tree, above it a group. Every row is a SUGGESTION.
- **A rescan never undoes a decision.** It replaces SUGGESTED rows only and
  skips any new one overlapping a confirmed, redrawn or deleted feature.
  DELETED hides a suggestion; it does not say the trees are gone — that is
  step 6's Sentinel check.
- **Imagery date per feature**, not per tile: a 2010 patch and a 2020 patch
  can sit side by side.

Measured on real canopy near 15655-19 (a 21 ha box): 83 patches → 47 single
trees, 17 groups, 3 hedges; 5.1 ha of woodland left out; 9 specks dropped;
imagery 2020-02-18.

## Step 6c — low scrub on arable land (#3584, owner chose it 2026-12-19)

Scrub under 2 m is invisible to the canopy map. On arable land it shows in
the stored NDVI months (`ParcelNdviMonth`, the nightly `sentinel-ndvi-sync`):
a patch that stays green while the rest of the field is bare.

- **Bare month:** field median NDVI < 0.30 (stubble, ploughed ground).
- **Candidate:** pixels ≥ 0.50 in at least TWO bare months (one month is a
  weed flush or a late patch of crop), polygonised per month and intersected
  pairwise, so months on different UTM grids still combine.
- **Kept out:** 10 m in from the field edge (margins, verges, the
  neighbour's trees) and 10 m around every landscape feature that is not
  itself scrub, so a tree group is never re-suggested as scrub.
- **Size:** ≥ 0.1 ha, so the list stays short (owner, same night: "so many
  rows are not practical").
- **Arable only, without a land-use field:** a parcel needs ≥ 2 bare months
  to be judged at all; perennials, pasture and meadow seldom have any.
- **Stored** as `LandscapeFeature` kind `LOW_SCRUB` (additive enum value;
  the phone decodes an unknown kind as `other`), source `sentinel2-ndvi-v1`,
  height 0 (unknown), no imagery date. Worded as an area to check, «Храсти
  за проверка», never as a ДЗЕС 8 feature to keep.
- The canopy rescan and the cleared-trees check both skip `LOW_SCRUB`; a
  scrub rescan replaces only its own suggestions, and the insert never brings
  back an area the farmer deleted or confirmed.

### The first night, and `GREEN_PART` (owner 2026-12-19)

The first sweep (2026-12-19 02:40 UTC) stored 13 months for each of the 7
live parcels and suggested 8 low-scrub areas: six of 0.17–0.39 ha, and on
20688.13 (69 ha) two of 6.5 ha and 5.2 ha. Those two were green April to
November (NDVI 0.80–0.87) while the rest of the field was bare until June —
a part of the field under another crop, a meadow, or unused, not scrub.

Owner: show those separately. From 1 ha (`LOW_SCRUB_RULE.greenPartMinM2`) an
area is `GREEN_PART`, «Част от нивата, зелена цял сезон», said by its area
with «Друга култура, ливада или неизползвана част?». Same sweep, same
exclusions; a rescan replaces the suggestions of both kinds.
