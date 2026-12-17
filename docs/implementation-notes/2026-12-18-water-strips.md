# 2026-12-18 — Surface water and the no-fertiliser strips

Roadmap step 2 (#3521), after the nitrate zones (#3525). Owner rulings
2026-12-18: the cadastre's water parcels first, then OpenStreetMap; ponds,
fish ponds, ravines, water facilities and marsh all count.

## Design

```
CadastreLookupParcel (nusetype ∈ KKKR_WATER_CODES) ─┐
OsmWaterFeature (current OsmWaterLoad)  ────────────┼─ waterStripsSql ─▶ GET …/agro/parcels/{id}/water-strips
Parcel.geometry ────────────────────────────────────┘     nearest water ≤50 m, parcel area within 5/10/50 m
```

The cadastre side is read from the existing cadastre index at query time,
never copied, so it stays as fresh as the index. OSM is loaded by an operator
(`seed.mjs osm-water --file <Geofabrik zip>`).

## Files

| file | role |
|---|---|
| `src/lib/regulatory/surface-water.ts` | which КККР codes and OSM classes count, one kind vocabulary |
| `src/lib/regulatory/osm-water-load.ts` | reads the two water layers out of the extract, capped; batch load and swap |
| `src/lib/db/geo.ts` | the batch insert and the strip measurement |
| `src/app-layer/usecases/water-strips.ts` | the per-parcel answer and what each source looked at |
| `prisma/schema/agriculture.prisma` + migration | `OsmWaterLoad`, `OsmWaterFeature` |

## Decisions

- **Which strip applies is NOT decided here.** ДЗЕС 4 sets it by slope (5 m
  up to 5%, 10 m up to 10%, 50 m beyond) and the nitrate programme by degrees.
  Slope is the next step; until then the answer carries all three areas and
  `widthPending: 'slope'`, never a guessed width.
- **Each source says whether it looked.** The cadastre covers only indexed
  settlements, and only the parcel's own — water just over a settlement line
  is missed there, which is one reason OSM is the second source. "No water
  found" and "nothing checked" must not read alike.
- **The КККР codes were read from the archives**, not guessed: the index keeps
  only the code, so the six production archives were opened for their labels.
  3110 lake, 3120 swamp, 3180 reserve basin and 3220 spring were added under
  the same cautious ruling as the ones asked about.
- **OSM classes left out:** `dock`, `glacier`, `wetland_wet_meadow` (grassland
  that floods in season, not water).
- **The extract is ~1 GB unpacked; only the water layers are inflated**, each
  under a per-entry cap. Measured on the real file: 55,366 features in 8 s,
  database peak 116 MB. The loader holds the zip in memory (1.2 GB RSS for the
  full extract), so production gets a zip of just the two layers.
- **ODbL:** a response with OSM rows sets `osmAttribution`; the surface shows
  «© OpenStreetMap contributors».
