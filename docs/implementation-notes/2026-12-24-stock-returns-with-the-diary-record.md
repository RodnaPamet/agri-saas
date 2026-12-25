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
HARVEST_IN  +500 kg       →  HARVEST_IN −(what is on hand)  harvest-rev:<id>  (or the delete is refused)
YieldRecord minted by it  →  soft-deleted
```

and writes one `STOCK_RETURNED` audit row, if anything moved.

### What is locked, in this order

```
operation lines → their tasks → journal entries → stock lock → audit lock
```

The last two are farm-wide and held to the end of the transaction. Rows first,
because a line being marked at this moment must finish before its entry is
looked for. Stock before audit, because a mark used to take them the other way
round and then a delete and a mark on two unrelated tasks waited for each other
until both failed.

An entry is found by its line OR by the treatment's handle. A line completed in
Задачи has a group id of its own, so the handle alone missed the one kind of
entry that had moved stock.

## Files

| File | Role |
|---|---|
| `prisma/migrations/20261224120000_log_entry_delete_keeps_the_ledger/` | drops two keys, corrects the third |
| `prisma/schema/{inventory,journal,grain}.prisma` | the relation fields to match |
| `src/app-layer/usecases/stock-consumption.ts` | the reversal, and the only way to delete an entry safely |
| `src/app-layer/usecases/{journal,diary-treatment,farm-activity-correction}.ts` | the four delete paths that call it |
| `src/app-layer/usecases/inventory.ts` | a line marked again after its entry was deleted deducts again |
| `src/app-layer/repositories/InventoryRepository.ts` | traceability nets a movement with its reversal, and leaves archived lots out |
| `src/lib/inventory/stock-ledger.ts` | `lockStockLedger`, and the lock order |
| `src/app-layer/usecases/field-operation.ts` | a mark takes the stock lock before its audit row |
| `deploy/rollback/20261224120000_log_entry_delete_keeps_the_ledger.down.sql` | puts both keys back, for an image rollback |
| `tests/guards/log-entry-delete-returns-stock.test.ts` | a new delete path must call it |

## Decisions

- **The relation fields are gone from the Prisma schema**, not kept with a
  comment. Prisma has no way to declare a relation without its key, so a kept
  field would put the key back in the next generated migration. The two
  traceability reads that walked the relation are SQL joins now.
- **A reversal keeps the original's type.** The cost rollups count CONSUMPTION
  only. An ADJUSTMENT would return the litres and leave the cost on the crop.
- **A movement with no price comes back with no price**, not with 0.
- **A harvest goes whole or not at all** (changed 2026-12-25). Its lot is emptied
  and archived and its code freed, so the harvest can be typed again under the
  same code. A trace leaves it out; its genealogy rows stay. A harvest whose lot
  gave something out, a correction downwards included, or (for an item the count covers, which harvested produce
  is not) that the farm counted since, is refused: 409
  `JOURNAL_HARVEST_HAS_LOT`. This first took back what was left and kept the lot,
  which broke the trace of the grain that had gone
  (`2026-12-24-trace-correctness.md`, "Merged with main's stock work").
- **An image rollback needs the rollback script.** The previous image does not
  return stock. It relied on the keys to refuse the delete, and on the new
  schema that delete succeeds and loses the stock without an error.
- **The yield goes with the entry.** This reverses a decision of 2026-07-26,
  which kept the tonnage as an unlinked record.
- **A reason on the ledger is a code**, because the row can never be edited and
  the page has two languages.
- **Bulk is bounded, not solved.** One append per movement: 300 take 3.2 s,
  1,000 take 13 s, 3,000 take 59 s. The bulk paths have 60 s. A treatment
  larger than that is refused whole until the ledger has a batched append.
