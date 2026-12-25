# 2026-12-24 — What the lot trace still left unsaid, and the tests it still owed

**Commit:** `feat(inventory): the trace shows every link, names its gaps and its limits`

## Design

`2026-12-24-trace-correctness.md` made the links right and
`2026-12-24-trace-screens.md` made the two screens honest about cuts and missing
fields. An audit against the original roadmap found what was still missing. The
theme is one question a recall asks: **is there anything else to check?**

**Every link is shown.** A witness is one path. A blend of two harvests names one
of them on its path, and nothing said it also holds the other, although the
response carried the link all along. Each listed lot now has «Свързана и с» /
"Also linked to": its direct links apart from the one its path ends with, links
on no path first. Each listed lot's code opens that lot's own trace, where the
server asks for access again; the page keeps nothing from the lot before.

**How an input was linked is kept and shown.** A harvest's inputs come from two
places: what was recorded on its field in that season, and lots a person named
(`sourceLotIds`). Both were a plain "Derivation". `LotLink.note` was free, so a
new link carries `origin:field` or `origin:named`, and the response says `FIELD`,
`NAMED` or `NOT_RECORDED`. A lot both named and found by the field is `NAMED`: a
person chose it. Links written before this say «not recorded which»; they are
never guessed.

**Uses with nothing to show for them.** The lots below a seed lot are those
harvested. A field sown and not harvested yet is on no list, and a complete list
read as the whole answer. `unharvestedUses` names each (lot, field) whose use the
linked harvests may not hold, and says why:

```
 use on a field ─┬─ a linked harvest on a later farm day, whose own season holds
                 │  the use, or one that day but after it ────▶ accounted for
                 ├─ another harvest since ────────────────────▶ "harvested since, not linked"
                 ├─ a linked one earlier that same day, and
                 │  none later ───────────────────────────────▶ "used the day the field was harvested"
                 └─ none the season rule knows of ────────────▶ "no harvest from it has gone into stock since"
```

**The last line says only what was checked.** The season rule sees a harvest that
went into stock and one done as field work. It cannot see a yield typed on the
yield page, a diary entry that names no field work, or a harvest recorded while
INVENTORY was off. The first wording, "no harvest is recorded there since", was
false for all three: a recall would have looked for grain in a field already cut.
The sentence now names those two places to look. They are not read as harvests: a
yield names a block or a planting, not the field, so counting it would call a
field harvested because its neighbour was.

**Work after a harvest on its own day** counts for both harvests in the season
rule, because it may be the seed of a second crop. The list treated the first
harvest as settling it, so a crop sown that afternoon had no warning. It is now
listed with its own sentence until a later harvest holds it. A harvest typed with
a date only is stored at the start of the day, so any work that day is listed; the
sentence is conditional ("if a crop was sown there").

A server that sends no `unharvestedUses` is *unknown*, and both screens say so.

It is asked of the traced lot and what was made from it, in one query, at most
500 rows and one more to see a cut. Uses and harvests are put on one row per lot,
field and farm day and compared by a window over the later days, never by a join:
Postgres guesses a handful of rows for a CTE and compares every use with every
harvest, 16.6 s for 7,200 uses against 24,000 harvests where the whole trace takes
under 1 s. It uses the season rule's own spelling of "a harvest of this field"
(`fieldHarvests`) and of "a use that stands" (`standingUses`), so the two cannot
disagree.

**Stock used with the journal off** has a movement and no entry. It is still
linked by a later harvest, but no diary page describes the work, so the trace
names the lot and the fields.

**A link to a lot that is not there** was dropped while the direction stayed
`COMPLETE`. It is now `TRUNCATED` with `MISSING_LOT`. The foreign keys make it
very unlikely.

**Unknown reads as unknown in the lot window too.** With no `completeness` in the
answer the window was silent, and its test held the silence.

**A named source must be the farm's own.** An unknown id in `sourceLotIds` broke
a foreign key and answered a 500. It is a 400 `SOURCE_LOT_NOT_FOUND`, before
anything is written, the same for an unknown lot and another farm's.

**Twelve recalls at once.** The drill found that a full pool of the widest traces
can outlive the default 5-second transaction, and those traces failed. A
trace now has 20 seconds.

## Merged with main's stock work

Main learned meanwhile to take stock when work is done, to give it back when a
record is corrected or deleted, to withdraw a harvest and to count the store. What
that changed here:

- **A use is a use that stands.** The ledger now holds a use, its reversal and the
  use made in its place. The gap list reads only the last, through the season
  rule's own reading. The version written before main's change read the first too,
  and missed the last: its key has a number after the line's id.
- **A withdrawn or deleted harvest accounts for nothing.** The use it had settled is
  listed again. A deleted harvest's lot is archived, so its links are not walked and
  it can never read as `MISSING_LOT`.
- **A harvest's links are found by sorting too.** Looked up one harvest at a time,
  on a farm the planner has no figures for, each lookup read every link of the
  input: over 50 s for 24,000 harvests. A test counts the pages read before and
  after `ANALYZE`.
- **Advice has no routing flag any more**, so the removed-member test has one case.

