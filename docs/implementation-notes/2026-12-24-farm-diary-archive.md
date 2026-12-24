# 2026-12-24 — The diary of an erased farm is kept three years

## Design

Owner decision 2026-12-24: when a deleted farm is erased after 30 days, its
plant-protection diary (ДНЕВНИК) stays for three years from the deletion and
everything else still goes.

`eraseFarm` calls `keepFarmDiary` after the erasure has begun and before the
first row is deleted. It prints the register of the last three years into one
PDF, one section per calendar year, stores it in `FarmDiaryArchive`, and reads it
back against its checksum. If any of that fails, the farm keeps everything and
its row says `DIARY_NOT_SAVED`. The same daily job deletes a diary once
`keepUntil` has passed, whatever the flag says.

## Files

| file | role |
|---|---|
| `src/app-layer/usecases/farm-diary-archive.ts` | save, expire, list, open |
| `src/app-layer/reports/pdf/farm-record-diary.ts` | the `farm` scope and `generateWholeFarmDiaryPdf` |
| `prisma/migrations/20261224090000_farm_diary_archive` | the table |
| `scripts/farm-diary.ts` | the operator command, `dist/farm-diary.mjs` |

## Decisions

- **The document, not the rows.** The rows hang off tasks, fields, products and
  memberships that must go, and they are readable only with the farm's key,
  which the erasure destroys.
- **In the database.** File storage is in no backup; the database is.
- **Selected by date, not by block.** The register a farmer prints is per block,
  and misses a treatment with no block link and the sheet of a removed field. A
  withdrawn treatment stays out, as it does in the farmer's own register.
- **Every row says where.** A register is printed per block and names it once at
  the head; this copy covers all of them, so its scouting and fertilising tables
  have one more column, «Блок / поле». The form has no such column. This is a
  kept copy rather than the form as filed, and without it the farm's other
  records are gone and nothing could say which field was fertilised.
- **One sheet per field and planting.** A copy of three years sees one field
  under several crops. Each treatment goes under what was in the ground on its
  own day: its planting, until the crop history shows that one is over, then what
  the history says. Where they do not settle it the crop is blank, because the
  field's own label is only today's crop and nobody can correct this copy.
- **The correction note differs.** The form's own says earlier values are kept in
  the system. After the erasure they are not.
- **Each year is drawn and let go before the next**, with its own page numbers:
  a large farm's three years at once exceeded the worker's memory.
- **No row limits.** The printed register stops at 500 observations and 200
  field sheets. Nothing cut from this copy could be printed again.
- **An envelope in the gathered data stops the erasure.** The encryption layer
  hands back a value it cannot open as it is, so the PDF would look complete.
- **Three years back, not the whole history.** An older record had already been
  kept three years on the day of the deletion.
- **No screen.** The farm's members no longer exist as such, so there is nobody
  the application could check. An operator verifies the person (runbook).

## Rollback

Additive: the previous image ignores the table. It would, though, erase farms
WITHOUT saving their diary, so turn `farms.erasure-sweep` off before rolling
back.
