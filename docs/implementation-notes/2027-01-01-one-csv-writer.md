# 2027-01-01 — one CSV writer

Owner decision, 1 January 2027: one shared way of writing CSVs for the whole app,
fit for Bulgarian Excel. The owner accepted that a program that reads today's
files may need a change.

## Design

Four exports each joined their own cells with commas. Excel splits a CSV by the
computer's list separator, which is `;` in Bulgaria, so each file opened in one
column. Excel also reads `12-03` as a date, drops the first zero of an ЕИК, and a
Bulgarian one does not read `12.5` as a number.

`writeCsv(rows, locale)` in `src/lib/reports/csv.ts` decides all of it:

| | Bulgarian | English |
| --- | --- | --- |
| between columns | `;` | `,` |
| decimals | `12,5` | `12.5` |

Both are UTF-8 with a BOM and have CRLF line ends. `csvResponse` sends it, never
cached.

A cell is a number, a day (`csvDay`) or text. Text that a spreadsheet would
change is written `="12-03"`, a formula that answers the text itself. Every other
text still goes through `escapeCSV`, which disarms a formula.

## Files

| File | Role |
| --- | --- |
| `src/lib/reports/csv.ts` | the writer, and the rule for which text is changed |
| `src/lib/http/csv-response.ts` | the headers |
| `src/app-layer/reports/lot-trace/csv.ts` and the three other export routes | rows only |
| `src/lib/tables/read-grid.ts` | our own import reads `="…"` back |
| `tests/guards/csv-has-one-writer.test.ts` | `text/csv` and `escapeCSV` are in no other file that could send one |

## Decisions

- **The reader's language, not the browser's or the farm's.** It is the nearest
  thing we have to the computer's setting. An API key reads as the person who made
  it. The two rent files have Bulgarian headings for everybody and
  are always written in the Bulgarian form.
- **No `sep=` line.** It would make any Excel split correctly, but Excel then
  ignores the BOM, and Cyrillic breaks.
- **`="…"` only for text that would be changed.** The pattern allows digits, a
  few signs and the name of a month, so nothing in it can close the quotes or call
  a function. A needless one (a phone number) is harmless. Percentages are left
  alone: a spreadsheet shows them the same.
- **An apostrophe would not do.** In a CSV, Excel shows it.
- **Tried in Excel once, by the owner** (1 January 2027): a sample of invented rows
  in the Bulgarian form. It looked right. Nothing else was opened in Excel. The
  four files were opened in LibreOffice 24.2 under Bulgarian and English settings.
  LibreOffice shows `="12-03"` as it is unless "Evaluate formulas" is ticked when
  the file is opened. By Excel's own rules it works it out when the file is opened
  directly, and not when it is loaded through Data > From Text/CSV.
- **A file opened on a computer with the other separator** is split in the wrong
  places, and the quotes round a text no longer hold it. So a formula after a
  separator or a line break inside a text is disarmed too.
- The grading sheet in `scripts/ai/eval` is ours, not a download, and keeps commas.
