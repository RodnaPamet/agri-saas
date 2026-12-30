# 2026-12-30: spraying a crop in flower

Issue #4110, part 4. The law bans plant protection products on a crop in flower
(Закон за пчеларството, чл. 33, ал. 1). For the crops bees go to
(`src/lib/agro/bee-crops.ts`) the app says so while a spraying is being planned:
in the ЕПОРД notice and beside a new spraying job on the map.

## Decisions

- **It says "if it is in flower", never that it is.** No published flowering
  dates for Bulgaria were found that could be cited, and a guess would be wrong
  in the years that matter. The farmer sees the field.
- **Only crops bees go to.** The ban names every crop, but a note on every wheat
  spraying is one nobody reads.
- **Not in the diary form.** It records work already done, and a warning there
  comes too late to help.
- **Not the hours for insecticides.** Наредба № 13/2016, чл. 4, ал. 1 allows them
  only from sunset to 10:00, but its 2019 amendment (ДВ, бр. 16) has not been
  read, so the app does not repeat it yet.
