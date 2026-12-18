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
