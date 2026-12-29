# 2026-12-28 — Deleting old direct conversations and old notice scores

**Commit:** `feat(privacy): delete old direct conversations and notice scores (counting only at first)` (Refs #3676)

## Design

Two more kinds in `personal-data-retention` (daily 04:35 UTC), the last two of
the owner's retention rulings.

| kind | rule | constant | flag |
|---|---|---|---|
| direct conversations (OD65) | deleted whole, photos included, 24 calendar months after the last message, or after it was opened when nobody wrote; kept while a message in it is under a report not yet decided | `DIRECT_CONVERSATION_RETENTION_MONTHS` | `privacy.retention-direct-messages` |
| `NoticeScore` (OD67) | deleted 90 days after it was written | `NOTICE_SCORE_RETENTION_DAYS` | `privacy.retention-notice-scores` |

Both are on since 2026-12-29 (counts before: 0 and 0). Before that they had no
row, so both only counted. The log line carries, besides the
two counts, `directMessagesCascaded`, `directMessagePhotos` and
`directConversationsHeld` (past the period, kept for an open report). To turn
one on: read a production count, then set the flag to enabled with no cohorts
and delete its line from `DELIBERATELY_ROWLESS_FLAG_KEYS`.

No migration: every foreign key under a conversation already cascades.

## Files

| File | Role |
|---|---|
| `src/app-layer/jobs/direct-conversation-retention.ts` | deletes one conversation: photos, then rows |
| `src/app-layer/jobs/personal-data-retention.ts` | the two kinds, their predicates and readings |
| `src/app-layer/jobs/notice-score.ts` | takes only reports younger than the score period |
| `src/lib/privacy/retention-periods.ts` | the two periods |
| `src/lib/feature-flag-keys.ts` | the two flags |

## Decisions

- **The photo's file first, its row after it.** The row is the only record of
  where the file is. Row first would mean that a stop between the two leaves a
  file nothing can ever find. File first means the row is still there, still
  past its period, and the next run finishes; deleting a missing file succeeds.
  A file that cannot be deleted keeps its message and conversation, is logged
  and fails the run. The messages whose files did go are deleted in the same
  transaction, so no message is left showing a missing photo. Account erasure
  and `deleteDirectMessage` keep the opposite order because their row stays for
  the other person and has to stop serving at once.
- **A table of "files still to delete" was considered and not built.** It would
  close the same gap with a migration, access rules and a second sweep, for a
  case the conversation row already covers.
- **Files are deleted inside the transaction**, under the row lock every send
  takes, after asking again whether the conversation is due. Otherwise a message
  arriving at that moment would revive a conversation whose photos were gone.
  Fifty files per transaction at most.
- **A report takes no lock, so the question is asked before every file and again
  in the statement that deletes the rows.** Asking once at the start let a
  report filed while the photos were going lose its conversation, though its
  message was then under an open report. Making the report wait for the sweep was
  rejected: filing one is a legal duty. A photo already deleted at that moment
  stays deleted, with its row; everything after it is kept.
- **The last message is `lastMessageAt`, and any younger message also holds.**
  Every send stamps the column. The second half costs one indexed lookup and
  means a missed stamp could only keep a conversation, never delete one.
- **An open report is one not `ACTIONED` or `REJECTED`**, so a status added
  later keeps the conversation until somebody decides otherwise.
- **A deleted score is not written again** because the queue takes only reports
  younger than the period a score is kept. A score is never older than its
  report, so a report whose score can be deleted is always outside the queue.
  No marker is needed, which would have been a second place that says "scored".
  The cost: a report that waited longer than 90 days is never scored. Scoring is
  off (OD32), so nothing waits today.
- **The shadow-only guard got stricter with its new entry.** The sweep has to
  name the table to delete from it. §5 of the guard now holds that both
  deleting jobs never name a score, its reason or the Prisma accessor.
