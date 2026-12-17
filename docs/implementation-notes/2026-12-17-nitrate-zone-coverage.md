# 2026-12-17 — Nitrate zone coverage per parcel

#3525, epic #3521. Owner: "go ahead and build the parcel zone coverage", after
an outside review whose design was adopted with changes.

## Design

```
МОСВ zip ──seed.mjs nitrate-zones──▶ NitrateZoneDesignation (1 current)
                                       └─ NitrateZonePart × 13,384 (subdivided, GIST)
Parcel.geometry ─┐
                 ├─ nitrateZoneCoverageSql ─▶ classifyCoverage ─▶ GET …/agro/parcels/{id}/nitrate-zone
current parts ───┘                                   (inside | outside | partial | unknown)
Parcel.nvzDeclaredInZone ◀── PUT …/nitrate-zone  (the farmer's statement, shown only for unknown)
```

Computed once, on the server; web and phone render it.

## Files

| file | role |
|---|---|
| `prisma/schema/agriculture.prisma` + migration | the two global zone tables, two `Parcel` columns for the statement |
| `src/lib/regulatory/nitrate-zone-load.ts` | reads the zip (capped inflate, cp1251 names, refuses an unknown `.prj`) and loads polygon by polygon |
| `src/lib/regulatory/nitrate-zone-coverage.ts` | the four answers and the sliver tolerance, pure |
| `src/lib/db/geo.ts` | the insert and coverage SQL |
| `src/app-layer/usecases/nitrate-zone-coverage.ts` | read and statement usecases |
| `src/app/api/t/[tenantSlug]/agro/parcels/[parcelId]/nitrate-zone/route.ts` | GET and PUT |
| `scripts/seed.ts` | the `nitrate-zones --file` subcommand |

## Decisions

- **The boundary is loaded, never fetched.** A server that re-downloaded it
  would change every farm's answer without anybody looking.
- **One polygon per statement, `ST_MakeValid(g, 'method=structure')`.**
  Repairing a whole zone in one statement was OOM-killed on the test database.
  Per polygon, the default `linework` repair still peaked at 635 MB on the
  largest polygon (351k points, 1,820 holes); `structure` peaked at 205 MB,
  the cost of merely parsing it, and is the right meaning for an area. The
  full load measured 23 s and 314 MB peak in a container capped at 900 MB.
- **The new boundary becomes current only after it is fully written**, under a
  temporary `orderRef`, so a load that dies leaves the old one answering.
- **Validity comes from the order, not the file.** The file's attributes say
  2010–2014 beside 2024 geometry.
- **Sliver tolerance: under 100 m² AND under 1% of the parcel.** Both, so a
  big field cannot hide a 3-dekar corner and a garden cannot hide half itself.
- **`unknown` reports the missing outline before missing zone data** — the
  outline is what a farmer can fix.
- **The statement never overrides the map.** It is stored and returned beside
  the computed answer; a client shows it only for `unknown`.
- **Piece geometry is nullable in the schema** only because a required
  `Unsupported` column removes `create` from the model's client and breaks the
  typing of every `$allModels` extension.

## Checked against the real file

Areas match the file's own attributes within 0.2%; the northern edge sits on
the Danube within ~100 m at Лом, Свищов, Русе, Тутракан and Силистра. A
coverage read takes ~6 ms through the GIST index.
