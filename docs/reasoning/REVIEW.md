# Adversarial review of the Tensor Logic roadmaps (13 December 2026)

Checked against the code, not against the roadmap's own wording. Every finding names the file and line it
rests on. Revisions read:

| Repository | Roadmap pinned | Checked at | Movement in the cited paths |
|---|---|---|---|
| Inkquisitor | `7727f44e9b` | `7727f44e9b` | none |
| agri-saas (Agrent) | `a7ddddc376` | `a7ddddc376` | none |
| inflect-compliance | `49bfc63303` | `b004f9de7f` | 18 commits; only `docs/inflect-business/ownership-map.json` and its test changed among the cited files |

## Verdict in one paragraph

The plan's instinct is right — start from offline fixtures, keep domain policy local, keep the old path behind a
switch, extract nothing until two pilots pass — but its measurements would not have told anyone whether anything
helped. The headline benchmarks are built so the baseline fails by construction; the timing gates contradict all three
repositories' "count the work, never time it" rule; and the single most important common defect in the three
codebases — a **silent, often nondeterministic cap on a read** — is missed in every repository while the plan reaches
for tensor joins that each codebase already performs as an ordinary semi-join or breadth-first walk. Two of the three
"first decisions" (Inflect F1 as written, Agrent A4) are not feasible against the current schema and wiring. The
corrected roadmaps keep the structure and change the measurements and the scope of the first experiments.

## Cross-cutting findings

**C1. The benchmarks are circular.** Inkquisitor's positives are defined as "one old fact outside the newest 100 and
one new trigger". Newest-first scores 0 of 60 on them by definition, so "at least 6 extra out of 60" cannot fail and
measures the fixture generator. Agrent's "12-level" cases and Inflect's "last-support loss" cases have the same shape.
*Correction:* every gate reports a **prevalence** figure — how often the failure condition occurs on realistic book,
tenant or farm shapes — beside the count recovered on seeded cases, and the benefit is stated as conditional on it.

**C2. Timed gates contradict the repositories.** "Five warmups, 30 runs, p95 −20%" on graphs of tens of nodes is
measurement noise, and each CLAUDE.md forbids a verdict resting on a wall clock. *Correction:* gates use counted work —
queries, comparisons, facts sent, model calls — and timing is reported, never gated.

**C3. "Exact" is overclaimed.** The join is exact only once the relation it joins on is fixed. Inkquisitor's "related
predicate" is a table nobody has written (the Mira example joins an `EVENT` fact to a `KNOWLEDGE` fact;
`src/lib/sources/vocabulary.ts:73-93` has 19 predicates and no relation between them). *Correction:* the relation is a
named, reviewed artefact with its own provenance, and "exact" is claimed for the join over it only.

**C4. Every repository has a silent cap the plan misses.** This is the strongest reusable theme found:

| Repository | Cap | Defect |
|---|---|---|
| Inkquisitor | 4,000-fact read (`continuity.repository.ts:274`) | ordered `subjectElementId, statedAt ASC`: a cut loses whole later subjects by id and the **newest** facts of the boundary subject |
| Inkquisitor | rule sweep, 400 facts a subject (`rules.ts:370-392`) | keeps the **oldest** 400; the returned `cut` is never recorded (`continuity-check.ts:495-496`) |
| Inkquisitor | planner halving (`night-plan.ts:109-114`) | a subject of ≤100 facts halved for budget keeps the **oldest** half; the changed facts and every draft fact go first |
| Inflect | 2,000 mapping edges (`inherited-requirement-coverage.ts:174-193`) | no `orderBy`: two reads can drop different edges; `now` hard-coded |
| Inflect | mapping BFS (`mapping-resolution.ts:45-46`) | depth bound reached silently, no truncation marker |
| Agrent | `TRACE_MAX_DEPTH = 12` (`inventory.ts:1008`) | stops silently |
| Agrent | 500 links a level (`InventoryRepository.ts:256,266`) | no `orderBy`: a width cut keeps an arbitrary subset, silently |

*Correction:* the first candidate common operation is a **bounded read with a deterministic order, a one-past probe and
a named truncation reason**, measured as the **false-complete rate** (a result reported as whole that was cut). It is
counted, needs no model and exists in all three codebases.

