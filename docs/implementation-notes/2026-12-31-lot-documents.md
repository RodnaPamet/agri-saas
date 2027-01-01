# 2026-12-31 — documents linked to an inventory lot

Owner decision, 31 December 2026: a certificate, an analysis or a delivery note
can be linked to a lot. A linked file is kept at least three years, and a longer
farm setting still applies: the one the file was uploaded under (see below). A trace file prints how many documents there are, and
their names only when the person ticks a box.

## Design

`LotDocument` links a lot to a file of the farm's library (`FarmDocument`). The
file stays in the library, with the library's upload, virus check, storage limit
and permissions. The lot window links a file that is there, or uploads one
through the library's own route and then links it.

`GET`, `POST` and `DELETE` on `/api/t/{slug}/inventory/lots/{lotId}/documents`.
Listing needs `documents.view`. Linking and removing need `documents.upload`,
`documents.view` and the right to change stock. Listing and linking need the
INVENTORY module. Removing does not: a way out is not held behind a switch. A second link of the same pair answers with the link that is there.

### Kept at least three years

The three years run **from the day of the link**. It is never earlier than the
harvest or the receipt of the lot, so no other reading keeps a file longer. The
dates are in `src/lib/documents/lot-hold.ts`.

- **The nightly deletion.** Linking moves `FarmDocument.expiresOn` to three years
  and a day from the link when it was sooner. A later date, or no limit, stays.
- **The farm's setting is the one stamped at upload.** A farm that chooses a
  longer setting later does not lengthen the files it already has, linked or not.
- **Deleting by hand.** While a link is younger than three years, nobody may
  delete the file (409 `DOCUMENT_HELD_BY_LOT`). It has to be removed first from
  every lot that holds it. So this is a hold and not a lock: an editor can take
  their own file off a lot and then delete it. Both acts have an audit row.
- **Finding the lot.** The library row and the refusal name the lots that hold the
  file, at most five, and say when there are more. Only a caller who may see the
  stock is told which. With the module off, they say that it has to be turned on.
  A deleted lot holds nothing, because nobody could open it
  (`src/app-layer/usecases/document-lot-holds.ts`).
- **Removing it from the lot** does not bring the earlier date back. The file
  stays until the date the link gave it, unless somebody deletes it by hand.
- **Erasing a farm** deletes the links and the files, as it deletes everything.
  Erasing a person changes neither: both are farm records.

### In a trace

`traceLot` returns the files of every lot it lists, at most 500, the traced lot's
own first. The page, the lot window, the PDF and the CSV print one of these, and
never a silent «none»:

- how many files there are, and how many each lot has. A file linked to three lots
  is one file in the total, and one in each lot;
- how many were deleted, and of which lots;
- how many the virus check stopped, or has not checked yet. They cannot be opened,
  so they are not among the files that can, and the lot window offers no download;
- that there are more than are listed. This makes the trace incomplete, and every
  count then reads «at least»;
- that the person may not see documents. It does not say whether there are any;
- that the server did not say (an older server).

## Files

| File | Role |
| --- | --- |
| `prisma/migrations/20261231120000_lot_documents/` | the table, its keys and its row-level security |
| `src/lib/documents/lot-hold.ts`, `day-arithmetic.ts` | the three years |
| `src/app-layer/usecases/lot-documents.ts` | link, remove, list, and the files of a trace |
| `src/app-layer/usecases/document-lot-holds.ts` | which lots hold a file, and who is told |
| `src/app-layer/usecases/farm-documents.ts` | refuses to delete a held file |
| `src/app-layer/jobs/document-retention-sweep.ts` | asks for the date again as it deletes |
| `src/lib/inventory/trace-statements.ts` | `documentsStatements()` |
| `src/app/t/[tenantSlug]/(app)/inventory/LotDocuments.tsx` | the section in the lot window |

## Decisions

- **The date is moved, not worked out each night.** The nightly job reads one
  column, so an earlier version of the job also keeps a linked file.
- **A link and a deletion take turns** on the document's row. The nightly job
  deletes only where the date has still passed, so a link made between its two
  reads keeps the file.
- **A deleted file keeps its link.** Otherwise a trace would show fewer files and
  not say why. A deleted document's row stays as a
  tombstone, so the link has something to point at.
- **The key to the document cascades.** Only erasing a farm deletes a document's row.
  The version before this one does not know the table and erases documents before
  lots, so a key that refused would stop that erasure after a rollback.
- **No file name in an audit row or a log line.** A name is often a person's.
- **`documents=names` from somebody who may not see documents is not an error.**
  The file says that documents were not checked.
- **A link is not stopped by an unpaid account.** No other change to a lot is. The
  upload is, as before.
