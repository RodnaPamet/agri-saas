# 2026-12-24: The warehouse follows the record

## Design

A use of a product was posted to the stock ledger in one place only: when a task
line was completed. Un-marking gave it back; a correction, a deleted task and a
diary treatment did nothing, so the lot and the cost stopped matching the record.

`syncInputConsumption` (`usecases/stock-use-sync.ts`) replaces those cases with
one rule. Given operation lines, it reads what they say and what is open on the
ledger for them, and posts the difference:

```
line DONE, product P, 20 L, 12 March      open uses: none        →  −20 L
the dose is corrected, now 10 L           open uses: −20 L       →  +20 L, −10 L
the title is corrected                    open uses: −10 L       →  nothing
un-marked, or its task deleted            open uses: −10 L       →  +10 L
```

A correction gives the whole old use back and posts the whole new one. The
ledger is append-only, and a use's cost belongs to its own lot, day and price.

### When a use is posted

`Tenant.stockUseFrom` is the day of the farm's opening count.

| | no first day | work before it | work from it on |
|---|---|---|---|
| task completed in Задачи | posted | not posted | posted |
| diary record | not posted | not posted | posted |

Nothing sets the day yet (#3889), so a diary record behaves as before.

These gates decide whether a use starts to be counted. One that is already on the
ledger is kept in step whatever the settings say today.

### Which lots

`chooseLots` takes what was in the store on the day of use, earliest expiry
first, then the oldest delivery, over as many lots as it needs. After that, what
arrived later. What nothing covers goes on the last lot chosen, which goes below
zero: the work was done, and the missing delivery is what has to be typed.

### When nothing is posted

`OperationParcel.stockNote` holds the reason. `settleWaitingUses` runs when a
delivery is typed and posts the uses that waited for that product.

### A refusal by the ledger does not lose the farmer's record

In the diary the sync runs behind a savepoint. If it fails, the record is saved,
the line is noted `FAILED`, and the next change to it repairs the ledger.

## Files

| File | Role |
|---|---|
| `src/app-layer/usecases/stock-use-sync.ts` | the rule, and the waiting uses |
| `src/app-layer/usecases/stock-use-read.ts` | what a record took, for the record's own page |
| `src/lib/inventory/choose-lots.ts` | which lots, pure |
| `src/lib/inventory/stock-ledger.ts` | one append for many movements |
| `src/app-layer/usecases/stock-consumption.ts` | `movementsOfUse`: the uses of a set of lines, and which are taken back |
| `src/app-layer/usecases/{inventory,field-operation,diary-treatment,task,stock-receipt}.ts` | the callers |
| `prisma/migrations/20261224130000_stock_use_from_and_line_note/` | the first day and the note |
| `src/app/t/[tenantSlug]/(app)/journal/[id]/RecordStockLines.tsx` | «Склад» on the web |

## Decisions

- **One place works out the difference.** No caller computes a delta. Five
  callers that each knew their own case is how the ledger drifted.
- **No `CostEntry` for a use.** A use is a valued CONSUMPTION and a purchase is a
  payment. The two are never added together.
- **A lot without a price gives a use without a cost**, not a cost of 0.
- **A deleted task is flagged inside its transaction** (`flagTasksDeleted`). The
  soft-delete extension writes outside it, and waited for ever on rows the same
  transaction had locked (#3911).
- **Reversals are read by key, as a second query.** As an `EXISTS` beside each
  movement, the planner compared all with all right after a large write: 20 s for
  5,000 parcels, 0.2 s now.

## Known gap

A record moved from before the first day to after it is taken off, though its
amount was already missing from the opening count. #3889 decides what a change to
a record from before the count should do.
