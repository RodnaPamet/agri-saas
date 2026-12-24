# 2026-12-24: Stock comes back when its diary record is deleted

## Design

A `LogEntry` that had moved stock could not be deleted by any route. Three
foreign keys pointed at it and none could survive the delete:

- `StockTransaction`: composite `ON DELETE SET NULL` over
  `(logEntryId, tenantId)`. It is an UPDATE, which the append-only trigger
  refuses, and it would null the NOT NULL `tenantId`.
- `LotLink`: `RESTRICT`, on a table whose rows can never be removed.
- `YieldRecord`: the same composite `SET NULL`, refused by `tenantId`.

Only a line completed in Задачи consumes stock, so few farms met it.

The first two keys are dropped; the column and its index stay. A movement goes
on naming an entry that may be gone: it is history, not a pointer. `YieldRecord`
keeps its key, now `ON DELETE SET NULL ("logEntryId")`.

With no key, the code is what keeps the ledger right. `undoEntryEffects`
(`usecases/stock-consumption.ts`) runs in the deleting transaction, before the
entry goes:

```
CONSUMPTION −20 L, 50 €   →  CONSUMPTION +20 L, −50 €   spray-rev:<id>
HARVEST_IN  +500 kg       →  HARVEST_IN −(what is on hand)  harvest-rev:<id>
YieldRecord minted by it  →  soft-deleted
```

and writes one `STOCK_RETURNED` audit row, if anything moved.

## Files

| File | Role |
|---|---|
| `prisma/migrations/20261224090000_log_entry_delete_keeps_the_ledger/` | drops two keys, corrects the third |
| `prisma/schema/{inventory,journal,grain}.prisma` | the relation fields to match |
| `src/app-layer/usecases/stock-consumption.ts` | the reversal, and the only way to delete an entry safely |
| `src/app-layer/usecases/{journal,diary-treatment,farm-activity-correction}.ts` | the four delete paths that call it |
| `src/app-layer/usecases/inventory.ts` | a line marked again after its entry was deleted deducts again |
| `src/app-layer/repositories/InventoryRepository.ts` | traceability nets a movement with its reversal |
| `src/lib/inventory/stock-ledger.ts` | `lockStockLedger`, for a quantity that depends on a balance |
| `tests/guards/log-entry-delete-returns-stock.test.ts` | a new delete path must call it |

## Decisions

- **The relation fields are gone from the Prisma schema**, not kept with a
  comment. Prisma has no way to declare a relation without its key, so a kept
  field would put the key back in the next generated migration. The two
  traceability reads that walked the relation are SQL joins now.
- **A reversal keeps the original's type.** The cost rollups count CONSUMPTION
  only. An ADJUSTMENT would return the litres and leave the cost on the crop.
- **A movement with no price comes back with no price**, not with 0.
- **A harvest is taken back only as far as it is still on hand.** What was sold
  left the farm. A lot that nothing else ever moved is archived and its code
  freed, so the harvest can be typed again under the same code.
- **The yield goes with the entry.** This reverses a decision of 2026-07-26,
  which kept the tonnage as an unlinked record.
- **A reason on the ledger is a code**, because the row can never be edited and
  the page has two languages.
- **Bulk is bounded, not solved.** One append per movement: 300 take 3.2 s,
  1,000 take 13 s, 3,000 take 59 s. The bulk paths have 60 s. A treatment
  larger than that is refused whole until the ledger has a batched append.
