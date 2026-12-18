# 2026-12-18 — Our own Sentinel-2 pipeline (step 6a)

Roadmap step 6 (#3521), reader #3582. Owner rulings 2026-12-18: Sentinel-2
from the public archive on AWS, NOT Earth Engine — and «Риск», which reads
Earth Engine today on a non-commercial registration, moves to this pipeline
next (#3585).

## Design

```
nightly sentinel-ndvi-sync (02:40, ≤30 parcels)
  tx 1: parcel box +20 m in WGS84, UTM 34N and 35N; months stored
  no tx: per missing month — Earth Search STAC (≤60% cloud, least first)
         → SCL window only (cheap) until ≥80% of the box is clear
         → B04 + B08 windows, SCL mask → NDVI Float32 (NaN masked)
  tx 2: one ParcelNdviMonth row per month (raster 32BF, nodata −2, UTM)
```

`readCogWindow` reads tiled classic/Big TIFF (8/16-bit, deflate, predictor
1/2) by fetching only the tiles a window touches; the canopy reader is its
strip-based sibling.

## Measured

- Earth Search over 15655-19, July 2025: 27 scenes under 20% cloud, from
  tiles 35TLJ (EPSG 32635) and 34TGP (32634).
- B04/B08: 10 980² uint16, 1024² tiles; SCL: 5 490² uint8, 512² tiles; all
  deflate + predictor 2.
- One month's read: ~3 MB. A first 13-month sync of a ~20 ha box: 47 s,
  12 months found, January empty; field NDVI 0.25 (Feb) → 0.60 (May–Jun) →
  0.40 (Dec).

## Decisions

- **The BOA offset is NOT applied again.** Earth Search marks items
  `earthsearch:boa_offset_applied: true` while `raster:bands` still lists
  `offset: -0.1`. The pixels say which is true: red 546–704 on a July field,
  negative if offset again. Applied only where the item says it was not.
- **One scene a month, the clearest**, by the SCL over the field's box —
  a cheap 20 m read decides before the 10 m bands are fetched.
- **Empty months are rows too**, re-looked at only while recent (45 days),
  so a cloudy January is not searched every night for ever.
- **Rasters, not averages.** The step 6 checks ask per-pixel questions (is
  THIS hedge still green when the field is bare), so the month is kept as
  the 10 m grid, in the scene's own UTM — no resampling.
