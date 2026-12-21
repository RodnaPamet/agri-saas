# 2026-12-21 — Statement dispatch and erasure sweep: a failure is recorded

## Design

Both queues were "oldest first, the absence of a marker is the queue", with
nothing remembering a failure. A row that could never succeed therefore held a
slot at the head of every batch, and once a batch's worth of them existed no
newer row was ever reached (#2574).

- `StatementOfReasons` gains `deliveryAttempts`, `lastAttemptAt`,
  `deliveryFailedAt` (terminal) and `lastFailureReason` (a code). Dispatch
  orders by attempts first, waits `STATEMENT_RETRY_BACKOFF_MS` (1h) after a
  failure, and stops after `STATEMENT_MAX_ATTEMPTS` (5) failed sends — or at
  once when the recipient, the action or the mailbox is missing.
- `User` gains `erasureAttempts` / `erasureLastAttemptAt`. The sweep records a
  refused erasure and orders by attempts first. No terminal state: a blocked
  erasure waits on a human, and must be picked up once resolved.
- `queueStatement` refuses an `actionId` or `recipientUserId` that names
  nothing (`STATEMENT_ACTION_NOT_FOUND` / `STATEMENT_RECIPIENT_NOT_FOUND`).

## Decisions

- **Terminal is not delivered.** `deliveredAt` stays NULL, so the undelivered
  view keeps showing the row, now with its failure record. Stopping retries
  must not hide a compliance gap.
- **Attempts-first ordering, not a dead-letter table.** One column and one
  `ORDER BY` key, and the undelivered view needs no second query.
- **The new columns are exported under Art 15.** Whether we failed to deliver
  a letter to a person, or failed to erase them, is our record about them.
