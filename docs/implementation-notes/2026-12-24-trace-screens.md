# 2026-12-24 — The trace screens say what they do not know

**Commit:** `fix(inventory): the trace screens name the lot, the field and the gap`

## Design

The lineage rules are right since `2026-12-24-trace-correctness.md`. The screens
around them could still mislead a person deciding a recall. Four of those cases
are one mistake: showing nothing, or something old, where the honest answer is
"not known".

**A lot's window shows that lot.** The lot window and the trace page are read
with `keepPreviousData: false`. The shared hook keeps the last answer while the
next loads, which is right for a list and wrong here: opening lot B showed lot
A's code, fields and genealogy under B's address until B arrived. The ledger
page had the same fault from its own state and now ignores an answer for a lot
that is no longer open, a late «Зареди още» included.

**A failed trace is said, with «Опитайте отново».** It used to read as "no
genealogy", which is the one wrong answer a recall must not get.

**A harvest without a field is named.** The server matches a harvest to its
inputs by field. With no field there is nothing to match, so the trace is empty
and looked complete. Each lot in the trace now carries `harvestFieldRecorded`
(`true`, `false`, or `null` when the lot is no harvest under the season rule),
and both screens warn, naming the lots. The complete status says what was
checked, that every recorded link was followed, and a line says what that does
not cover. That warning trusts the lot's stored field, so `harvest.parcelId` is
checked like every other linked id (404 `PARCEL_NOT_FOUND`): an unknown one would
have been stored and silenced it.

**The trace page shows fields**, as the lot window did.

**A harvest can name its field.** The harvest section of the journal form asks
for it, from the same list the leases form uses. When the entry's operation or
planting already names one field, `GET /journal/{id}` returns it as
`harvestParcelId`, the form shows it, and the server uses it when none is sent.
A harvest linked to plantings on two fields names neither.

**A harvest can be put in stock from its entry.** This is where the change goes
further than planned. The plan said to hide the harvest section when editing.
But the form is mounted ONLY for editing: since #1740 «Нов запис» opens the
treatment form, and the web makes harvest entries from the planting board or as
a field activity, neither of which asks for stock. Hiding the section left the
web with no way to record a harvest lot, and the field picker with nowhere to
appear. So `PATCH /journal/{id}` accepts `harvest`:

```
  entry HARVEST + DONE, no lot yet ──PATCH {harvest}──▶ lot, links, yield (if asked)
  entry not done, or not a harvest ───────────────────▶ 400 HARVEST_OUTPUT_NEEDS_DONE
  entry that already made its lot ────────────────────▶ 409 JOURNAL_HARVEST_LOT_EXISTS
```

It runs the same function a create runs, in the transaction that writes the
entry's row, so two requests for one entry queue on that row and the second
finds the first one's lot. `GET /journal/{id}` returns `harvestLot`, and the
form asks for the figures only when there is none; otherwise it says where to
correct them. A section with some figures but no product or no quantity is
refused, naming what is missing; it used to save without them.

**A harvest that gave stock out stays**, and the entry page shows the server's
sentence. Deleting the entry, deleting the whole activity, and dropping that field
from it answer the same two codes.

**A lot that exists is not a stale edit.** The outbox parks every 409 for «keep
mine» or «use server», and for `JOURNAL_HARVEST_LOT_EXISTS` neither helped: the
first re-sent the same harvest for ever, the second threw away the other
corrections. While the form is open the refusal is shown there and the section
goes away, so the next save sends the rest. A queued one is parked as before, by
the page and the service worker alike, but the banner names the lot and «Запази
останалите промени» sends the edit without `harvest`, at the version the refusal
carries.

**The season label fits a phone.** At 360 px the Bulgarian label was wider than
the space beside its row's name. It wraps.

## Files

| File | Role |
| --- | --- |
| `src/lib/inventory/harvest-season.ts` | `harvestFieldRecorded`: did this harvest name its field |
| `src/lib/inventory/trace-gaps.ts` | Which lots of a trace to warn about, for both screens |
| `src/app-layer/usecases/inventory.ts` | The trace carries `harvestFieldRecorded` |
| `src/app-layer/usecases/journal.ts` | One path to stock for create and edit; `harvestLot` on the read |
| `src/lib/schemas/index.ts`, `src/lib/openapi/paths/` | `harvest` on the update; the new fields and code |
| `InventoryClient.tsx` | Lot window: no other lot's data, a failed trace, the field warning |
| `TraceEvidenceClient.tsx` | Fields, the field warning, the wrapped label |
| `src/lib/offline/harvest-lot-exists.ts`, `OfflineConflictBanner.tsx` | Telling that refusal from a stale edit, and what «keep» sends |
| `JournalEntryModal.tsx`, `journal/[id]/page.tsx` | The field, and when to ask for stock |

## Decisions

- **The field is optional.** Making it required would refuse a harvest the
  farmer cannot place, and the phone app does not send one. The form says what
  leaving it out costs, and the trace says it again.
- **An entry that records an operation needs no field picked.** Its line already
  has one, so the server uses it.
- **Once per entry, never an update.** The ledger is append-only. A wrong
  quantity is an adjustment and a wrong harvest is withdrawn, both on the lot.
- **An offline edit that carries a harvest replaces only another one like it.**
  The outbox keeps only the latest edit of an entry, and an ordinary one does not
  repeat the harvest, so it would drop it silently. The same harvest filled in
  twice is one lot, with the later figures.
- **Every other 409 still parks as a conflict.** Only this code is known to be
  one that re-sending cannot settle; widening the rule is a separate change.
- **The field list is not kept on the device.** Offline the picker says the
  fields could not be loaded and the harvest can still be saved. Parcel names
  are not on the list of responses allowed to reach a phone's disk, and adding
  them is a separate decision (`swr-persist-allowlist`).
- **Only harvests under the season rule are warned about.** An older harvest
  keeps its own label, «без сезонно ограничение».

## Risk assessment

- **A second way to make stock.** It needs the journal write permission and the
  inventory module, as a create does, and is withheld from a farm in arrears as
  new work is. The guard against a double lot is the entry's row lock plus the
  ledger read; an integration test races two requests.
- **An edited old harvest now links inputs.** Putting a harvest in stock months
  later re-reads the field by the entry's own date, so later harvests of the
  field gain or relabel links exactly as for a backdated harvest.
- **Contract.** Additive: `harvest` on the update body, `harvestLot` on the
  entry, `harvestFieldRecorded` on trace lots, and one new 409 code. A client
  that already sent `harvest` on an update had it silently dropped; it now takes
  effect or is refused.
- **More refusals.** Deleting a harvest whose lot gave stock out answers 409. A create or
  update naming a field that is not the farm's is now a 404 where it was stored.
- **Not changed.** The web still has no harvest form of its own; the entry is
  made on the planting board or as a field activity first.

## Rollback plan

No migration. Redeploying the previous image returns the old screens and ignores
`harvest` on an update. Lots recorded meanwhile are ordinary harvest lots and
stay correct.

## Merged with main's stock work

- **The lot window has both sides.** Main's price, supplier and move form, and
  this change's trace, field and withdrawal. The lot's history words the codes the
  app writes, `LOT_WITHDRAWN` among them.
- **The entry read has both.** `stock` (what the record took from the store) and
  `harvestLot` (what the harvest put there).
- **A stocked entry can be deleted again.** The stock goes back, or out, with it;
  only a harvest whose lot gave something out is refused. The reasoning is in
  `2026-12-24-trace-correctness.md`.
- **An edit that can move a season locks the operation line before the entry**, as
  completing the line does, so an edit and a completion of one line queue instead
  of waiting for each other.
