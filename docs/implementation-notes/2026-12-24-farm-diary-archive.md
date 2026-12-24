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
