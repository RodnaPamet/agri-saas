# 2026-12-25 — A harvest entry and its stock say the same thing

**Commit:** `fix(journal): keep a harvest entry, its lot and its yield in step`

## Design

A harvest is one journal entry, one stock lot and, on request, one yield record.
Several writes changed one of them and left the others.

```
create / edit with harvest.itemId of no product ──▶ 404 PRODUCT_NOT_FOUND, nothing saved
type or status edited, lot in stock ──────────────▶ 409 JOURNAL_HARVEST_LOT_STANDS, nothing saved
                    └─ withdraw the harvest first ─▶ the same edit lands,
                       and the entry can record its real harvest later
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
| `src/lib/offline/use-offline-sync.ts` | what is sent when a carried harvest is refused |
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
  The form says which of type, status and date the person left alone, and for
  those the queued harvest is the later word: the usual harvest was Planned until
  the queued write. An edit in which the person said otherwise contradicts the
  harvest, and stays a conflict for a person to settle.
- **A carried harvest never holds up the edit that carries it.** The form does not
  show it. When the server refuses the harvest, the person's own edit is sent
  without it. The harvest stays in the queue as refused, where the banner shows it.
  A conflict on such an edit says that «use server» would discard a harvest.
- **A withdrawn lot leaves room for the real harvest.** The refusal sends the farmer
  to withdraw, so the entry must be able to record again. The new lot is numbered
  when it asks for the code the withdrawn one has. When the new harvest is also
  counted as yield, its record replaces the withdrawn harvest's one, which is kept
  as deleted. Not asked, the old yield stays, as it does after a withdrawal.
- **With INVENTORY off the entry may change.** The lot could not be withdrawn there,
  and the farm keeps no stock for the entry to disagree with.
- **The new 409 is not parked while the form is open.** Parked, it would offer
  «keep mine» about a newer version that does not exist. A queued one is parked,
  and its banner says to withdraw the harvest and send the edit again.
- **`public/sw.js` did not change.** It parks every 409 with its body and never
  replaces queued writes, so both decisions are made in the page.
