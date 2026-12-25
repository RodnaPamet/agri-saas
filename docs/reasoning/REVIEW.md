# Adversarial review of the Tensor Logic roadmaps (13 December 2026)

> **Corrected in place on 24 December 2026.** An audit checked this review as the review had checked the plan, and found
> sentences in it that were not true. The text below is the corrected one; what each sentence said before is under
"Corrections (24 December 2026)", with one more on 25 December. The same text, apart from the notes about Agrent, is in
[Inkquisitor](https://github.com/RodnaPamet/Inkquisitor/blob/main/docs/reasoning/REVIEW.md), beside the decision on the
shared library ([DECISION.md](https://github.com/RodnaPamet/Inkquisitor/blob/main/docs/reasoning/DECISION.md)).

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
helped. The headline benchmarks are built so the baseline fails by construction; the timing gates sit on graphs of tens of
nodes, where a time is mostly noise; and the most important common defect in the three codebases, a **cap on a read whose
cut nobody is told about**, is only partly seen, while the plan reaches for tensor joins that each codebase already
performs as an ordinary semi-join or breadth-first walk. The plan does name some caps: Inkquisitor's 4,000-fact read,
Inflect's 2,000 edges, and Agrent's trace depth, the whole of its A1. It misses the direction of Inkquisitor's read, the
400-fact rule group, Agrent's 500 links a level and the depth of Inflect's mapping walk. Its first decisions were I1, F1
and A1. F1 is not feasible as written against the current schema, and nor is a later step, Agrent's A4. The corrected
roadmaps keep the structure and change the measurements and the scope of the first experiments.

## Cross-cutting findings

**C1. The benchmarks are circular.** Inkquisitor's positives are defined as "one old fact outside the newest 100 and
one new trigger". Newest-first scores 0 of 60 on them by definition, so "at least 6 extra out of 60" cannot fail and
measures the fixture generator. Agrent's "12-level" cases and Inflect's "last-support loss" cases have the same shape.
*Correction:* every gate should report a **prevalence** figure — how often the failure condition occurs on realistic book,
tenant or farm shapes — beside the count recovered on seeded cases, and the benefit is stated as conditional on it.
**None has a real one yet** (24 December 2026): Inkquisitor's is modelled, Inflect's is a share of its own invented
tenants, and Agrent's is unknown. A real figure needs real use.

**C2. Timed gates on tiny graphs measure noise.** "Five warmups, 30 runs, p95 −20%" on graphs of tens of nodes says more
about the machine than about the method. Only Inkquisitor's CLAUDE.md forbids a verdict resting on a wall clock it does not
control, and it still keeps load gates in time (a p95 under 300 ms). *Correction:* gates use counted work — queries,
comparisons, facts sent, model calls — and timing is reported, never gated. This replaced the plan's timed gates, and no
owner decision to do so is recorded. Inkquisitor has reported its planning time since 24 December 2026
(RodnaPamet/Inkquisitor#198), and Agrent what a trace costs since 25 December 2026 ([ROADMAP.md](ROADMAP.md)).

**C3. "Exact" is overclaimed.** The join is exact only once the relation it joins on is fixed. Inkquisitor's "related
predicate" is a table nobody has written (the Mira example joins an `EVENT` fact to a `KNOWLEDGE` fact;
`src/lib/sources/vocabulary.ts:73-93` has 19 predicates and no relation between them). *Correction:* the relation is a
named artefact with its own provenance and a named reader, and "exact" is claimed for the join over it only. (Inkquisitor's
was written by one engineer; nobody who edits fiction has read it yet: "The predicate relation" in
[its roadmap](https://github.com/RodnaPamet/Inkquisitor/blob/main/docs/reasoning/ROADMAP.md).)

**C4. Every repository has a cap whose cut the plan does not see, or sees in part.** This is the strongest reusable theme found:

| Repository | Cap | Defect |
|---|---|---|
| Inkquisitor | 4,000-fact read (`continuity.repository.ts:274`) | ordered `subjectElementId, statedAt ASC`: a cut loses whole later subjects by id and the **newest** facts of the boundary subject |
| Inkquisitor | rule sweep, 400 facts a subject (`rules.ts:370-392`) | keeps the **oldest** 400; the returned `cut` is never recorded (`continuity-check.ts:495-496`) |
| Inkquisitor | planner halving (`night-plan.ts:109-114`) | a subject of ≤100 facts halved for budget keeps the **oldest** half; the changed facts and every draft fact go first |
| Inflect | 2,000 mapping edges (`inherited-requirement-coverage.ts:174-193`) | reported (`truncated`), but `now` is hard-coded, so two instants cannot be compared; no explicit `orderBy` (see the correction below) |
| Inflect | mapping BFS (`mapping-resolution.ts:45-46`) | depth bound reached silently, no truncation marker |
| Agrent | `TRACE_MAX_DEPTH = 12` (`inventory.ts:1008`) | stopped silently until #3506 |
| Agrent | 500 links a level (`InventoryRepository.ts:256,266`) | a width cut was reported nowhere until #3506 (deterministic: see the correction below) |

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
- **I2 The rule sweep's subject cap is silent** (C4) — a breach of the repository's rule for bounded reads (a cut is named),
  independent of this plan.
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
- **F4 The 2,000-edge cap is evaluated at a fixed clock** (C4), so two instants cannot each get their own read; a
  projection must share ONE read between them. The mapping BFS has no truncation marker; inherited coverage is one hop, the BFS multi-hop.
- **F5 Overlap.** The expiry monitor, retention notifications, the readiness report's `missingEvidence` and control
  health already cover evidence-level expiry. The new value is the control-level "last support" join and its witness.
- **F6 F3 and F4 are blocked; F5 is not any more.** On 13 December no ERP books, VAT ledger, payroll (D1/D6), SAF-T, CRM
  handoff or audit snapshot receiver existed; `src/lib/modules/{crm,erp}` held manifests and preview fixtures only. The CRM
  handoff has been built since, and two of F5's gates read it. The reason still held for F3 and F4 on 24 December 2026
  (the audit's reading of inflect-compliance `5209ce82`, not checked again here).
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
  documents. So an 80-question Bulgarian holdout with recall@k could not be run as written on 13 December. It was built
  afterwards (#3589, #3596): 80 questions, all in Bulgarian. The plan's English questions, and those no source answers,
  were not in it. Since 25 December 2026 both exist, 20 of each, as drafts the owner has not read, and
  both were measured that day (`ROADMAP.md`, A4).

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

Finding C4 first said the 500-link level read has **no `orderBy`, so a width cut keeps an arbitrary subset**, and called
the Inflect cap nondeterministic for the same reason. The source does declare no order, but the SQL Prisma 7 generates
for it does: logged at `a7ddddc376`, `findMany({ where, select, take: 500 })` on `LotLink` is sent as
`… ORDER BY "LotLink"."id" ASC LIMIT $3 OFFSET $4`. Prisma adds the primary-key order to a `take` read that declares
none. So the width cut was **deterministic but silent**: the first 500 links by id, every time. The defect that remained
is the silence, which is what A1′ fixes. The same held for `findInputLotsConsumedOnParcel`, with a twist: because it also
used `distinct`, Prisma sent it with no `LIMIT` at all and applied `take: 500` in memory (#3504; that read is gone).
The Inflect read is the same shape on the same Prisma major and was not separately measured; its cap is reported
(`truncated`), so its remaining defect is the hard-coded clock. A cap's nondeterminism is a claim to check against the
generated SQL, not the source.

## Corrections (24 December 2026)

Found by the audit of the whole programme. Each is corrected above; this is what the text said before.

| Where | It said | Why that was wrong |
|---|---|---|
| Verdict, C2 | Timed gates contradict a rule in all three repositories' CLAUDE.md | Only Inkquisitor has the rule, and it keeps load gates in time. The other reason, noise, stands |
| Verdict, C4 | The silent cap is "missed in every repository" | The plan names Inkquisitor's 4,000-fact read, Inflect's 2,000 edges and Agrent's trace depth |
| Verdict | Two of the three first decisions, Inflect F1 and Agrent A4, are not feasible | The first decisions were I1, F1 and A1. A4 came later |
| C1 | "Every gate reports a prevalence figure" | It is what a gate should do. No gate has a figure from real use |
| C3 | The relation is a "reviewed" artefact | Inkquisitor's has no recorded reader |
| F6 | F3, F4 and F5 are blocked, with no CRM handoff | The handoff exists now, and F5 is part done. F3 and F4 stand |
| Verdict, C4, F4 | (Agrent's copy only) The caps are "often nondeterministic" and keep an "arbitrary subset" | Withdrawn on 13 December in a note at the end; the sentences themselves had stayed |
| A4 | The 80-question holdout is not feasible | It was built later; the English and no-source questions were not |
| Inkquisitor, I2 (25 December) | The silent cap breaks the repository's rule 4 | Rule 4 there is about author text. The rule is the one for bounded reads |

This is Agrent's copy. Inkquisitor and Inflect each keep their own.
