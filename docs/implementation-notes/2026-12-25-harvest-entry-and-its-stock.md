# 2026-12-25 — A harvest entry and its stock say the same thing

**Commit:** `fix(journal): keep a harvest entry, its lot and its yield in step`

## Design

A harvest is one journal entry, one stock lot and, on request, one yield record.
Several writes changed one of them and left the others.

```
create / edit with harvest.itemId of no product ──▶ 404 PRODUCT_NOT_FOUND, nothing saved
type or status edited, lot in stock ──────────────▶ 409 JOURNAL_HARVEST_LOT_STANDS, nothing saved
                    └─ withdraw the harvest first ─▶ the same edit lands
date corrected (entry, activity, line done again) ─▶ yield date follows, unless a person changed it
two edits overlap ────────────────────────────────▶ the second reads the entry again under the lock
```

On the phone, an edit that puts a harvest in stock and an ordinary edit of the
same entry end as one queued write, in either order.

## Files

| File | Role |
|---|---|
| `src/app-layer/usecases/journal.ts` | the two refusals, the read under the lock |
| `src/app-layer/usecases/yield-record.ts` | `moveHarvestYieldDates`, used by all three date corrections |
| `src/app-layer/usecases/harvest-lineage.ts` | the audit row names the lots that changed |
| `src/lib/offline/outbox.ts` | what replaces what in the queue, `carryQueuedHarvest` |
| `src/lib/offline/harvest-lot-exists.ts` | the two 409s that are not about a newer version |

## Decisions

- **Refuse, not cascade.** Setting a stocked harvest back to Planned could have
  withdrawn the lot by itself. Withdrawing writes stock off for good and asks for
  a reason, so a person does it.
- **The refusal is asked only when the edit changes the type or the status.** An
  older entry that is already Planned with a lot in stock keeps its title editable.
- **A missing product is refused only where stock is kept.** With INVENTORY off
  there is no stock to record, and the diary entry is still saved.
- **An ordinary edit takes a waiting harvest over** rather than replacing it. The
  later form cannot show it, because it is filled from the entry the server knows.
  It does so only while the entry is still a finished harvest. An edit that says
  otherwise contradicts the harvest, and stays a conflict for a person to settle.
- **The new 409 is not parked while the form is open.** Parked, it would offer
  «keep mine» about a newer version that does not exist. A queued one is parked,
  and its banner says to withdraw the harvest and send the edit again.
- **`public/sw.js` did not change.** It parks every 409 with its body and never
  replaces queued writes, so both decisions are made in the page.
