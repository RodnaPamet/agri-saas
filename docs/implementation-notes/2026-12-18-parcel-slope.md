# 2026-12-18 — Slope per parcel from our own elevation tiles

Roadmap step 3 (#3521). Owner ruling 2026-12-18: the Copernicus GLO-30
elevation model in our own Postgres, so the slope can be shown to farmers now;
Earth Engine stays research-only (#3523).

## Design

```
AWS open data (Copernicus GLO-30 COG, 1°×1°) ──seed.mjs dem-tiles──▶ DemTile + DemRaster (256×256, GIST)
Parcel.geometry ─┐
                 ├─ parcelSlopeSql: clip (+margin) → reproject to UTM 35N → ST_Slope (°) → clip to parcel
DemRaster ───────┘        → mean / median / p90, six classes → both orders' bands
                          ▶ GET …/agro/parcels/{id}/slope
```

## Files

| file | role |
|---|---|
| migration `20261218120000_dem_tiles` | `CREATE EXTENSION postgis_raster`; `DemTile`, `DemRaster` |
| `deploy/postgres/required-extensions` | `postgis_raster` added — the restore drill's expectation |
| `src/lib/terrain/dem-tiles.ts` | tile names and URLs, which tiles farms need, load and sync |
| `src/lib/regulatory/slope-bands.ts` | six classes → ДЗЕС percent bands and nitrate-programme degree bands |
| `src/lib/db/geo.ts` | tile insert (GeoTIFF driver for one transaction) and the slope read |
| `src/app-layer/usecases/parcel-slope.ts` | the per-parcel answer |

## Decisions

- **Reproject before `ST_Slope`.** The tiles are WGS84 arc-seconds; at 43°N a
  pixel is ~31 m tall and ~23 m wide, so slope computed in degrees-space is
  anisotropic. The clip is transformed to UTM 35N (~26 m square pixels)
  first, with a 0.001° margin so edge pixels have neighbours.
- **Six classes, two schemes, one measurement.** ДЗЕС speaks percent (5%,
  10%), the nitrate programme degrees (3°, 6°, 12°); 5% = 2.862° and 10% =
  5.711° fall between, so the split points are all five thresholds.
- **Terrain facts only.** Which strip width or nitrogen rule a slope triggers
  needs the zone answer, the water answer and the slope together; that is the
  compliance step, not this read.
- **Honesty rules.** No tile under the parcel (or a tile only half loaded) is
  `unknown: no-elevation`, never flat. Under 12 pixels is `lowConfidence`.
  GLO-30 is a SURFACE model: tree lines and buildings read as terrain.
- **GeoTIFF reading is enabled per transaction** (`SET LOCAL
  postgis.gdal_enabled_drivers = 'GTiff'`); PostGIS ships every GDAL driver
  disabled, which stays the default for everything else.
- **Tiles only under fields.** Production's seven parcels need one tile
  (N43_E024: 225 pieces, 52 MB, 1.2 s to load). Open sea answers 404 and is
  recorded `absent` so it is not fetched again. New fields elsewhere need the
  command run again — a scheduled sync is a follow-up.
- **Attribution** rides every answer: «© DLR e.V. 2010-2014 and © Airbus
  Defence and Space GmbH 2014-2018, provided under COPERNICUS by the European
  Union and ESA».

## On the map (owner, 2026-12-18)

The slope's number moved out of «Какво важи» and onto the map, INSIDE the
field, with the rest behind an «i»: the parcel screen's map on the phone, and
the open parcel on the web farm map (the sheet carries the «i»; the label on
the map opens the same details).

- **Where the label goes is the server's answer** (`labelPoint`): the centre of
  `ST_MaximumInscribedCircle`, worked out in UTM 35N — the pole of
  inaccessibility. A centroid is outside an L- or crescent-shaped field; the
  integration test carries an L whose centroid is outside as the control. In
  the shared read so both clients put it in the same place.
- **Nothing is drawn for an unknown slope.** A pending tile says so in the
  sheet/«i», never as a label reading 0%.
- The function takes the geometry ONLY: the PostGIS docs page for a newer
  overload with a tolerance misled the first draft into `(geometry, float8)`,
  which this PostGIS (3.6) does not have.

