# 2026-12-31 — a lot trace as a PDF and a CSV

Owner decision, 31 December 2026: a lot trace can be taken out as a file. A file
leaves the page behind, so everything the page says about how much was read has
to go with it.

## Design

`src/lib/inventory/trace-statements.ts` turns a trace into an ordered list of
statements, warnings first. The full trace page, the lot window, the PDF and the
CSV all print that list. No surface words its own status.

A trace is in one of three states:

- **followed**: every part the server answers for was read to its end. The words
  are «all recorded links were followed». It never says the trace is complete,
  because a link nobody recorded is not there to follow.
- **cut**: a part was not read to its end. The words name the parts.
- **unknown**: the server did not say about a part. An older server does this.

A cut wins over an unknown, and both parts are named.

The status is at the foot of every PDF page and in the first column of every CSV
row. A page or a row that is taken out alone still says it. A file from a cut or
unknown trace has `-incomplete` in its name.

`GET /api/t/{slug}/inventory/lots/{lotId}/trace/export?format=pdf|csv` needs the
export switch and the INVENTORY module, and the PDF needs a plan with PDF
exports. It is in the reader's language.

## Files

| File | Role |
| --- | --- |
| `src/lib/inventory/trace-statements.ts` | the statements, the state, the words for a share and a link |
| `src/app-layer/reports/lot-trace/report.ts` | a trace as text, the same for both files |
| `src/app-layer/reports/lot-trace/csv.ts` | the CSV |
| `src/app-layer/reports/pdf/lot-trace.ts` | the PDF |
| `src/app/api/t/[tenantSlug]/inventory/lots/[lotId]/trace/export/route.ts` | the route |
| `src/app-layer/reports/pdf/farm-record-diary.ts` | `drawRuledTable` is shared, and corrected |
| `src/lib/entitlements-server.ts` | a plan without the feature is a 403, not a 500 |

## Decisions

The way the CSV is written has changed since: see
[one CSV writer](2027-01-01-one-csv-writer.md).

- **The PDF lists at most 1,000 lots in each direction.** The CSV lists every lot
  the walk reached. A PDF past the limit is an incomplete file: it says so in the
  status line on each page, and points to the CSV.
- **A long cell continues in the next row** and is marked as continued. A row
  taller than a page cannot be drawn, and cutting the text would hide lots.
- **A share that is not known is written as not known**, on the page too when an
  older server sends none. The page showed a dash before.
- **An empty list says «none» only when that direction was read to its end.**
- **Documents.** `documentsStatements()` says how many files each lot has. Their
  names are in a file only when the person asks
  ([documents on lots](2026-12-31-lot-documents.md)).
- **No audit row.** The other report files write none. Only the copy to a Drive does.
- **The ruled table of the official diary drew the first row after a page break in
  bold**, wider than it was measured, so it could run over the next row. The shared
  function now sets the regular face again, so long diaries print correctly too.
- **A page the table adds keeps the margins it started on.** This is for the trace
  alone, whose margins are smaller than pdfkit's own. The diary's pages have
  pdfkit's own margins, so it never had this fault.
- **The small notes under the diary's tables printed over the last row** when a
  middle cell of it was taller than its last one. They now start below the table.
- **`EntitlementError` is an `AppError`.** The error mapper answers with a status
  and a code only for those, so every route that asks for a plan answered 500.
  Its code, `PLAN_REQUIRED`, has a sentence in both languages.
