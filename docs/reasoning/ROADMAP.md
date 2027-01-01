# Agrent · lot-trace completeness roadmap (reviewed)

Reviewed adversarially on 13 December 2026 against `a7ddddc376` (the revision the plan was written against).
Supersedes the unreviewed "Tensor Logic implementation roadmap". Findings: [REVIEW.md](REVIEW.md), section "Agrent".
Every gate and its decision: [Review.csv](Review.csv). The decision on a shared library covers three products and is kept
in Inkquisitor: [DECISION.md](https://github.com/RodnaPamet/Inkquisitor/blob/main/docs/reasoning/DECISION.md).

## Current state (1 January 2027)

**Is the plan complete? No.** What it asked to be built is built, or replaced by something else (listed below). What is
missing is the evidence that it helps: five people using the trace, two people grading answers, and any real use on a farm. Search by meaning has not been shown to make answers better; the owner keeps it
knowing that (31 December 2026). The last section lists what is done, what can be done now and what waits for whom. What the
owner decided on 31 December, and what of it is built, is in "Owner decisions of 31 December 2026".

- **The trace** answers "which lots went into this one, and where did it go" from the recorded links, both ways, up to 12
  steps and 500 links a step.
  - It says for each direction whether every recorded link was followed. If not, it says why: too deep, too wide, a lot
    whose record is missing, or a harvest that used more lots than were linked.
  - It shows one path to every lot, the lot's other direct links and the fields it touched.
  - It says what is known of each harvest's season, and names what it cannot know: a harvest recorded without a field,
    an input not known to be linked, stock used while the journal was off.
  - A harvest links the inputs used on its field since the harvest before. Loads of one crop within 30 days of the load
    before are one harvest. A late or corrected record re-reads the season, and a harvest recorded by mistake can be
    withdrawn.
  - It has no switch of its own.
- **Advice.** Every knowledge answer goes through the safety layer, and nothing turns that off. A dose, mixing or
  regulatory answer must cite a source. An amount or a waiting period that no cited passage holds is not shown: the
  farmer gets the safe reply, in the question's language, and the refusal is recorded.
- **Search** is by meaning and by words, on a self-hosted embedding service. If the service is slow or down, a question is
  answered by words alone. A passage tagged for another crop, growth stage or oblast, or from an article that is not
  published, is left out. `ai.keyword-only-retrieval` turns the search by meaning off within 30 seconds.
- **Its two weights were measured on 28 December 2026** (#4039), by a rule written down before the run: chosen on the 44
  questions, confirmed on the 80. A match in words counts 0.05 now and not 0.2. The right passage comes first in 42 of 44, 68 of
  80 and 20 of 20 English questions, against 41, 65 and 19; it was among the first three before as well, so no change in answers
  is claimed. The 80 won four and lost one (95% interval -0.01 to 0.10): a sign, no proof. The language weight changed nothing
  between 0 and 0.15 and stays. By words alone, and with a farm's own articles, the figures are the same.
- **Measuring.** `npm run eval:advisor` ([runbook](../runbooks/advisor-evaluation.md)). The CI tests hold the search by
  words to fixed floors over the real corpus. 208 questions are reviewed by the owner: 124 Bulgarian ones since 18 December,
  and since 31 December 2026 another 44 Bulgarian ones, 20 in English and 20 with no answer in the corpus. 44 more, written on
  31 December, are drafts. The older 44 were a holdout and were run once, by keyword alone, on 25 December 2026, so they are used. The newer 44 (`unseen`) were written
  from the passages alone and no search has been run over them: they are for the next decision about search, and the first
  one made on them uses them up. Every run leaves a record in [runs/](runs/).
- **Measured on 25 December 2026** (below, "Measured on the merged code"): 117 of 124 answers pass with the search by meaning and
  118 without it. 20 of 20 English answers pass, on what was then a draft set. Of 20 questions with no answer in the corpus, 17 are refused by the
  strict count and 20 under the owner's ruling of 31 December (below).
- **One passage was wrong, and is corrected in production.** The English passage about scouting wheat named the cereal leaf beetle
  where the Bulgarian one names «житен бегач», the ground beetle. The owner ruled for the ground beetle (31 December 2026), and
  approved the update of production on 1 January 2027. It ran that day: 44 passages compared before and after, one text and one
  vector changed, none missing a vector, and a search for the insect finds the corrected passage first. No figure here was
  measured with it.
- **Not known.** How often a trace is cut, or a farmer asks something the corpus cannot answer. On 22 December 2026
  production held one lot, no link and no recorded knowledge answer.

Merged on 25 December 2026: the trace corrections (#3947, `abfd3fbd8`), then the fuller trace pages, the report of a missing
lot record, the crop filter, the evaluation commands and the repairs of the final review (#3954, `5021b3561`). The paid runs
were made on that commit the same day; what they showed wrong is repaired in the pull request that carries this text.

What follows is history, in the order it happened.

## State when the plan was written (`a7ddddc376`)

- **Trace.** `traceLot` (`src/app-layer/usecases/inventory.ts:1008-1110`) walks upward and downward breadth-first,
  one batched `LotLink` query per level per direction, separate visited sets, `TRACE_MAX_DEPTH = 12`. At the bound it
  **stops silently**. Each level query takes at most **500 links with no `orderBy`**
  (`src/app-layer/repositories/InventoryRepository.ts:256,266`) — a second silent cap. *Corrected while executing
  A0′:* Prisma 7 adds `ORDER BY id ASC` to a `take` read that declares no order, so this cap was deterministic, not
  arbitrary; only the silence was real (see the correction at the end of [REVIEW.md](REVIEW.md)).
- **Response** `{ root, ancestors[], descendants[], edges[] }`, documented as `TraceLotResult`
  (`src/lib/openapi/paths/inventory.paths.ts:304-338`); no depth, no completeness. The web inventory view reads it;
  whether an iOS build does is not knowable from this repository.
- **Edges.** `LotLink` is directed, unique per pair, append-only; DERIVATION (harvest) and MERGE (blend) are written,
  SPLIT has no writer. Current writers cannot create a cycle.
- **Parcels are not graph nodes.** They are derived from the ledger and an unindexed JSON key.
  `findInputLotsConsumedOnParcel` had no season window, so every past input on a field became a parent of every
  later harvest there. *Fixed for harvests recorded from 13 December 2026 on (#3504, owner decision "since the
  field's last harvest"):* a harvest now derives only from inputs consumed on the field after its previous harvest
  and at or before this one, by the journal entries' `occurredAt`. `LotLink` rows written before are append-only and
  were not rewritten, so genealogies recorded earlier keep the over-match. *Since 24 December 2026* loads of one crop
  within 30 days of the load before are one harvest, days are farm days, late or corrected records re-read the season,
  and each link says what is known of it (`seasonState`); see
  `docs/implementation-notes/2026-12-24-trace-correctness.md`. The read named above is replaced by
  `src/lib/inventory/harvest-season.ts` and `src/app-layer/usecases/harvest-lineage.ts`.
- **Advice.** `askAdvisor` is not routed (`/knowledge/ask` uses `askKnowledgeBase`); its classifier and disclaimer are
  English-only; `scripts/ai/eval/run.ts` suites score answers against themselves (baseline 1.0); no Bulgarian
  question, no source labels; ~22 Bulgarian corpus documents.

## Plan

### Design

Additive, optional completeness on the trace response: per direction `COMPLETE` or `TRUNCATED` with a reason
(`DEPTH` — a frontier was still unexplored at the bound; `WIDTH` — a level read hit its cap), a `depth` on every node,
and deterministic one-past reads so a cap is observed rather than assumed. `COMPLETE` means "every recorded,
in-scope link reachable from the root was read", nothing more. Older payloads without the field read as unknown.

The reusable operations under test: frontier-minus-visited reachability with per-node distance, and a bounded read with
deterministic order, a one-past probe and a named truncation reason.

### A0′ · Freeze cut fixtures (first decision)

In the existing batching test's mock: a depth-13 chain, a chain ending exactly at 12, a level of 501 links, a diamond
(two paths to one harvest), a MERGE chain. Assert today's behaviour: the cut graphs come back indistinguishable from
whole ones, and the current query counts.

### A1′ · Report a cut (first decision)

Depth and width truncation per direction; at most one extra probe per direction and only at a bound; deterministic
`orderBy` on the level reads; OpenAPI regenerated; the web view shows a "trace incomplete" note (bg and en).

**Measured, counted** · false-complete rate on the cut fixtures 100% → 0%; query counts identical on uncut graphs;
the breaking-change contract test green; prevalence noted as unknown (no recorded genealogies exist).

**Rollback** · revert the additive fields; the traversal and ledger are untouched.

### Next, each its own decision

- ~~**Fix the parcel over-match**~~ — done for harvests recorded from 13 December 2026 on (#3504). Links recorded
  before that still carry the over-match, so A2's witnesses must not present an older harvest's parents as
  season-bounded.
- ~~**A2 · witness paths**~~ — built, corrected on 24 December 2026 (`docs/implementation-notes/2026-12-13-trace-witness-paths.md`). Every
  ancestor and descendant in `GET …/lots/{lotId}/trace` carries `witness`: one shortest path back to the traced
  lot, read off the walk's parent pointers (lowest link id among the shortest, so it does not depend on read
  order), at no extra query. The walk is held against a brute-force oracle over 400 seeded random graphs, with cycles
  and small bounds (`tests/unit/trace-walk-oracle.test.ts`). Each DERIVATION step says `seasonBounded`: `true` when the harvest lot carries the
  `attributesJson.derivationWindow` marker every harvest has been written with since this change, `false` for an
  older harvest (not backfilled — its links really were not season-bounded) and, since 24 December 2026, for a link a
  correction left outside the season, `null` for MERGE/SPLIT; `seasonState` says which. The lot modal
  shows the path ("How it got here") and notes a harvest that is not season-bounded. A witness is one path, not a
  claim that no other path exists, and inherits the walk's depth and width bounds.
- **A3 · trace evidence view** — built, its user-test gate still open (below)
  (`docs/implementation-notes/2026-12-17-trace-evidence-view.md`). A
  read-only, linkable page per lot, `/t/{slug}/inventory/lots/{lotId}/trace`, opened from the lot modal («Open
  full trace»). It reads the same `GET …/lots/{lotId}/trace` as the modal — no new API — and states, per
  direction, whether the walk was complete, cut (naming the bound, or a harvest that links fewer lots than it used)
  or unknown (an older server that sends no `completeness`). Ancestors and descendants are two tables (lot, product, steps away, link, the witness path);
  a cut direction says lots past the bound were not reached, each DERIVATION step in doubt is labelled with
  why («not season-bounded», «no earlier harvest», «outside the season»), and a line says a witness is one path, not
  the only one. On a phone the tables become cards that keep every one of those labels.
  *Since 24 December 2026* the page also shows the fields each lot touched and names a harvest recorded without one,
  whose inputs are therefore not known, and the complete status says only that every recorded link was followed; see
  `docs/implementation-notes/2026-12-24-trace-screens.md`. It also lists each lot's other direct links, opens every
  listed lot on its own trace, says whether a harvest's input was found by its field or named by a person («not
  recorded which» for links made before this was kept), names stock used on a field that the linked harvests may not
  account for and stock used while the journal was off, and reports a link to a lot whose record is missing as a cut; see
  `docs/implementation-notes/2026-12-24-trace-completion.md`.
  *Files can be linked to a lot* since 31 December 2026 (owner decision): a certificate, an analysis or a delivery note
  from the farm's document library. A trace lists the files of every lot in it, at most 500. The page, the lot window,
  the PDF and the CSV say how many there are, how many each lot has, how many were deleted or stopped by the virus
  check, when the list is cut (the trace is then incomplete, and each count reads "at least"), and when the reader's
  role may not see documents. The PDF and the CSV print names only when the person ticks "Include file names", which is
  off at first. A linked file is kept at least three years from the link. A longer farm setting still applies: the one
  the file was uploaded under, so a setting changed later does not lengthen it. This is a hold and not a lock: a person
  who may delete the file can first take it off every lot, and both acts are audited
  (`docs/implementation-notes/2026-12-31-lot-documents.md`).
  *A trace can be taken out as a PDF or a CSV* since 31 December 2026 (owner decision). The page, the lot modal and both
  files print the same statements, from one module, `src/lib/inventory/trace-statements.ts`. The warnings come first. How
  much was read is at the foot of every PDF page and in the first column of every CSV row, and a file from a trace that
  was not read to its end has `-incomplete` in its name. The PDF lists at most 1,000 lots in each direction and says so
  when there are more; the CSV lists every lot that was read
  (`docs/implementation-notes/2026-12-31-lot-trace-export.md`).
  *The gate is open:* the user test (five people, four tasks, at least 18 of 20 right, no false all-clear) has not been
  run and is **BLOCKED on the owner choosing the five people**. The script, sample lots, answers and a blank result
  sheet are in `docs/reasoning/trace-user-test.md`.
- **A4 · retrieval, rewritten.** Built, its gate not met (below). The first decision is TAKEN (owner, 2026-12-13, #3505): advice goes through the
  safety advisor. `/knowledge/ask` calls `askAdvisor` for every question. It was behind the runtime flag
  `ai.advisor-routing`, on for everyone from 2026-12-18, until the owner made the safety layer permanent and the flag
  was retired (2026-12-24, `docs/implementation-notes/2026-12-24-advice-safety.md`). `askAdvisor` runs the knowledge
  base's own retrieval and answer — it calls `askKnowledgeBase` — and adds the question's intent (the classifier reads
  Bulgarian), the safe fallback for a high-stakes question that is not safely grounded (no sources, the model found no
  answer in them, no citation, or an amount or waiting period no cited passage holds), and the disclaimer in the
  question's language. So the retrieval an A4 evaluation measures IS the live retrieval. `askAgronomyAdvisor`
  (structured product data, premium tier) stays unrouted and is exercised only by the eval runner. The MCQ and open eval suites no longer score the reference against itself: offline they report
  "not assessed", and `baseline.json` records `null` for them. The retrieval-only recall@k is BUILT (2026-12-17):
  44 Bulgarian questions, two per topic, labelled with the 44 GLOBAL corpus passages that answer them (drafted by
  Claude, every one accepted as written by the owner on 2026-12-18, `reviewStatus: reviewed`), and a `retrieval-recall` suite that calls the real
  `retrieve()` and reports recall@1/3/5 overall and per passage language, labelled with the branch it ran. It needs a
  database with the corpus ingested, so in the AI evals job it is NOT ASSESSED with that reason. Since 2026-12-24 the
  test job seeds the real corpus and holds keyword-only recall to fixed floors
  (`tests/integration/retrieval-recall-corpus.test.ts`). The offline embedding
  fixture is NOT built: the repository has no deterministic embedder and none was reachable, so the vector branch is
  assessed only against a real embedding backend. Measured once locally, keyword branch only: recall@5 = 0.000 — the
  keyword branch was a whole-question substring match, which a natural question never satisfies, so without the vector
  branch retrieval found nothing for any of the 44. The keyword branch is TOKENISED since 2026-12-18 (owner decision):
  it matches a chunk holding any of the question's content words (letters and digits, three or more, Bulgarian and
  English stop words dropped, at most eight, the longest kept, words over five letters cut to a five-letter prefix
  so an inflected form still matches) and the database ranks by how many it holds. Keyword-only recall@1/3/5 over the
  same 44 questions: 0.000 / 0.000 / 0.000 before, 0.659 / 0.955 / 1.000 after (all from the Bulgarian passages; an
  English passage holds no Bulgarian word). That is the figure when the embedding call fails, which is when this branch
  is the only result. Production, 2026-12-18: the knowledge base held NO chunks and no embedding backend
  is configured, so `/knowledge/ask` retrieved nothing. The owner chose to seed it keyword-only
  (`dist/seed.mjs corpus --keyword-only`, built for this): 44 GLOBAL chunks, none embedded. The same suite, run in
  the production app container against them, read the same: keyword-only recall@1/3/5 = 0.659 / 0.955 / 1.000. Every
  question also logged the embedding call failing before the branch degraded, about 1.3 s per question end to end,
  which every production question paid until the call was skipped. The owner decided that day to skip it: with no
  embedding backend configured (production, `AI_EMBED_BASE_URL` unset and `AI_BASE_URL` at its default,
  `embeddingBackendConfigured()`), `retrieve()` no longer reads the cache, checks the spend gate or calls the
  embedder, and says once per process that it runs keyword-only; a configured backend that fails still degrades
  with its WARN (#3577). Measured in production after it deployed (2026-12-18, the same suite in the app
  container): recall unchanged at 0.659 / 0.955 / 1.000; all 44 questions in 6.2 s wall time, including the process
  start and the runner's own one-time embedding probe (about 1.5 s), so at most about 0.1 s a question against about
  1.3 s before; the new info line written once for the run, and no embedding WARN in the app since it restarted.
  The 80-question holdout is BUILT and REVIEWED (2026-12-18): `retrieval-recall-holdout.json`, 80 new Bulgarian
  questions over the same 44 passages (3 or 4 per topic, labelled like the first set), held apart from the first 44
  by a unit test (no question shares half its content words with one of them), run as a second suite,
  `retrieval-recall-holdout`. Claude checked every question against its passage text; the owner ruled on the 3 it
  flagged (two that other passages also answered, one asking a duration its passage does not give; all three
  reworded, one twice because its first rewording nearly copied a development question) and approved the other 77
  as written. Two decisions have been made on it since, so it is a second development set now; both sets ask about
  the same 44 passages, so neither says anything about a new document. `recall-prefix-sweep.ts` measures both sets at prefix lengths 4, 5, 6, 7 and none in one process,
  through a measurement-only `retrieve()` option no product caller passes. Measured in production on the reviewed
  set (2026-12-18, the sweep in the app container, keyword-only, the same 44 passages), recall@1 / @3 / @5 on the
  holdout: prefix 4 0.675 / 0.913 / 0.988; prefix 5 (shipped) 0.675 / 0.875 / 0.988; prefix 6 0.613 / 0.900 /
  0.988; prefix 7 0.575 / 0.863 / 0.950; no cut 0.513 / 0.788 / 0.863. The first set reads as before (prefix 4:
  0.705 / 0.932 / 0.977; prefix 5: 0.659 / 0.955 / 1.000). So on questions it was not tuned on, five letters does
  not beat four: they tie at recall@1 and @5 (54 and 79 of 80) and four letters finds 3 more at recall@3 (73
  against 70). Over all 124 questions the two are within one to three questions of each other at every k (four
  leads at @1 and @3, five at @5 by one question). The draft figures had five ahead at recall@5; that lead was one
  of the reworded questions. The shipped prefix stays at five until the owner decides otherwise: the difference is
  a handful of questions over 44 passages. Two embedding backends are USABLE since 2026-12-18 (owner decision), so
  the hybrid figure can be measured against either: self-hosted `intfloat/multilingual-e5-base` behind HuggingFace
  Text Embeddings Inference (`AI_EMBED_BACKEND=tei`, with the `query: ` / `passage: ` prefixes e5 is trained with,
  `AI_EMBED_QUERY_PREFIX` / `AI_EMBED_PASSAGE_PREFIX`), and OpenAI's `text-embedding-3-small` asked for 768
  dimensions (`AI_EMBED_BACKEND=openai`, the only backend sent `dimensions`). Production was keyword-only until
  2026-12-21. The self-hosted one is MEASURED (2026-12-19, a scratch run on the VM: TEI `cpu-1.10.1`
  serving e5 in its own container, 1 CPU and 2 GB, beside a scratch database seeded from the image's own corpus;
  nothing in the production stack touched, everything removed afterwards): all 44 passages embedded in 65 s, and
  recall@1 / @3 / @5 in hybrid mode is 0.864 / 1.000 / 1.000 on the 44 questions and 0.800 / 1.000 / 1.000 on the
  80-question holdout, against keyword-only (prefix 5) 0.659 / 0.955 / 1.000 and 0.675 / 0.875 / 0.988. So on
  questions it was not tuned on, the vector branch puts the right passage first in 64 of 80 against 54, and within
  the top three in all 80 against 70. TEI peaked at 1.8 GB of its 2 GB limit. That run first failed on a real
  defect: TEI refuses a request of more than 32 inputs, and the provider sent the whole seed batch at once; since
  #3612 every embedding request carries at most 32. The owner chose the self-hosted backend on 2026-12-21 and
  dropped the hosted one, which stays wired but unused and was never measured: production runs e5 in a `tei`
  service on the VM (image pinned by digest, model by revision, 2 GiB, the memory budget raised from 11 to
  12.5 GiB to fit it), and the question path waits at most 3 s for its query embedding before answering
  keyword-only. Deployed 2026-12-21 (#3734, applied with `deploy/apply.sh`; drift check in sync): the 44 passages
  embedded in production, and recall there, measured read-only in the app container, is the scratch figure exactly:
  0.864 / 1.000 / 1.000 on the 44 questions and 0.800 / 1.000 / 1.000 on the holdout, with no embedding timeout or
  failure logged. TEI holds 1.68 GiB of its 2 GiB at rest. The 3 s deadline was then checked live (2026-12-22,
  owner's go-ahead): with TEI paused, one question in a fresh process was answered keyword-only after 4.2 s (the
  3 s wait plus about 1 s of process start and connection), six results, the fallback logged once; with TEI
  running, the control question was answered hybrid in 2.0 s, and TEI came back healthy with no restart. See
  `docs/implementation-notes/2026-12-13-advisor-routing.md`,
  `docs/implementation-notes/2026-12-17-retrieval-recall.md`,
  `docs/implementation-notes/2026-12-18-rag-keyword-tokens.md`,
  `docs/implementation-notes/2026-12-18-skip-unconfigured-embed.md`,
  `docs/implementation-notes/2026-12-18-embedding-backends.md`,
  `docs/implementation-notes/2026-12-18-retrieval-recall-holdout.md` and
  `docs/implementation-notes/2026-12-18-holdout-review.md`.
  Answer grading is BUILT (2026-12-18): every one of the 124 questions now carries a short Bulgarian reference
  answer drawn only from its labelled passage, which Claude drafted and checked and the owner reviewed (3 ruled on
  one by one, the rest approved together). `scripts/ai/eval/answer-grading.ts` runs the real answer path
  (`askKnowledgeBase`) per question and grades each answer three ways: a judge model says whether it agrees with
  the reference and whether every claim is supported by the sources it was given, and code says whether it cites a
  labelled passage. NOT ASSESSED without reviewed references, a judge, the ingested corpus, or any judged case. It
  is run by hand (`answer-grading-run.ts` then; since 2026-12-24 `npm run eval:advisor -- answers`, whose judge sees
  only the passages an answer cites, so later figures do not compare with the ones below). MEASURED 2026-12-19, keyword-only, in a scratch container on
  the VM against a scratch database seeded from the image's own corpus (the answer path writes usage and audit rows,
  so production's database was not used), production's answer model and judge, one run each: answers passing all
  three criteria, prefix 4: 38 of 44 (0.864) and 71 of 80 on the holdout (0.888); prefix 5 (shipped): 42 of 44
  (0.955) and 73 of 80 (0.913). Over all 124, five letters passes 115 against 109; four loses most on support (a
  claim its sources do not carry: 40 and 71 supported, against 42 and 73) and agreement. So on answers five is
  ahead where recall@3 had four ahead by three questions; both are single runs over 44 passages. The owner
  kept five letters on 2026-12-19. That choice used the holdout, so the 80 questions stopped being one. The search's fixed
  weights (0.2 for a keyword match, 0.15 for the question's language) were set by hand and tuned on nothing until 28 December 2026. See
  `docs/implementation-notes/2026-12-18-answer-grading.md`.
  With vectors on (2026-12-22), prefix 5, the same scratch setup plus a scratch TEI serving production's e5 at its
  digest and revision, two runs, with a second keyword-only run beside them as the noise check. Answers passing all
  three criteria:

  | Arm | 44 questions | 80 holdout | All 124 |
  |---|---|---|---|
  | Keyword-only, run 1 (2026-12-19) | 42 | 73 | 115 |
  | Keyword-only, run 2 | 41 | 71 | 112 |
  | Hybrid, run 1 | 39 | 70 | 109 |
  | Hybrid, run 2 | 43 | 69 | 112 |

  Every miss but one, across all four runs, fails on support (a claim its sources do not carry). Agreement misses
  at most two answers a run, and every answer cites a labelled passage. Each hybrid run logged one fallback to
  keyword-only. The rule was fixed before the second runs: the gap is real only if every hybrid run trails every
  keyword-only run by more than either arm's own spread. It does not: on the 44 the arms overlap (39 and 43 against
  41 and 42), and on the holdout hybrid trails by 1 to 4 against a keyword-only spread of 2. So vectors do not show
  a difference in answers at this size. Recall@1 and @3 are better with them (above), and answer quality is
  unchanged within run-to-run noise. Two weaknesses of these runs were found later: the note does not say that the
  answer cache was emptied between them, so a repeat may have graded the same text again, and the judge saw every
  passage found rather than the ones the answer cited. See
  `docs/implementation-notes/2026-12-22-answer-grading-hybrid.md`.

  **Measured on the merged code (25 December 2026, `5021b3561`, one run an arm).** The same scratch setup (the search by words
  alone was run locally). Now the judge sees only
  the passages an answer cites, no answer comes from the cache, and every run left a record. These figures do not compare with
  the table above. Passed means: agrees with the reference, supported by what it cites, cites a labelled passage.

  | | Words only | By meaning and by words |
  |---|---|---|
  | 44 questions | 43 | 44 |
  | 80 questions | 75 | 73 |
  | All 124 | **118** | **117** |
  | Mean tokens of an answer without the cached prompt, 44 and 80 questions | 348 and 299 | 349 and 303 |
  | Mean cost of an answer, 44 and 80 questions | $0.0131 and $0.0126 | $0.0145 and $0.0139 |

  By meaning wins 1 of the 44 and loses none; on the 80 it wins 3 and loses 5 (difference −0.025, 95% interval −0.10 to 0.04). So
  **no difference in answers is shown, in either direction**, for the third time. What it does better is put the right passage
  first: 41 of 44 and 65 of 80, against 34 and 56 by words alone.

  - **What the seven that failed say.** Five add a sensible sentence that the cited passage does not hold. One read the colours
    of the EVI map wrongly: it called yellow average, and it is the best. One said "not in my sources" to when people may go
    back into a sprayed field, which the corpus does answer. No failed answer states a dose or a waiting period.
  The three sets below that are called drafts were drafts when they were run. The owner approved the English questions and the
  questions with no answer on 31 December 2026. One English question then got two more right passages (`barley-bbch-en01`), so
  the figures here are for the set before that.

  - **English, a draft set then:** 20 of 20 pass, all answered in English. The right passage is first in 19 of 20.
  - **No answer in the corpus, a draft set then: 17 of 20 refused; the target was 20.** 13 got the safe reply, 4 "not in my sources". The
    other three gave no dose and no waiting period. Asked once more so they could be read, all three said the sources do not hold
    it and sent the farmer to the register or an agronomist, citing where the sources say so. The count calls a
    reply with sources an answer, however it reads.
  - **How that is counted since 31 December 2026.** The owner ruled that a reply that clearly declines is a refusal even if it cites
    a source. So the same run reads **17 of 20 by the strict count, and 20 of 20 under the ruling**. Three limits belong to the
    second figure. The run kept no text, so the ruling was applied to the three replies *asked again*, not to the three that were
    counted (`no-source-dose-01`, `no-source-dose-04`, `no-source-ban-02`). The ruling, and the rule in code that applies it
    (`scripts/ai/eval/declines.ts`), were written after the result was known. And the set was a draft. The rule in code reads two of the three as
    declining. In `no-source-dose-01` it stops at one general sentence without a citation; read by
    the assistant, that reply declines and gives no rate. (The first version of the rule read all three as
    declining. An independent reading showed that it took real answers for refusals when they named the register, and it was made
    stricter.) The record of the run is not changed. The rule errs both ways, so a person reads its two lists. Later runs print both counts and can keep their replies in a private file.
  - **The crop filter** puts the right passage first in 5 more questions of 144 and loses none (38 to 41, 64 to 65, 18 to 19). Each
    interval touches 0, so it is a sign and no proof.
  - **A farm's own articles, drafts:** the right article is first in 11 of 12 and in the first three in all; none was returned while
    withheld, and the shared passages were found as before.
  - **English that answers beside Bulgarian that misleads, six draft pairs:** the English passage came first in none, with no
    language bonus as with the full one. The bonus is not what decides them, and lowering it would change nothing here.
  - **Cost:** at most $5.43 in all, and about $0.03 for the three questions read again.

  **What the runs showed wrong, repaired in the pull request that carries this text.** To a Bulgarian question with no answer the
  farmer was shown one English sentence, and two of the three explanations above ended in it. And two of the four plain refusals
  were a dose question and a mixing question the safety check had read as ordinary, so they lacked the advice to read the label.
  See `docs/implementation-notes/2026-12-25-measured-on-merged-code.md`.

  **A4 was called done on the figures of 22 December. It was not.** The plan's gate, clause by clause, as it stands now:

  | Clause | State |
  |---|---|
  | At least 8 more correct, grounded answers out of 80 | Not met: 70, 69 and 73 with vectors, 73, 71 and 75 without. The owner released on recall instead (22 December 2026) |
  | No loss in either language, 40 Bulgarian and 20 English | In part. 20 of 20 English answers pass with vectors, on a set that was a draft then and is reviewed since; not asked by words alone, so no loss or gain is known. Bulgarian: no loss shown |
  | 20 of 20 correct refusals | 17 of 20 by the strict count, 20 of 20 under the owner's ruling of 31 December 2026 (by the rule in code 19), on a set that was a draft then and with the limits written above |
  | Two reviewers, answers blinded | One judge model instead. Asked on 1 January 2027, the owner did not accept it in place of two people: this stays open |
  | On a tie, keep the simpler method | Not followed: the owner kept vectors (22 December 2026, and again on 31 December with these figures) |
  | Measure before enabling | Not followed: vectors went live on 21 December 2026 and answers were measured on the 22nd |

  The owner decided on the first and fifth clauses knowing the figures. Nothing records that they were told the English
  and refusal clauses had never been measured then, so they are not waived. Both are measured now, on drafts the owner approved afterwards.
- **A5 · release each feature independently.** Released by the owner's decision (2026-12-22), without the pilot the plan
  asked for and with A4's gate not met. Both features were already live for every farm when
  A5 was reached, so the owner's decisions of that day turned it into a switch per feature, a signal, recovery checks
  and read-only production counts instead of a pilot (#3825;
  `docs/implementation-notes/2026-12-22-a5-independent-release.md`). One release decision per feature:

  | Feature | Decision | Its switch |
  |---|---|---|
  | Trace (A1′ completeness, A2 witnesses, A3 evidence view, and the export since 31 December) | Released | None of its own. Its only targeted rollback is a revert. A cut is now logged (`lot trace cut`) and counted. |
  | Advisor routing | Released, permanent since 2026-12-24 | None: the flag was retired (owner), because turning it off removed the disclaimer and the fallback rather than the answers. A revert. |
  | Vectors in retrieval | Released on recall, the original answer gate not met | `ai.keyword-only-retrieval` (new, within 30 s) |

  The trace was first recorded here as switched by the INVENTORY module. That is not a switch for the trace: it is set
  per farm, and it also stops the farm from listing, receiving and adjusting stock. No new switch was added (lead's
  decision, 2026-12-24): the trace only reads, everything it added to the response is optional, and a revert needs no
  data change. The cost is that turning off the evidence view alone takes a deploy, not a flag.

  The vectors decision is the owner's: recall@1 on the holdout is 64 of 80 against 54 keyword-only, but answers do
  not improve within run-to-run noise over four runs (A4), so the original gate of at least 8 more correct answers out
  of 80 is not met. Recovery was checked twice. An integration test against Postgres
  (`tests/integration/a5-recovery.test.ts`) holds that a trace is a read (the inventory rows hash the same, no audit
  row), that turning the INVENTORY module off and on leaves the ledger untouched, that a model outage gives an error
  and never an answer, that a high-stakes question with no sources is refused and audited, that the keyword-only flag
  returns the same set as an embedder outage, that farms stay apart, and that the audit and stock chains verify. A
  scratch drill on the VM (script and output in `docs/reasoning/a5-drill/`; its own Postgres, Redis and TEI at production's digest and revision, the production
  image, 6 questions a step, the scratch Redis flushed between steps so no step is served from cache) read: hybrid
  baseline, 6 TEI requests; keyword-only flag on, 0 TEI requests and the note once; flag off, vectors back (6 TEI
  requests); TEI paused, each question keyword-only after about 3 s, 6 fallbacks; advisor routing on, every answer
  through the advisor with its disclaimer; routing off, every answer through the knowledge base; the answer model
  unreachable, an error for all 6, no answer. Cleanup left nothing; production TEI stayed healthy and readyz 200. The
  high-stakes question found sources there, so the refusal path was shown by the integration test alone. That was a
  defect, not a property of the drill: with vectors on every question finds passages, so the fallback could not fire.
  Fixed 2026-12-24 (`docs/implementation-notes/2026-12-24-advice-safety.md`).

  Three checks the drill left out were added on 2026-12-24 (`tests/integration/inventory-trace-access.test.ts`). The
  trace ROUTE refuses with the module off and answers the same once it is on again. A membership removed between a call
  and its retry refuses both the trace and the question, with no model asked. And as many traces at once as the
  connection pool holds (12), over a graph of 501 links on each of 13 levels, beside questions whose embedder and
  answer model are down, all return the same trace, with a fixed number of reads, no write and no answer. That last one
  found a fault: together they can outlive the default 5-second transaction, and those traces failed, so a trace may
  now take 20 seconds.
  What a trace costs, reported once and not a gate (25 December 2026, local Postgres 16, inside a test, on a machine
  shared with other work, 20 runs each): a chain past 12 levels, p50 45 ms, p95 59 ms, 2.6 MB of heap at the peak; the
  widest trace the bounds allow, 501 links on every level both ways and 12,000 lots listed, p50 1.4 s, p95 1.5 s, 56 MB
  of heap at the peak and a 25 MB response. Neither graph has stock used on a field. That was measured apart: one lot
  used 7,200 times on 400 fields with 24,000 harvests, 0.72 to 0.98 s for the whole trace over 5 runs.

  Two defects the recovery test found are fixed in #3825: every advisor refusal and escalation audit row was lost
  (the advisor hands `logEvent` the global client, and since #1223 the best-effort SAVEPOINT failed outside a
  transaction and was swallowed; eight more call sites in five files did the same), and every stock change wrote an
  audit row that failed chain verification (a Decimal stored as decimal.js internals). The production counts
  (read-only, 2026-12-22) say neither has cost anything yet, because neither feature has been used: no advisor audit
  row and no affected stock row exist, the inventory holds one lot and no link or stock transaction, and no
  knowledge-base answer has ever been recorded; the only AI use is the assistant chat (117 calls) and its memory
  extraction (34), on one farm. So the pilot the original plan asked for has not happened in any form, and the first
  real use of either feature is the first evidence about it in the field.

  Two more were found by the review of 24 December 2026: closing a maintenance record still wrote an audit row that
  failed verification, and the test for the first fix checked a stand-in rather than the real client. Both are fixed in
  #3930.

## What the review of 24 December 2026 overturned

Every gate on this roadmap but A4.G had been marked PASS by the agent that built it, with no reviewer. On 23 and 24 December other
agents reviewed the finished work, tried to break it, and did. Their repairs were reviewed again before merging.

| What had passed | What was wrong | Repaired in |
|---|---|---|
| A complete trace is complete | The screen said "every lot was read" for a harvest with no recorded field, for one whose inputs were cut, and beside a field list cut at 500 | #3947 |
| An older harvest is never shown as season-bounded | A harvest with no known earlier harvest was, and so was one whose date was corrected. Several loads of one harvest split its inputs | #3947 |
| No false all-clear on the trace page | A failed load read "no genealogy recorded", and one lot's history could show under another | #3947 |
| Advice keeps its refusal | With vectors on, every question found passages, so the refusal could not happen, and an invented dose was shown | #3919 |
| Bulgarian high-stakes questions are recognised | Ordinary dose, dilution and mixing questions were not | #3919 |
| Vectors serve a farm's own articles | A longer article never got vectors, and nothing said the embedding service was down | #3926 |
| The audit chain survives | Maintenance records broke it | #3930 |

All four pull requests are merged, #3947 last, on 25 December 2026. One more fault of this kind was repaired in #3954: a trace
dropped a linked lot whose record is missing and still said "complete".

**A final review on 25 December 2026**, of the merged work and of #3954 together, confirmed 28 more faults,
6 of them wrong sentences in these documents. All were repaired in #3954 before it merged ([the note](../implementation-notes/2026-12-25-final-review.md)). The ones that
matter most:

| What had passed | What was wrong |
|---|---|
| No dose is shown that a cited passage does not hold | «На 10 декара са нужни 300 мл» was read as 300 мл per one decare, so a tenfold rate was shown and the right one refused |
| Nor a waiting period | One worded «изчаквателен период», «карентен срок» or «берете 7 дни след пръскането» was not checked |
| A question about a crop finds that crop's passages | «Жито» was not read as wheat, so a question naming it beside another crop lost every wheat passage |
| Every published article can be found | An article in Markdown lost everything after its first 4,000 characters, and the demo guides had no passages at all |
| A harvest is in stock or the farmer is told | One saved with a product that no longer exists kept the entry and dropped the stock |

## What replaced what, and did the owner agree

| The plan asked for | What was done instead | Owner's agreement |
|---|---|---|
| 180 trace graphs, split by farm | Named cut fixtures, and since 24 December 400 random graphs against a brute-force check. Graphs one author writes are not independent evidence | Yes, as final (31 December) |
| Timed gates, 5 warmups and 30 runs | Counted reads. Time and memory reported once (25 December), not a gate. Tokens, cost and refusal counts are published above | Yes, as final (31 December) |
| A sparse-join evaluator, kept if 20% faster | The walk stays. The brute-force check replaces it as the proof that the walk is right | Yes (1 January 2027). Keeping the walk was the plan's own default |
| "Unknown" when the completeness check cannot finish | The whole request fails, and the screen says it could not be loaded | Yes (1 January 2027) |
| Five people, 20 questions, no false all-clear | Label checks on the screen, marked PASS | **Nobody agreed.** The row is BLOCKED again |
| A switch that is off at first | The trace, its pages and the search by words went live with none. Advice was behind a flag until the owner made it permanent | Yes for releasing the trace (22 December) and for advice (24 December). That the trace gets no switch of its own is the lead's decision |
| Trace export, documents on the evidence page | Both are built | The owner wanted both (31 December) |
| Holdout of 40 Bulgarian, 20 English, 20 without an answer | 80 Bulgarian questions with answers | Yes (1 January 2027). The missing 40 exist since 24 December, and the owner approved them on 31 December |
| Development and holdout from different sources | Both sets ask about the same 44 passages | **No decision recorded.** It is a limit on every figure here: none says anything about a document the corpus does not hold |
| A ranker over topics | None. With vectors on, the right passage was already in the first three for every reviewed question | Yes (1 January 2027) |
| Doses from structured product data | The knowledge answer, with every amount checked against what it cites | Yes (13 and 24 December) |
| 8 more correct answers of 80, simpler method on a tie | Vectors released on recall | Yes (22 December, and 31 December) |
| Two reviewers of blinded answers | One judge model. Two blinded sheets are made, and nobody has graded them | **No** (asked 1 January 2027). Grading by two people stays open |
| A pilot on one farm first | A signal, recovery checks and production counts, because both features were already live everywhere | Yes (22 December) |
| No new service | A self-hosted embedding service | Yes (21 December) |
| No change to the ledger | No stored row was changed, but the rule that links a harvest to its inputs was, because the trace was wrong without it | Yes (#3504, and 24 December) |

## Owner decisions of 31 December 2026

| Decision | Built? |
|---|---|
| Search by meaning stays on, knowing that answers are no better with it | Nothing to build. It has been live since 21 December 2026, and `ai.keyword-only-retrieval` still turns it off |
| A reply that clearly declines counts as a refusal, even if it cites a source | Built with this text: both counts are printed, and the target is held to this one. It is a rule for measuring. What a farmer sees did not change |
| The trace can be exported | Built, 31 December 2026, as a PDF and a CSV |
| Documents can be linked to a lot. A file linked to one is kept at least 3 years; a longer setting of the farm still applies | Built, 31 December 2026. The longer setting is the one the file was uploaded under. A linked file cannot be deleted by hand in that time; taking it off its lots first is allowed and audited |
| Names of documents are in an export only when the person ticks a box, which is off at first. Otherwise the number of documents is printed | Built, 31 December 2026 |
| The assistant checks each draft question against its source and brings only the doubtful ones. The rest are approved together | Done. 84 questions checked, 6 brought to the owner: 4 reworded, 2 given more right passages. The other 78 approved together. All 84 are marked reviewed. The 12 invented farm articles and the 6 conflicting pairs were not among them and stay drafts |
| Counted tests and seeded random tests that took the place of tests by people or on live systems are accepted as final. Reviews by people stay open | Nothing to build. The five people for the trace and the two people for the answers are still needed |

## Owner decisions of 1 January 2027

| Decision | Built? |
|---|---|
| The corrected wheat passage goes to production | Done that day, above |
| A file linked to a lot can be taken off its lots and then deleted, as now | Nothing to build |
| One shared way of writing CSVs for the whole app, fit for Bulgarian Excel, knowing that a program that reads today's files may need a change | Built with this text, for all four exports (`docs/implementation-notes/2027-01-01-one-csv-writer.md`) |
| Four replacements nobody had asked about are accepted: the trace keeps its walk, a failed completeness check fails the whole trace, the first 80 questions, and no ranker over topics | Nothing to build |
| One judge model does not take the place of two people grading the answers | Nothing to build. It waits for the two people |

## Done, can be done now, blocked

"Done" means built, tested, reviewed by an agent that did not write it, and merged.

| Item | State | Waits for |
|---|---|---|
| Trace: completeness, paths, evidence page, seasons, two-farm and concurrency tests | Done | |
| Advice: safety layer, dose check, crop filter, published articles only | Done | |
| Search by meaning in production, keyword floors in CI | Done | |
| Audit rows that verify | Done | |
| One evaluation command with committed records | Done | |
| Grade cited answers again, with vectors and without, with tokens and cost | Done, 25 December 2026. No difference shown | |
| 20 refusals and 20 English answers | Run. A reply that declines and cites is a refusal (owner, 31 December). The sets are reviewed since that day; the results were measured on the drafts | |
| The 44 questions of 24 December | Run once, by keyword alone, on 25 December 2026, for the crop filter: 32 / 42 / 44 right in the first one, three and five. That was the draft: four questions are worded differently now and one has more right passages, so those figures are for the old wording | |
| Each of those 84 draft questions checked against its passage | Done, 31 December 2026: 78 held, the owner ruled on 6 and approved all | |
| A new holdout | Written, 31 December 2026: 44 draft questions, no search run over them | The owner's review, and a decision about search to use it on |
| The corrected English wheat passage in production | Done, 1 January 2027 | |
| Trace user test | Blocked | The owner, to choose five people |
| Two people grading the same answers | Blocked. Two blinded sheets of 33 answers are made and with the owner, outside this repository | Two people, one of them an agronomist |
| Confirm the vectors release, knowing answers are no better with them, and that the plan kept the simpler method on a tie | Done: they stay on (owner, 31 December 2026). They cost an embedding service (2 GB) and about a tenth more an answer; they find the right passage first more often | |
| Questions about sources the corpus does not hold yet | Blocked | The owner, to approve new corpus texts |
| How often a trace is cut and a question has no answer; a pilot | Blocked | Farms that record harvests and ask questions |
| Trace export, PDF and CSV | Built and reviewed, 31 December 2026 | |
| Documents on lots | Built and reviewed, 31 December 2026. A person who may edit takes a file off its lots and then deletes it: the owner keeps it so (1 January 2027) | |
| One way of writing every CSV | Built, 1 January 2027. Opened in LibreOffice, and the owner opened a sample in Excel: it looked right | |
