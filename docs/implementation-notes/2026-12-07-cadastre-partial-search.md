# 2026-12-07 — partial-number search, ФБ search, and a field's имоти

**Issue:** #3424 (phone half: agrent-ios#743).

## What was wrong

The phone orthophoto map's search "still did not work" (owner, 2026-12-07).
Measured:

- **No search had ever reached the КАИС index from a phone.**
  `CadastreLookupSettlement` held one settlement (12557, a 2026-12-03 test).
  The cadastre-lookup queue had run 4 jobs in its life.
- **The search that failed was a ФБ number.** The phone rewrote `20688-1365`
  to `20688.1365` (#731's dash folding), which is a cadastral number one part
  short. Nothing searched ФБ by number at all; `/ortho/blocks` is by bbox only.
- **The farm's numbered parcels are whole fields, not имоти.** Spatially,
  against the КАИС index: `20688.13` is all 118 имоти of масив 13, `20688.80`
  all 107 of масив 80, `15655-3` all 4 of масив 19, and `15655-19` parts of six
  масиви. Each stores `ekatte` and `cadastralId` NULL. So "the full number" the
  owner asked to see does not exist for them.

## Owner rulings (2026-12-07)

1. Keep the field's name; tapping it lists the cadastre **имоти inside**.
2. A partial cadastral number searches **starts-with, any settlement**, the
   text beginning with the 5-digit ЕКАТТЕ; first 50.
3. "Block" means **ФБ**, also starts-with.

## Design

| route | reads |
|---|---|
| `GET /cadastre/parcels/search?q=` | `CadastreLookupParcel` by `ekatte` + `startsWith`, through `resolveSettlementIndexes` |
| `GET /ortho/blocks/search?q=` | МЗХ WFS, FES `PropertyIsLike` on `PHBIDENT`, newest answering layer |
| `GET /locations/{id}/parcels/{parcelId}/cadastre` | PostGIS: the field ∩ the settlement's indexed имоти |

## Files

| file | role |
|---|---|
| `src/lib/cadastre/search-prefix.ts` | the two prefix parsers, the cap, numeric part-by-part order |
| `src/app-layer/usecases/cadastre-search.ts` | prefix search, field имоти, `fieldSettlement` |
| `src/app-layer/usecases/ortho-imagery.ts` | `searchOrthoBlocks` |
| `src/lib/geo/ortho-source.ts` | `buildOrthoBlockSearchUrl` |
| `src/lib/db/geo.ts` | `fieldParcelKeySql`, `fieldCadastreParcelsSql` |
| `src/lib/dto/cadastre-search.dto.ts` | the two cadastre responses |
| three `route.ts` + three OpenAPI paths | the surface |

## Decisions

- **The separator decides the numbering, and is never rewritten.** A ФБ keeps
  its dash and a cadastral number its dots; each parser refuses the other's.
- **Inside = half of the ИМОТ's own area**, not of the field's. A field is a
  whole масив or more, so no one имот is a large share of it, while a
  neighbour's имот grazing the edge is a tiny share of itself.
- **The settlement may come from the parcel's NAME**, last, because in
  production that is the only thing naming it. A wrong guess costs an empty
  list; the outline intersection decides what is inside.
- **ФБ search stops at the newest layer that answers**, even with nothing, as
  the bbox read does: an older layer is a different numbering.
- **A ФБ answer is cached for an hour** (the Ministry takes 6–12 s, measured);
  a failure is never cached.
- **Invalid input is a 200 with `invalid: true`**, as the lookup answers an
  invalid id: a half-typed number is not a client error.
- **Order is numeric, part by part.** Ids are fetched whole, sorted, then the
  first 50 read with outlines, so the cut takes the first fifty a farmer would
  read rather than the first the table held.
