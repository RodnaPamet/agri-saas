# 2026-12-23 — Telling a reporter what became of their notice

**Issue:** #3848

## Design

```
moderator decides ──► ContentReport.status = ACTIONED | REJECTED
                          │  (reporterUserId set, outcomeNotifiedAt NULL = the queue)
                          ▼  every 10 min
            notice-outcome-dispatch ──► mail in the reporter's language
                          │
                          ▼
            outcomeNotifiedAt stamped only after the send resolved

/account/safety ◄── GET /api/social/reports (unchanged contract)
```

## Decisions

- **Not `StatementOfReasons`.** That is the Art 17 letter to the person a
  measure falls on, its body names the measure, and the `answer` clock measures
  it. A reporter's letter there would disclose the measure and blur the figure.
- **The letter says whether we acted, never what we did.** `status` already
  reached the reporter through their own row, so nothing new is disclosed.
- **Columns on `ContentReport`, not a new table.** They are about our delivery
  to the same person who may read the row; each carries its reporter-safety note.
- **No flag.** Art 16(5) is a duty, like the notice routes themselves.
- **Notices decided before this shipped are mailed too**, on the first runs:
  those reporters were never told.
- **A machine operator is not offered the page.** `/api/social/**` refuses them.
