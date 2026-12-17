# 2026-12-17 — Bulgarian land rules from the original orders

Step 1 of the slope-rules roadmap (epic #3521, #3522). Owner rulings
2026-12-17: compliance first, phone and web together, Earth Engine for
research only.

## Design

`src/lib/regulatory/bg-land-rules.ts` holds every number a slope, water-buffer
or landscape-feature check needs, each with the order it came from
(`LEGAL_SOURCES`) and the date of the newest order read (`RULES_AS_OF`). Two
functions turn a parcel into an answer: `waterBuffer` (the widest strip ДЗЕС 4
and the nitrate programme require) and `nitrogenSlopeRule` (the programme's
slope bands). Nothing calls them yet; the parcel slope bands and the
compliance card are the next steps.

The soil guide's ДЗЕС text was corrected in the same change, because reading
the orders showed it was out of date.

## Files

| file | role |
|---|---|
| `src/lib/regulatory/bg-land-rules.ts` | the rules, their sources, and the two functions |
| `tests/unit/bg-land-rules.test.ts` | pins each number to its clause, boundaries included |
| `src/lib/knowledge/soil-guide.ts` | ДЗЕС 6 and 7 brought up to the 2024 and 2026 orders; the orders added as a source |
| `tests/unit/soil-guide.test.ts` | pins the corrected facts and refuses the superseded ДЗЕС 6 dates |

## Decisions

- **Code, not a `regulatory_rules_bg` table.** The roadmap asked for a table.
  These numbers change by ministerial order about once a year, and they drive
  branching logic (which band, which strip) that a row cannot express without
  a second interpreter. In code they are typed, reviewed and pinned by tests,
  and git is the version history. A table becomes worth it if an operator
  must change a number without a deploy, which nobody has asked for.
- **The roadmap's table was wrong in four places**, all found by reading the
  orders:
  1. Over 12° is not a nitrogen ban. The programme forbids soil-improving
     substances there *without a scheme by a fertilising specialist and an
     erosion specialist*.
  2. РД 09-769/2025 changes ДЗЕС 1 only, not ДЗЕС 5.
  3. РД 09-566/26.05.2026 was missing: rotation now starts at 30 ha (was 10),
     and wholly organic farms count as meeting ДЗЕС 1, 3, 4, 5, 6 and 7 while
     still keeping ДЗЕС 2, 8, 9 and the nitrate rules.
  4. Its 100 m² minimum for a tree group appears in neither the orders nor the
     ministry's handbook, so `treeGroupMinM2` is null.
- **Percent and degrees are kept apart.** ДЗЕС writes percent, the programme
  degrees, and ДЗЕС 4 pairs them loosely ("10% or 6°", which are 5.7° and
  10.5%). Callers pass both, and each rule reads the unit its order uses.
- **A boundary slope falls in the stricter band.** The programme writes "3 to
  6°" and "over 6°" without saying which side 6.0° belongs to.
- **Flat means under 3°, borrowed from ДЗЕС 4.** The programme separates flat
  from sloped ground but never says where one ends.
- **The soil guide's ДЗЕС 6 was the 2023 text**: two periods split by slope.
  The 2024 order replaced it with one period, 1 June–30 September. Its test
  now refuses the old dates so they cannot come back.
- **Not yet read:** the control methodology, ПДЗП, the nitrate-zone order
  РД-900/2024 and its zone list, and the ЕКОИ threshold orders. They are on
  #3522.

## Correction — the 2025 amendment (same day)

An outside review caught what the first pass missed: joint order
РД 09-564/06.06.2025 and РД-266/17.04.2025 amends programme point I.1.1. The
southern dates are unchanged (1 November–20 February), but Southern Bulgaria
grows from 8 provinces to 14: Кърджали, Кюстендил, Перник, Смолян, София and
София-град are added. With the 2024 list those six provinces matched no winter
ban at all. The halves are now region codes rather than names, because a bare
«София» cannot say which province it means, and a test requires them to cover
all 28 provinces exactly once — the property whose absence hid the gap.

The same review found the zone boundary is downloadable from МОСВ, which the
first pass reported as unavailable. That work is on #3525.