## The registers

`docs/reasoning/Review.csv` marked every step but A4.G PASS, decided by the agent that
built it. Each row was decided again. A PASS now needs the named checks run on a merge
commit and an independent review; a missing measurement is BLOCKED and says what it
waits for; a PASS the review broke is OVERTURNED, with the finding and the pull
request that repaired it. #3947 merged after the first writing, so the rows it
repairs were decided once more on `abfd3fbd8`: G4.H and G5.H pass, and A1′.H and
A2.H pass but for the missing lot record, which is repaired here. `ROADMAP.md`
says first what is true now, then what replaced each thing the plan asked for and
whether the owner agreed, and ends with what is done, what can be done and what is
blocked. `REVIEW.md` carries the corrected text of Inkquisitor's copy. CLAUDE.md
has the rule the silent caps broke: one row past the cap, a stated order, a named
reason, checked in the SQL sent.

## Files

| File | Role |
| --- | --- |
| `src/app-layer/usecases/inventory.ts` | Source check, link origin, `MISSING_LOT`, unharvested uses, the timeout |
| `src/app-layer/repositories/InventoryRepository.ts` | `findUnharvestedUses`; one spelling of a field's harvests and of a standing use |
| `src/lib/inventory/harvest-season.ts` | The two notes and what each reads as |
| `src/lib/inventory/trace-contract.ts` | What the browser reads, and each lot's other links |
| `inventory/trace-parts.tsx` | The link label and the two gap lists, for both screens |
| `TraceEvidenceClient.tsx`, `InventoryClient.tsx` | The trace page and the lot window |
| `src/lib/openapi/paths/inventory.paths.ts`, `journal.paths.ts` | The added fields and the new refusal |
| `tests/unit/trace-walk-oracle.test.ts` | The walk against a brute-force oracle |
| `tests/integration/inventory-trace-lineage.test.ts` | Sources, blends, twin farms and gaps, through the product's own writes |
| `tests/integration/inventory-trace-access.test.ts` | The route's gate, a removed member, the concurrency drill |
| `tests/guardrails/module-gate-coverage.test.ts` | The lot routes are registered, each handler checked |
| `docs/reasoning/trace-user-test.md`, `scripts/seed-trace-user-test.ts` | The user test, ready to run, and its synthetic lots |
| `docs/reasoning/a5-drill/` | The A5 VM drill: script and output |

## Decisions

- **The lot tables are never windowed.** Past 1,000 rows a `<DataTable>` draws each
  row as one 44 px line, which cut the path and every other link but the first. The
  walk stops at 6,000 lots a direction, and the phone's cards were never windowed
  either. A trace that size is slower to draw; it is also the one where a missing
  link matters most.
- **No switch for the trace.** Its only targeted rollback is a revert, and the
  A5 table says so. The INVENTORY module, recorded there before, stops a farm
  from using its stock at all. A flag would guard fields that only add.
- **Documents are not checked, and the page says it.** A lot has no link to any
  document. Attaching them is a feature for the owner to ask for.
- **No export.** Nobody asked for one, and a file travels without the warnings
  around it. If one comes, the warnings go at its top.
- **The gaps are not asked of the lots above.** An input lot has a trace of its
  own, one press away now. Asking for all of them would list every other field a
  common fertiliser went onto on every harvest's page.
- **The origin lives in `note`, not a column.** It needs no migration, the field
  was unused by these writers, and a note that is not one of the two reads
  `NOT_RECORDED`.
- **The items routes are not in the module registry.** `GET …/items` is not
  gated, because the product catalogue is read by screens outside the module.
  Gating it is a behaviour change nobody asked for.
- **An oracle, not the original evaluator.** The plan asked for a sparse-join or
  bitset evaluator beside an exhaustive one. The test compares the walk with a
  matrix closure and a bitset sweep on 400 seeded graphs: reached sets,
  distances, each path's validity and both cut reasons.
- **The user test is prepared and not run.** It needs five people the owner
  chooses. Its answer sheet is held to the sample lots by a test.

## Risk assessment

- **Contract.** Additive for a client: new optional fields on trace edges, steps,
  lots' fields and the response, and `MISSING_LOT` among the reasons. The spec
  tells a client to read a reason it does not know as a cut. What the phone app
  does with one was not checked here.
- **A new refusal.** `POST` and `PATCH /journal` with a source lot that is not the
  farm's: 400 where it was a 500. The web never sends one.
- **One more query a trace**, on the lots already read. Its cost grows with the uses
  of those lots and the harvests of their fields, once each; a test counts the rows
  handled.
- **A very large trace on a desktop** draws up to 6,000 whole rows a table.
- **A longer transaction.** A trace that waits may hold a connection for up to 20
  seconds instead of 5. The read tier's 120 requests a minute a person still
  applies. The widest trace alone takes about 1.4 seconds.
- **A new link's note.** Written once with the link, which is append-only. A wrong
  note can only mislabel, never add or remove a link.

## Rollback plan

No migration. Redeploying the previous image returns the old screens and the old
response, and ignores the notes. Links written meanwhile are ordinary links.
