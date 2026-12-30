# 2026-12-29 — How many farmers Bulgaria has, for the assistant

**Commit:** `feat(assistant): official counts of Bulgarian farmers, refreshed weekly`

## Design

The owner asked how many of the 993,000 registered companies farm, and then for
the official answer to be part of what the assistant knows and to stay current.
The company list cannot answer it: it has no activity, and 85% of farms are run
by people. МЗХ publishes the answer in three places:

| figure | published | how it stays current |
|---|---|---|
| registered farmers | yearly, «Аграрен доклад», November to January | read by the job |
| applications for direct payments | yearly, a news item when the campaign closes | read by the job |
| the farm survey (legal form, size, regions, crops, animals, internet) | every three years | in the code; the job reports a new edition |

`source-document-discovery` already finds the first two daily. The new
`farm-sector-figures` job (Mondays 05:20 UTC) reads the number out of the newest
document of each kind into `FarmSectorFigure`, and the assistant's
`farm_sector_statistics` tool answers from there.

## Files

| file | role |
|---|---|
| `src/lib/agro/sector-statistics/survey.ts` | the 2023 survey, and the yearly counts as of today |
| `src/lib/agro/sector-statistics/read.ts` | the exact readers, and the checks that refuse a number |
| `src/app-layer/usecases/farm-sector-statistics.ts` | what the assistant is given, sums and percentages included |
| `src/app-layer/jobs/farm-sector-figures.ts` | the weekly refresh and the owner's email |

## Decisions

- **A tool, not passages for the knowledge search.** A search can miss, or
  return last year's passage. A tool returns the number with its year and
  source, and is offered to everybody, because it reads nothing of the farm.
- **No model reads the documents.** The register's table kept one shape in the
  2024, 2025 and 2026 reports, and the campaign news one sentence. What does not
  match exactly is not read.
- **Each report proves its own reading.** It repeats five earlier years, and at
  least two finished ones must equal what is already known. A campaign must be
  within 20% of the one before. A refused number leaves the old one, with its
  year, and the owner is told.
- **The newest document is read every week, new or not.** That is what shows the
  reader still works in the eleven months when nothing is published.
- **The email repeats every Monday until the cause is gone**, so the job needs
  no memory of what it has already said.
- **The campaign's number is the one at closing.** The report a year later gives
  a slightly different total for the same campaign (63,198 for 2025 against
  62,808), counted over more kinds of support. The two series are not mixed.
- **The code's figures answer until the first run**, and win over a stored row
  whose document is older, so a correction in the code is never hidden.
- **Statistics office company counts are left out**: they cover forestry and
  fishing as well, and could not be checked at the source.
