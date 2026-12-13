# 2026-12-13 — Harvest provenance bounded by the field's previous harvest

**Commit:** see the pull request for #3504 (`fix(inventory): a harvest derives only from its own season's inputs`)

## Design

`recordHarvestLot` links every input lot consumed on the harvested field as a
DERIVATION parent of the new harvest lot. The read behind it,
`InventoryRepository.findInputLotsConsumedOnParcel`, had no time window, so
every input a field ever received became a parent of every later harvest there:
season 1's seed was an ancestor of season 2's grain, and a recall walked across
years.

Owner decision (2026-12-13): **since the field's last harvest.** A harvest at
instant H from parcel F derives from the CONSUMPTION lots on F whose time t
satisfies `P < t <= H`, where P is the instant of the newest earlier harvest from
F. No earlier harvest: everything up to H.

```
          season 1                          season 2
  ──●────────●──────────■──────────●──────────●──────────■──────●──▶
   in1      in2        H1 (P)     in3        in4        H2      in5
                       ↑ in2 at exactly P is H1's       ↑ in5 after H2: not H2's
  H1 ← {in1, in2}           H2 ← {in3, in4}
```

Two queries for the whole harvest, never one per lot:

1. the previous harvest — `findFirst` over this tenant's HARVEST_IN movements
   from F whose entry occurred strictly before H, this harvest's own entry
   excluded, newest first;
2. the window — the distinct lots consumed on F (through the entry's operation
   line, as before) with `P < occurredAt <= H`, newest first, read one past the
   cap of 500.

A read past the cap is reported, not swallowed: `recordHarvestLot` logs a
warning, records `derivationTruncated` in the `HARVEST_LOT_CREATED` audit row's
`after`, and returns it on `HarvestLotResult`. The cap value is unchanged.

## Files

| File | Role |
| --- | --- |
| `src/app-layer/repositories/InventoryRepository.ts` | The window: previous-harvest lookup, bounded consumption read, `HARVEST_DERIVATION_PARENT_CAP` |
| `src/app-layer/usecases/inventory.ts` | `HarvestLotInput.harvestedAt` (required); passes the window inputs; reports a cut |
| `src/app-layer/usecases/journal.ts` | Threads the HARVEST entry's own `occurredAt` into `recordHarvestLot` |
| `tests/integration/harvest-provenance-season-window.test.ts` | Two seasons, same-instant boundary, a second field, another farm — real Postgres, product write paths |
| `tests/unit/inventory-harvest-window-query.test.ts` | Query count, window shape, deterministic order, one-past-the-cap |
| `tests/guardrails/schema-index-coverage.test.ts` | Reason text for the inventory index entry updated to the new reads |
| `docs/reasoning/ROADMAP.md` | The over-match finding marked fixed from the next harvest on |

## Decisions

- **The journal entries' `occurredAt`, not `StockTransaction.occurredAt`.**
  A season is when the work HAPPENED. Neither the spray path
  (`recordInputApplication`) nor the harvest path passes an `occurredAt` to the
  ledger, so a stock movement's time is the moment it was posted. A harvest typed
  in December for an August cut would, by posting time, claim October's sprays
  for the crop already in the barn, and the next harvest would lose them. Every
  row the window reads has an entry by construction: consumptions are matched to
  the field through their entry, and a harvest's `logEntryId` is required. The
  trade-off: an entry's `occurredAt` is editable, so a later correction moves the
  boundary for the NEXT harvest; links already written do not move (they are
  append-only).
- **`harvestedAt` is required and threaded from the caller**, not defaulted to
  now. A default would be exactly the posting-time error above, and the only
  caller (`journal.createLogEntry`) holds the entry it just wrote.
- **Boundary.** The previous harvest is strictly earlier than H, so two lots
  recorded from one cut at the same instant share their parents rather than the
  second getting none. A consumption at the same instant as H is H's; one at
  exactly P is the previous harvest's (it was inside that harvest's `<= P`).
- **"From this field" for a harvest is either the lot's
  `attributesJson.harvestedFromParcelId` or the entry's operation line on F.**
  The brief asked for the indexed `logEntry.operationParcel.parcelId` path
  alone. The code contradicts its premise: `journal.createLogEntry` copies
  `operationParcelId` from the request, the harvest payload's `parcelId` goes
  only to the lot's `attributesJson`, and neither the web journal modal nor the
  integration fixtures set an operation line on a harvest. With that arm alone
  no previous harvest is ever found and the window stays unbounded — measured:
  removing the JSON arm turns the integration test red, harvest 2 taking season 1's
  inputs again.
  The JSON arm filters the joined lot of rows the `(tenantId, type, occurredAt)`
  index has already narrowed to one farm's HARVEST_IN movements — one per
  harvest — so it is not a scan of the lot table.
- **A harvest recorded with the INVENTORY module off bounds nothing.** It minted
  no lot and no HARVEST_IN, and the field it came from is recorded nowhere else.
  The next harvest's window then reaches back to the one before it. Stated rather
  than guessed around.
- **No backfill.** `LotLink` is append-only by trigger (`IMMUTABLE_LOT_GENEALOGY`)
  and is the provenance record; rewriting it would falsify what was recorded at
  the time. The fix applies to harvests recorded from now on; genealogies written
  before keep the over-match, and a reader of an older harvest's parents should
  not present them as season-bounded.
- **Order and cap.** `distinct` makes Prisma send the read without a `LIMIT` and
  apply `take` in memory, so the window itself is now what bounds the rows
  fetched; `take: 501` counts distinct LOTS. The order (`entry.occurredAt desc,
  id desc`) keeps the lots consumed closest to the harvest when a cut happens.
- **No response change.** `HarvestLotResult` is internal (the journal discards
  it); the journal and inventory responses and the OpenAPI document are
  unchanged.
