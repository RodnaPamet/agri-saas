# 2026-12-13 — the lot trace says when a bound cut it

**Commits:** `test(inventory): freeze the lot-trace cut fixtures at today's behaviour`
(A0′) and `feat(inventory): the lot trace reports a cut instead of hiding it` (A1′),
on `claude/pensive-dirac-pp9s3j`. Roadmap: `docs/reasoning/ROADMAP.md`; the review it
answers: `docs/reasoning/REVIEW.md`, section "Agrent" and finding C4.

## Design

`traceLot` walks the lot genealogy breadth-first in each direction, one batched
`LotLink` read per level. It had two bounds and reported neither:

- **depth** — 12 levels (`TRACE_MAX_DEPTH`); at the bound it stopped silently;
- **width** — every level read was `take: 500`; past 500 links the rest were dropped,
  also silently. The source declares no `orderBy`, and the review read that as "an
  arbitrary subset". It is not: Prisma 7 adds `ORDER BY id ASC` to a `take` read that
  declares no order (logged from the generated SQL), so the cut was deterministic —
  the first 500 links by id — and only its silence was the defect.

A 13-deep chain therefore read exactly as a 12-deep one, and 501 parents as 500. For
a food-safety recall that is the worst shape a cap can have: a partial answer
indistinguishable from a whole one.

The walk now lives in `src/lib/inventory/trace-walk.ts` as two pure, I/O-free
operations, and the usecase supplies the repository reads:

```
takeOnePast(rows, cap)          → { used ≤ cap, cut }        rows were read with take: cap + 1
walkBounded({ readLevel, neighbourOf, hasUnvisitedNeighbour })
   for depth < 12 and frontier ≠ ∅:
       { used, cut } = takeOnePast(readLevel(frontier, 501), 500)     ← same one read per level
       first visit of a neighbour: depth = level + 1, onto next frontier
   if frontier ≠ ∅ (stopped at the bound):
       DEPTH ⇔ hasUnvisitedNeighbour(frontier, visited)                ← ONE batched probe
   → reached, depthById, links, completeness { status, reasons }
```

The response gains two optional, additive fields:

- `completeness: { upstream, downstream }`, each `{ status: 'COMPLETE' | 'TRUNCATED',
  reasons: ('DEPTH' | 'WIDTH')[] }` (`TraceDirectionCompleteness` in the spec);
- `depth` on every node: levels from the root at first visit, in that node's own
  direction (root 0). Where two paths reach a lot it is the shorter.

`COMPLETE` means every lot reachable from the root through recorded, in-scope links was
read — a statement about LOTS. The web inventory view shows a one-line note under the
direction that was cut, naming the bound, and nothing when the server sends no
completeness (an older server: unknown, so no claim either way).

## Baseline (A0′), measured at `a7ddddc376`

