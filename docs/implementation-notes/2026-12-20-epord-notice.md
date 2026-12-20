# 2026-12-20 — ЕПОРД beekeepers' notice, prepared (#3620)

## Design

ЕПОРД (БАБХ, epord.bfsa.bg) takes a planned plant-protection treatment and
emails and texts every beekeeper within 3 km of it. Owner 2026-12-19/20:
Agrent PREPARES the notice and the farmer submits it in ЕПОРД themselves —
no ЕПОРД password is kept and nothing is posted there.

ЕПОРД's form (БАБХ «Ръководство за потребителите» v1.0, and the platform's
own Angular form: `start_date`, `end_date`, `area`, `crop`, `product{n}`,
`dose{n}`) names ONE block — the ФБ from СИЗП chosen on its map. So the
server splits the chosen parcels by the МЗХ blocks under them:

```
parcels (tenant tx) → fetchOrthoBlocks per parcel box (no tx) → ST_Intersection per (parcel, ФБ) (tenant tx)
      → epordBlocks: one card per ФБ, areas in дка, slivers dropped
```

`POST …/epord-notices/preview` returns the cards and ЕПОРД's window (15 days
to 72 hours ahead); `POST …/epord-notices` keeps them as a snapshot; `PATCH
…/blocks/{blockId}` is the farmer's «Подадено в ЕПОРД».

## Files

| File | Role |
|---|---|
| `src/lib/regulatory/epord-notice.ts` | ЕПОРД's rules (window, whole hours, ≤24 h) and the per-ФБ grouping — pure |
| `src/lib/db/geo.ts` | `epordParcelsSql`, `epordPiecesSql` — the only `ST_*` |
| `src/app-layer/usecases/epord-notices.ts` | preview, create, list, get, mark, delete |
| `src/app/api/t/[tenantSlug]/agro/epord-notices/**` | the routes |
| `prisma/schema/agriculture.prisma`, migration `20261220120000_epord_notice` | `EpordNotice`, Class-A RLS |

## Decisions

- **A snapshot, not a join.** A notice says what was announced; a parcel
  redrawn or a ФБ renumbered afterwards must not change it. So `blocks` is
  JSON with each card's area, crops and parcels as computed.
- **The МЗХ fetch runs between two transactions.** An outbound call inside
  one would hold a pool connection for as long as МЗХ takes.
- **A failed МЗХ read is `blocksUnavailable`, not "no block".** Empty blocks
  from a dead upstream and from parcels genuinely outside every ФБ are
  different answers to the farmer; create refuses them with different codes.
- **Slivers are dropped**: an overlap under 2 % of the parcel, or under
  ЕПОРД's 0.1 дка, is two outlines disagreeing at an edge.
- **24 hours, not 48.** ЕПОРД's code clamps an end to 48 h after the start,
  but its manual says «не повече от 24 часа»; the stricter reading is kept so
  a prepared notice is one ЕПОРД accepts under both.
- **A start more than 15 days out is kept**, with `window.opensAt` for when it
  can be submitted; one within 72 hours is refused (`EPORD_TOO_LATE`), because
  ЕПОРД would refuse it.
