# 2026-12-24 — A harvest's lineage stays right when the records are not tidy

**Commit:** `fix(inventory): harvest lineage survives several loads, late work and corrections`

## Design

A harvest lot is linked to the input lots used on its field since the field's
previous harvest (owner decision 2026-12-13, #3504). `LotLink` is what a
food-safety recall reads, and it is append-only. The first version of the rule
was right only when a farm records one harvest a year, on time, and never
corrects anything. This change makes it hold otherwise.

**One harvest is several loads** (owner decision 2026-12-24). Loads of one crop
from one field are one harvest while each is within **30 farm days of the load
before it**, so the season begins at the harvest before the FIRST of them:

```
  2024 harvest      seed        load 1   load 2   load 3
  ──────■────────────●────────────■────────■────────■────▶
        └ P          └──────────── all three link it ──┘
```

The rule is pure and lives in one place, `src/lib/inventory/harvest-season.ts`:

- **Days are farm days** (Europe/Sofia). A harvest picked in a date field is
  stored at 00:00Z, so the spray done that morning used to fall after it. A
  season now ends at the end of the harvest's farm day.
- **A harvest that names no crop** ends a season like any other, when its entry
  is linked to an operation on the field: a farm activity, or an entry the farmer
  linked to one. Within the 30 days it counts as another record of the same
  harvest.
- Only what **happened** counts: a DONE line, a DONE harvest entry of a job that
  is not deleted, a lot that is not withdrawn, a use that was not given back. A reopened or skipped line
  leaves the season with its use.
- A stock movement with no journal entry (journal module off) is matched to its
  field through its dedup key, `spray:<operationParcelId>[:<n>]`.

**Corrections re-read the season** (`src/app-layer/usecases/harvest-lineage.ts`).
Every write that can move a season calls `relinkFieldHarvests` in its own
transaction: a use posted or given back, whatever caused it, an entry re-dated or
deleted, a harvest recorded, corrected, withdrawn or deleted. It appends the links that are
missing. A link that no longer belongs cannot be removed, so it is named in the
lot's `attributesJson.derivationWindow` marker (version 2) and the trace says
so. Each trace step carries `seasonState`:

| State | Meaning |
| --- | --- |
| `BOUNDED` | An input of the harvest's own season |
| `NO_EARLIER_HARVEST` | The field has no earlier harvest on record, so the link may be from any season before |
| `OUTSIDE_SEASON` | Linked before a correction; the season no longer holds it |
| `CHOSEN` | A person named this source |
| `NOT_BOUNDED` | Recorded before the season rule existed |

`seasonBounded` keeps its type for older clients. It is now `false` for
`OUTSIDE_SEASON` too.

**Withdrawing a harvest.** A harvest recorded by mistake could not be undone
once part of it was gone, and it went on ending the season of the real one. `POST …/inventory/lots/{lotId}/withdraw` writes the remaining stock off
(ADJUSTMENT), stamps `InventoryLot.withdrawnAt`, and re-reads the field's
later harvests. Nothing is deleted.

**Cuts are said.** The trace reads distinct (lot, field) pairs, up to 5,000, and
reports `fieldsTruncated`. A harvest whose season held more than 500 input lots
makes the upstream direction `TRUNCATED` with the reason `DERIVATION`.

**Lock order.** Every write here takes the operation line, then the journal
entry, then the farm's stock lock, then writes its audit rows: the one order on
`lockStockLedger`. A date moved on an entry that is neither a harvest nor an
application takes no stock lock.

**The phone's clock is a claim.** A mark made with no signal sends when «Done»
was pressed. The usecase holds that between the job's creation and now; outside
them it is now, and the `OPERATION_PARCEL_MARKED` audit row keeps both the claim
and the date used.

## Files

| File | Role |
| --- | --- |
| `src/lib/inventory/harvest-season.ts` | The season rule and the marker, pure |
| `src/app-layer/usecases/harvest-lineage.ts` | Finds a harvest's parents; re-reads a field's harvests after a change |
| `src/lib/inventory/stock-ledger.ts` | `appendLotLinks`: the links a re-read adds |
| `src/app-layer/repositories/InventoryRepository.ts` | The bounded field reads (raw SQL, tenant first) |
| `src/app-layer/usecases/inventory.ts` | Harvest lot, withdraw, trace states and cuts |
| `src/app-layer/usecases/journal.ts`, `journal-write.ts`, `field-operation.ts`, `farm-activity-correction.ts`, `diary-treatment.ts` | Call the re-read; a re-completed line moves its entry's date |
| `src/app-layer/usecases/stock-use-sync.ts`, `stock-consumption.ts` | Re-read where a use moves; what a deletion bears on; which harvests stay |
| `src/lib/inventory/use-keys.ts` | The dedup keys a read nets a use with its reversal by |
| `src/app-layer/jobs/data-lifecycle.ts` | Keeps a deleted task whose stock movement still stands |
| `src/app/api/t/[tenantSlug]/inventory/lots/[lotId]/withdraw/route.ts` | The withdraw route |
| `prisma/migrations/20261225110000_inventory_lot_withdrawn_at/` | One nullable column |
| `InventoryClient.tsx`, `TraceEvidenceClient.tsx`, `JournalEntryModal.tsx`, `journal/[id]/page.tsx`, `OfflineFieldPanel.tsx` | Withdraw, labels, and forms that no longer take figures they drop |

## Decisions

- **When unsure, list the lot.** Work done on a harvest day after that harvest
  counts for both harvests. A field with no earlier harvest links its whole
  history and says so. A recall that lists one lot too many costs a phone call;
  one lot too few is not found.
- **Another crop still ends the season**, however close. Wheat cut and then
  straw taken from the same field days later: the straw lot is linked only to
  what was used after the wheat. Loads of the SAME item are the case the owner
  ruled on; a second product from one crop is not covered.
- **The stock lock is taken before the season is read.** Two harvests of one
  field saved together must see each other. A journal create was in practice
  already serialised by the audit row it writes first, so this did not go wrong
  through the product; the season no longer depends on that.
- **Downstream is never cut by `DERIVATION`.** Walking down from an input finds
  every harvest that HAS the link. A link that was never written cannot be seen
  from below, so the note belongs on the harvest that is short of parents.
- **A deleted task whose movement still stands is kept, soft-deleted, for good.**
  The purge after 90 days removed its lines, and the trace lost the field. Deleting
  a task gives its uses back now, so this is a task deleted before that, or one
  whose harvest is in stock. It is counted in the purge's `stillReferenced`.
- **A re-completed line moves its entry's date and never takes two doses.** The
  use given back when it was reopened is posted again, on the new day. The day was
  the first completion's for ever. Another farm day is an audited UPDATE.
- **An old phone mark keeps its time.** The field panel sends when the operator
  tapped Done. A build that sends nothing behaves as before. A clock that is
  wrong by less than the age of the job cannot be told from a late mark, so it is
  believed; the audit row is where it shows.
- **A withdrawn harvest's entry stays** when part of the harvest had left its lot,
  as the record of the lot: deleting it answers `JOURNAL_HARVEST_WITHDRAWN`. When
  nothing had, the entry may go.
- **A planned harvest cannot create stock** (400 `HARVEST_OUTPUT_NEEDS_DONE`),
  and the form shows the section only for a finished harvest that has no stock
  yet (`2026-12-24-trace-screens.md`).
- **Withdraw needs the ordinary inventory write permission**, as an adjustment
  to zero does, and a reason. It does not touch the journal entry or a yield
  record: the response names the yield record and the screen says to remove it.
- **Markers of version 1 are read as they are** and move to version 2 when their
  field is next re-read. A lot with no marker gains missing links and no marker.

## Risk assessment

- **Links are permanent.** A wrong extra link cannot be removed, only labelled.
  The rule errs that way on purpose. The re-read is idempotent and writes only
  what is missing.
- **More work inside field writes.** Posting work on a field costs one more
  indexed read when the field has no later harvest, which is the usual case. It
  runs under the per-farm stock lock the posting already takes. The re-read is
  bounded to 5,000 harvest lots and logs a warning past that. A write that
  settles the whole farm has a longer limit (see "Repairs after review").
- **A harvest recorded with the inventory module off is not seen.** With no lot
  made, the field in its `harvest.parcelId` is kept nowhere, so it ends no season
  unless its entry is linked to an operation on that field. If the module is
  turned on for the next season, that season's harvest links the inputs of both,
  for good: labelled `NO_EARLIER_HARVEST` when the field has no older harvest on
  record, and `BOUNDED`, wrongly, when it has one. No screen of ours sends that
  field while the module is off; an API client can. Keeping the field on the entry would settle it.
- **Existing links.** No backfill. Count `LotLink` rows on production before the
  release; if any exist, open each harvest's field once (any edit of its entry
  re-reads it).