The fixtures live in `tests/unit/inventory-trace-completeness.test.ts`, in a fake
genealogy store that plays the repository over an in-memory link list (link-id order,
the repository's cap). The first commit asserted what the code then did; the second
replaced those assertions with the new behaviour.

| Fixture | Lots returned | Level reads | Distinguishable from the whole graph? |
|---|---|---|---|
| upward chain of 12 (whole) | 12 | 12 parent | — |
| upward chain of 13 (cut) | 12 | 12 parent | **no** — same shape, same counts |
| downward chain of 13 (cut) | 12 | 12 child | no |
| 501 parents at one level (cut) | 500 | 2 parent | no |
| 501 children at one level (cut) | 500 | 2 child | no |
| diamond, MERGE chain, 3-deep downward chain | all | 3 parent / 4 child | (whole) |

False-complete rate on the four cut fixtures: **4 of 4 (100%)** — the response carried
no completeness field, so a client could only read a cut trace as whole. Prevalence is
**unknown**: no seed, fixture or recorded genealogy creates a `LotLink` chain anywhere
near either bound (the review's A3 puts realistic depth at one to four), so this change
is insurance against a shape the data has not been seen to take.

## After (A1′)

| Measure | Before | After |
|---|---|---|
| false-complete, 4 cut fixtures | 4/4 (100%) | 0/4 (0%) |
| false-truncated, 6 whole fixtures (12-deep up/down, 500-wide up/down, diamond, MERGE) | n/a (no field) | 0/6 |
| level reads, every fixture | as above | **identical** |
| extra queries, graph that reaches no bound | — | 0 |
| extra queries, graph that reaches the depth bound | — | 1 probe in that direction (never more) |
| extra queries, width cut only | — | 0 (the one-past row rides on the same read: 501 rows instead of 500) |

The 100% → 0% figure is partly circular (review C1): the baseline had no field, so it
could not score anything else. The non-trivial counted parts are the other two rows.
The probe is what keeps whole graphs at the depth bound honest: a cheaper rule — "the
frontier is non-empty at the bound, so call it truncated" — reports the four whole
fixtures that reach the bound (the exact 12-deep chain each way, a last level whose
only parent was visited at depth 1, and a cycle closing at 12) all as TRUNCATED; the
probe reports 0 of 4. Removing the probe in a mutation run fails six tests.

## Files

| File | Role |
|---|---|
| `src/lib/inventory/trace-walk.ts` | the bounds, `takeOnePast`, `walkBounded`, the completeness type |
| `src/app-layer/repositories/InventoryRepository.ts` | level reads ordered by link id with a caller-supplied `take`; the two batched probes `hasUnvisitedParent` / `hasUnvisitedChild` |
| `src/app-layer/usecases/inventory.ts` | `traceLot` on `walkBounded`; `depth` and `completeness` in the result |
| `src/lib/openapi/paths/inventory.paths.ts`, `src/generated/openapi.json`, `tests/contracts/__snapshots__/api-schemas.test.ts.snap` | the additive response fields |
| `src/app/t/[tenantSlug]/(app)/inventory/InventoryClient.tsx`, `messages/{en,bg}/app.json` | the "trace incomplete" note |
| `tests/unit/inventory-trace-completeness.test.ts` | the cut fixtures, the rates, the query counts |
| `tests/unit/inventory-trace-repository.test.ts` | order, take and the probe's query shape |
| `tests/integration/inventory-trace-completeness.test.ts` | the same bounds against Postgres under RLS: the probe's `notIn`, the one-past read, the kept 500 |
| `tests/rendered/inventory-client.test.tsx` | the note, per direction, and its absence on an old payload |
| `docs/reasoning/` | the reviewed roadmap, the review and the hardening record (`Review.csv`) |

## Decisions

- **The probe asks "frontier minus visited" in the database, not in memory.** The
  alternative — read the frontier's links (one-past) and filter — cannot decide when
  that read is itself cut and every row it returned leads to a visited lot. The
  `notIn: visited` existence read always decides, so there is no UNKNOWN state. The
  visited set is at most 12 × 500 + 1 ids, under Postgres' bind limit.
- **One probe per direction, only at the bound.** A graph whose frontier empties
  before level 12 issues none, so query counts on every graph that touches no bound
  are exactly what they were. The probe runs even when the walk was already cut by
  width, so the reasons name every bound that applied (`DEPTH` before `WIDTH`).
- **Order by link id, explicitly.** It is the same SQL Prisma already generated (its
  implicit `ORDER BY id ASC` for a `take` read), so it changes no query and no result;
  it is spelled out so determinism does not rest on an ORM default. Deleting it fails
  the repository unit test, not the database test, for that reason. Which 500 are kept
  is still not a meaningful choice — which is why the cut is reported, not hidden.
- **A review finding was wrong in effect, and the record says so.** The adversarial
  review's "no `orderBy`, arbitrary subset" was read from source; the generated SQL
  says otherwise. The correction is appended to `docs/reasoning/REVIEW.md` rather than
  edited into it, and #3504 states the measured behaviour of the harvest-derivation read
  (ordered, and because of `distinct` sent with no `LIMIT`, capped in memory).
- **The traversal, the ledger and depth 12 are unchanged.** Same links used, same
  first-visit rule, same edge list. One consequence is documented rather than fixed: at
  the depth bound the links between the last level and lots already visited are not
  read, so `edges` can lack such a link while the trace is `COMPLETE` (complete is
  about lots). Reading them would change what the walk returns, which A1′ ruled out.
- **Both fields optional in the spec, always sent.** An older server's payload has
  neither, and the description tells a client to read a missing `completeness` as
  unknown, never as complete. The breaking-change contract test against the base spec
  stays green.
- **The web note names the bound but no numbers.** The client does not know the
  server's caps, and a number in the copy would be a second copy of a constant.
- **Out of scope, filed:** the harvest derivation's unbounded, unordered read of every
  input ever consumed on a field (#3504), which decides which links exist at all; and
  the advice experiment's premises (#3505). `findConsumptionParcels`, which annotates
  each lot's fields, also caps at 500 rows without saying so; it is a field
  annotation rather than the walk, and was left alone here.