**C5. A shared package conflicts with Inkquisitor decision D6** ("code is copied at a recorded commit, never shared as a
package"). The library gate must name its form: a copied module recorded in each carve manifest, or an owner amendment
to D6 for a package.

**C6. The statistics overstate independence.** A bootstrap "by book, tenant or farm" over fixtures one author generated
is not independent evidence. Report it as a development statistic; independent evidence is a pilot.

**C7. Paper sections are decoration.** Nothing in any first decision needs sections 5–6 (embeddings, scaling); section
3.1 (join = sum of products + existence test) describes what a SQL semi-join already does. The plan is better read as
"make bounded reads honest and joins explainable" than as an application of Tensor Logic.

## Inkquisitor

Confirmed: two deep calls a night, 100 facts a call, 10-fact minimum, 4,000-fact read, $0.75 per call
(`vocabulary.ts:153-158`, `prompt.ts:36`).

- **I1 The read cap loses the newest facts**, not the oldest (C4). The roadmap names the cap but not its direction.
- **I2 The rule sweep's subject cap is silent** (C4) — a breach of the repository's rule 4 independent of this plan.
- **I3 The halving path keeps the oldest half** (C4). Oversized subjects are sorted newest-first (`night-plan.ts:89`);
  subjects that fit are not, so the budget path inverts the planner's own intent.
- **I4 Two clocks.** The read orders by `statedAt`; the planner by `arrivedAt` (`decidedAt` for source facts,
  `continuity-check.ts:222`). A benchmark must replay both, or it measures a pipeline that does not exist.
- **I5 The pair metric is model-free.** "Both ids in one call" is a pure function of the planner — cheap and
  deterministic, which is why Inkquisitor is the right place to start. Whether the model then *flags* the pair needs the
  Evals workflow and owner spend; that is a separate, later gate.
- **I6 The D11 record survives.** Selection does not change `CONTINUITY_PROMPT`, so its evaluation record stays valid.
- **I7 I2's premise is wrong.** Facts are a vector source model since Phase 4.1 when an embedder is configured; the
  question is calibration, not existence.
- **I8 The Mira example is not caught by rules** (an `EVENT` against a `KNOWLEDGE` fact), so it is a fair deep-check
  case — but only under a predicate relation someone has to write (C3).

## Inflect

- **F1 Past state cannot be reconstructed.** `EvidenceControlLink` rows are hard-deleted (`EvidenceRepository.ts:721-731`,
  audited as `entityId: 'batch'`), mapping strength is overwritten in place by the importer
  (`mapping-set-importer.ts:433-454`), and "mapping revisions" are not a versioned concept. "Support at a past time A" is
  infeasible; only **A = now, B = a future instant** is faithful.
- **F2 Requirement coverage has no evidence term.** DIRECT and inherited statuses and `coveragePercent` are link
  existence (`inherited-coverage.ts:107-111`, `framework/coverage.ts:127`). "Evidence loss → requirement impact" is a
  **new advisory policy**, not a view of coverage, and needs an owner decision before any surface.
- **F3 The evidence predicate does not project.** It takes `now` (`coverage-evidence.ts:33-56`), but `expiredAt` is a
  past stamp the retention sweep writes (`jobs/retention.ts:38-78`); the real future dates, `retentionUntil` and
  `nextReviewDate`, are ignored. `evidenceFreshnessBucket` (`evidence-review-currency.ts:105-133`) is a competing
  definition of "current".
- **F4 The 2,000-edge cap reads an arbitrary subset** with a fixed clock (C4), so a set difference between two reads
  can invent losses. The mapping BFS has no truncation marker; inherited coverage is one hop, the BFS multi-hop.
- **F5 Overlap.** The expiry monitor, retention notifications, the readiness report's `missingEvidence` and control
  health already cover evidence-level expiry. The new value is the control-level "last support" join and its witness.
- **F6 F3–F5 are blocked.** No ERP books, VAT ledger, payroll (D1/D6), SAF-T, CRM handoff or audit snapshot receiver
  exist; `src/lib/modules/{crm,erp}` hold manifests and preview fixtures only.
- **F7 No generic feature flag.** An opt-in switch needs a column or an env allowlist.

## Agrent

- **A1 Width is the real bound.** Depth 12 is confirmed and silent; the second cap, 500 links a level with no order
  (C4), would make a depth-only completeness marker report COMPLETE on a width-cut trace.
- **A2 There is no lot↔parcel link.** Parcels are derived from the ledger and an unindexed JSON key;
  `findInputLotsConsumedOnParcel` (`InventoryRepository.ts:300-311`) has no season window, so every past input on a
  field becomes a parent of every later harvest. Any reachability claim inherits that over-match.
- **A3 Depth 12 is unexplained.** No seed or fixture creates a `LotLink`; realistic depth is about one to four.
- **A4 The advice experiment measures code production does not run.** `askAdvisor` is not routed (`/knowledge/ask`
  uses `askKnowledgeBase`), its classifier and disclaimer are English-only, the evaluation baselines score answers
  against themselves (all 1.0), no Bulgarian question or source label exists, and the corpus is about 22 Bulgarian
  documents. An 80-question Bulgarian holdout with recall@k is not feasible as written.

## What changed in the roadmaps

| Repository | First experiment as corrected | Measured by |
|---|---|---|
| Inkquisitor | I0 benchmark replaying read cap + planner with recorded causes; I1 typed selector behind an unused hook | recovered pairs **and prevalence**; parity; enumerator agreement; counted facts and calls |
| Inflect | F0′ fixtures; F1′ forward projection (now → now + N) with a reusable `reach` carrying witnesses and a truncation flag | oracle mismatches; reviewer-noise ratio against the expiry monitor; truncation reported on a capped fixture |
| Agrent | A0′ cut fixtures; A1′ additive completeness for depth **and** width, per-node depth | false-complete rate; query counts unchanged on uncut graphs; contract test |

## The library gate, restated

A repository has shown a measurable benefit from a reusable operation when an operation with a named contract (inputs,
outputs, completeness semantics) changed a counted metric against a frozen baseline on frozen fixtures, with every
existing test unchanged. When two repositories meet it for the same contract, compare the code. Extract only what passes
both fixture suites unchanged, in the form D6 allows.

## Correction found while executing A0′ (13 December 2026)

Finding C4's Agrent row, and A1 below it, say the 500-link level read has **no `orderBy`, so a width cut keeps an
arbitrary subset**. The source does declare no order, but the SQL Prisma 7 generates for it does: logged at
`a7ddddc376`, `findMany({ where, select, take: 500 })` on `LotLink` is sent as
`… ORDER BY "LotLink"."id" ASC LIMIT $3 OFFSET $4`. Prisma adds the primary-key order to a `take` read that declares
none. So the width cut was **deterministic but silent** — the first 500 links by id, every time — and the defect that
remains is the silence, which is what A1′ fixes. The same holds for `findInputLotsConsumedOnParcel`, with a twist:
because it also uses `distinct`, Prisma sends it with no `LIMIT` at all and applies `take: 500` in memory (#3504).
The cross-repository claim in C4 should be re-checked against generated SQL, not source, in the other two codebases
before it is counted as evidence there.
