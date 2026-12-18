# 2026-12-18 — The СЕУ upload pack (step 7a)

Roadmap step 7 (#3521), target 1 of #3540. Owner rulings 2026-12-18: the
first export is for uploading back into ДФЗ's СЕУ; no navigation terminals
yet, so the terminal pack waits.

## The format is СЕУ's own, read from a real export

The owner supplied a real СЕУ export (`gps.shp/.shx/.dbf/.prj/.cpg`; its
structure is on #3540, its geometry and values are not in this repo):
Polygon, WGS84 lon/lat (NOT UTM 35N, which #3540 first assumed), dBASE III
with language driver 0, UTF-8 text with a `.cpg`, one record per масив and
20 fields (`gid`, `name`, `virtual_ar`, …, `allowabl_1`, `block`).

`writePolygonShapefile` reproduces that `.dbf` header BYTE FOR BYTE (all 20
field descriptors, header 673 B, record 1,480 B — compared against the real
file, the date bytes aside).

## Design

```
GET …/agro/exports/seu/preview?locationId=   → { parcels, records, rejected[] }
GET …/agro/exports/seu?locationId=           → agrent-seu-YYYYMMDD.zip
   seuExportPartsSql: per parcel ST_IsValid/Reason, ST_Dump into parts,
   ST_NPoints, ST_ForcePolygonCW (ESRI: outer clockwise), area in decares
   → refuse invalid / >5,000 points (ДФЗ's rules) → write → zip + README
```

## Decisions

- **Checked, never repaired.** A parcel ДФЗ would refuse is left out and
  named in the README and the preview with the reason. Repairing would
  change the declared area.
- **One record per polygon part.** СЕУ splits a multipolygon itself; doing it
  first means the farmer sees what will arrive.
- **Only what we know is filled**: name, label, ЕКАТТЕ (`fieldSettlement`),
  масив (from the cadastral id or a name like «20688.80» / «15655-19»), area
  in decares from the outline. Every other column is kept, empty, so the
  file has СЕУ's shape; what СЕУ actually reads on import is still unproven.
- **Latin file names, no dots but the extension** (ДФЗ's guide).
- **Web only**, from the block's «Управление на парцелите» menu; the API also
  takes no `locationId` for a whole farm.