- **Contract.** `DERIVATION` is a new value of the trace's `reasons`, and
  `seasonState`, `withdrawnAt`, `isHarvest` and `fieldsTruncated` are new fields.
  A client that maps `reasons` to a closed list must treat an unknown one as a
  cut. `POST /journal` refuses a planned harvest with output, which it accepted.

## Rollback plan

The migration adds one nullable column, so the previous image runs against the
migrated schema and needs no inverse script. Redeploying it returns the old
rule. Links written meanwhile stay, and are correct. The old reader accepts only
marker version 1, so it labels version 2 harvests «not season-bounded»: a
weaker statement, not a wrong one. A withdrawn lot reads as an ordinary lot with
no stock, and its harvest ends a season again.

## Merged with main's stock work

This was written before "deleting a record gives its stock back" (#3918), the
opening count, uses that wait for a late delivery, and corrections that move
stock. Both sides had answered some of the same questions. What was kept:

- **One mechanism returns stock, and it is main's.** `undoEntryEffects` answers
  each movement with one more ledger row. The blanket refusal to delete an entry
  that moved stock (`JOURNAL_ENTRY_MOVED_STOCK`, `entry-movements.ts`) is gone.
- **One harvest is still refused**: one whose lot has given something out (used,
  sold, blended, taken off in a correction, or the parent of another lot), or, for an item the stock count
  covers, that the farm has counted since. Harvested produce is never counted, so
  a count does not hold it. Main took back what was left and kept the lot. The stock came out right
  and the trace did not: a recall starts from that lot, and with its entry gone no
  later correction reaches it, and the field's next harvest reaches back past it.
  The codes are the ones the screens already knew, `JOURNAL_HARVEST_HAS_LOT` and
  `JOURNAL_HARVEST_WITHDRAWN`, and the way out is the withdrawal. An untouched
  harvest is deleted with its lot; so is one only corrected upwards, or down and
  back up.
- **The season is re-read where stock moves**, once, in `syncInputConsumption`,
  instead of in each caller. So a delivery typed late, the farm's first count, a
  corrected product, dose or day, and an un-marked line all reach the harvests
  around them. After a deletion the caller re-reads, because it must happen when
  the entry is gone; `log-entry-delete-returns-stock` holds every delete path to
  it.
- **A use given back is no use.** The field reads net each use with its reversal
  by the reversal's own key, so a lot returned to the store names no field and is
  no harvest's input. A link already written stays and reads `OUTSIDE_SEASON`.
- **A withdrawn lot takes no part in stock.** No use is drawn from it, no count
  lands on it, and a use given back to it is balanced at once (`LOT_WITHDRAWN` in
  the lot's history) instead of refilling it. A receipt or an adjustment that
  landed before the withdrawal and is only sent again gets its first answer.
- **The lock order is main's**, audit last. The first version here took the audit
  lock before the stock lock. That closed one deadlock and opened a commoner one:
  most writes change a row and then audit it (a lot's price, an account being
  erased), so a stock write holding the audit lock while it waits for that row is
  a cycle. Now nothing waits for a row or for the stock while it holds the audit
  lock. `harvest-lineage-corrections.test.ts` holds both cases.
- **`StockTransaction` and `LotLink` have no relation to `LogEntry` any more**, so
  the reads that walked it are joins on the id.
- **The migration** is numbered after main's newest.

## Repairs after review (2026-12-25)

- **One write can settle the whole farm.** A late delivery or the first count
  posts the use of every field that was waiting, and re-reads each field's
  harvests. That read was made field by field inside a five-second transaction,
  so on a farm of 300 fields neither could be saved. `listFieldHarvests` and
  `listFieldConsumptions` now take all the fields at once, each field with its own
  cap, and the markers of all the lots go in one statement. The four writes that
  can do this (delivery, first count, receipt, new lot) have the 60 seconds the
  bulk deletions have. Measured: 300 fields with two later loads each take about
  a second, 500 fields with six take 4.6.
- **The two field reads are shaped for a farm with no table statistics.** For
  rows typed today Postgres has none, and a `tenantId` on both sides of a join
  makes every index look equally good: one plan took 57 seconds. So they start
  from the farm's movements, look the rest up by primary key one row at a time,
  and leave out reversals by a list. Do not turn them back into plain joins
  without timing them on a freshly written farm.
- **The re-read reaches 5,000 harvest lots, not 500.** Two loads a field and 300
  fields passed 500, and the harvests past it kept no link.
- **A deleted harvest job ends no season.** A deleted task keeps its lines, and a
  finished harvest line with no stock of its own went on ending the field's
  season, so the next harvest was cut off from its inputs. The read leaves out
  lines of deleted tasks, and deleting one re-reads its fields.
- **A correction downwards is grain that left.** Farms record a sale by lowering
  the lot. Deleting that harvest archived the lot and took the sold grain out of
  every trace. It is refused now (`JOURNAL_HARVEST_HAS_LOT`), and withdrawing is
  the way out. What counts is how far the lot was corrected below the highest it
  had been corrected to: +400 then -300 is refused, -80 then +80 is not. A
  correction for moisture reads the same as a sale and is refused too: the ledger
  cannot tell them apart, and keeping a lot is the safe mistake. The balances a
  withdrawal and a count write are not corrections of a person and do not count.
- **Risk.** The harvests that can be deleted are fewer; no stored row changes.
  There is no migration, so redeploying the previous image is the rollback, and
  links written meanwhile are correct under it.
