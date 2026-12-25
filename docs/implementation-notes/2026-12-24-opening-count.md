# «Преброяване»: the count that turns the deduction on (#3889)

A diary record deducts from the store only on a farm that has counted its stock.
This is that count. It retires the ruling of 2026-10-13 (#1740), by which the
diary never touched the store.

## Why a count, and not a switch

A farm that has kept a diary for a year without deducting has a store full of
numbers nobody vouched for. Deducting from them would drive half of them below
zero on the first day. The count puts the shelf into the books and gives the
first day at the same moment, so the two can never disagree.

## Design

`POST /inventory/count` takes the first day and a quantity per product.

1. **The day.** Today or tomorrow, never before the last count. A quantity is
   what there was at the START of that day. Somebody who has already sprayed
   today counts what is left, so the form then opens on tomorrow.
2. **The lots.** `changesForCount` spreads the difference over the lots the
   product has, as ADJUSTMENT entries. A product with none gets its first lot,
   which can carry a price. No RECEIPT and no `CostEntry`: nothing was bought.
3. **The uses already recorded** for that day or later come off at once.

### A record from before the count

It never changes the counted stock: what it used was already missing from the
shelf when the shelf was counted. When such a record is corrected, deleted,
un-marked or moved, the crop's cost follows the record, and an equal
`COUNT_STANDS` entry keeps the stock where the count put it.

The same goes for a use that a task had deducted before the count and that is
taken back after it.

### Sending it twice

A count is a state. The second send finds the stock already there and writes
nothing, so the route needs no `Idempotency-Key`.

## Files

| File | Role |
|---|---|
| `src/lib/inventory/count-lots.ts` | which lots change by how much, pure |
| `src/app-layer/usecases/stock-count.ts` | what to count, and the count |
| `src/app-layer/usecases/stock-consumption.ts` | `splitByCount`, `countStands` |
| `src/app/api/t/[tenantSlug]/inventory/count/route.ts` | both, behind the flag |
| `src/app/t/[tenantSlug]/(app)/inventory/CountDialog.tsx` | the form |

## Decisions

- **An empty field is not a zero.** The book balance stands beside the field and
  never in it, or saving the form would "count" products nobody looked at.
- **`stock.opening-count` guards the count, not the deduction.** Turning the flag
  off hides the form; a farm that has counted keeps deducting, because stopping
  would make its stock wrong from that day on.
- **The typed cost of a journal entry is the work alone.** Its hint says so: the
  materials from the store carry their own cost.

## Turning it on

The owner's farm first, by a cohort on `stock.opening-count`, then everybody.
