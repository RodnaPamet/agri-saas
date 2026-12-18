# 2026-12-18 — the retrieval holdout's labels, reviewed

## Design

The 80-question holdout (#3589) shipped as drafts, so its figures were reported UNREVIEWED. The owner asked for the
review on 2026-12-18 and chose its shape: Claude checks every question against its passage first, then the owner
rules on the flagged ones one by one and approves the rest together.

The check asked four things of each case:

- the labelled passage answers the question;
- no unlabelled passage also answers it (a missing label);
- the Bulgarian is natural and not a near-copy of a development question;
- the question does not ask for something its passage does not say.

A word-overlap pass over all 22 Bulgarian passages was a second opinion. It was too noisy to decide anything, but it
pointed at the places worth reading twice.

Three cases were flagged and reworded on the owner's ruling:

| Case | Problem | New question |
|---|---|---|
| `register-check-h02` | Asked which institution keeps the register; every crop scouting passage names it ("регистъра на БАБХ"), so five passage pairs answered it. | The waiting period before people go back onto a treated area, which only the register passage states. The first rewording ("why no doses or waiting periods") nearly copied development question `register-check-02`; the unit test's copy check refused it, and the owner chose this replacement. |
| `satellite-ndre-h02` | Nearly quoted the NDRE passage, and the NDVI, EVI and GNDVI passages each say what to use once NDVI saturates. | What purple patches on the NDRE map show: low chlorophyll, a possible nitrogen shortfall, only in the NDRE passage. |
| `wheat-bbch-h04` | Asked how long wheat flowers; the passage says only "a short but critical window". | Why flowering is such an important moment for wheat. |

The other 77 were approved as written. Every case now carries `reviewStatus: "reviewed"` and `reviewedOn`, and the
top-level status names the process, as the development set's does. `datasetReviewed()` therefore reports the
holdout reviewed, and the UNREVIEWED label leaves the eval report by itself.

The re-measurement in production changed only where the reworded questions sit. On the reviewed holdout, five letters
does not beat four:

- they tie at recall@1 and @5 (54 and 79 of 80);
- four letters finds three more at recall@3.

Over all 124 questions the two are within one to three questions of each other at every k. The draft figures had five
ahead at recall@5 by one question, and that question was one of the reworded ones. The shipped prefix stays at five;
changing it is the owner's call, on a difference this small over 44 passages.

## Files

| File | Role |
|---|---|
| `scripts/ai/eval/datasets/retrieval-recall-holdout.json` | Three questions reworded; every case reviewed; the top-level status names the review. |
| `scripts/ai/eval/baseline.json` | The holdout entry is `reviewed: true`; the note says how it was reviewed. |
| `tests/unit/eval-retrieval-recall.test.ts` | Expects 80 reviewed cases. The draft path is still exercised through a temporary draft copy, assessed and not. |
| `docs/reasoning/ROADMAP.md`, `docs/reasoning/Review.csv` | The reviewed figures and what they say about the prefix. |

## Decisions

- **Reword rather than add labels.** Adding the four scouting pairs to the register question, or three index pairs
  to the NDRE one, would have made those questions easy: almost any retrieval scores. A question one passage
  answers measures retrieval; one that half the corpus answers does not.
- **The draft path stays tested.** With both shipped sets reviewed, nothing in the repository was a draft any more.
  The test writes a draft copy to a temporary directory, so "a draft set is reported UNREVIEWED" still has a case
  that would fail if the flag stopped being computed (checked by forcing `datasetReviewed` to true).
- **Re-measured, not relabelled.** Three questions changed, so the earlier figures no longer described the set. The
  sweep ran again in the production container (keyword-only, the same 44 passages), and its files were removed
  afterwards.
