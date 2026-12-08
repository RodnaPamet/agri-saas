# 2026-12-08 — «Обобщи»: key points on request, no stored summaries

**Issue:** #3457 (phone half: agrent-ios, same day).

## What changed and why

Owner, 2026-12-08: "the mzh summaries are not good like this — remove the
default summary and add a button which when clicked summarizes the article".
Rulings: key points (3–6, plain Bulgarian) written on the first tap and kept;
no background summaries, the stored 55 dropped; the owner's daily email
unchanged.

## Design

- The discovery job's analysis goes to the owner's email only; `storeSummary`
  and the #3396 catch-up are gone.
- `POST /mzh/documents/{id}/key-points` → `keyPointsForMzhDocument`: kept
  points at once; else read the document (`lib/sources/mzh-document-text.ts`,
  moved out of the job so both readers refuse Word files the same way), ask
  the model (`ai/mzh-key-points.ts`), sanitise, store first-writer-wins.
- The feed sends `summary: null` (kept in the shape for older clients) and
  `keyPoints` when someone has asked; topics read the points.

## Decisions

- **Platform budget, not the tapping farm's.** A document is paid for once
  and every farm reads the result; billing the first tapper would charge one
  farm for a reading every farm gets.
- **First writer wins** (`updateMany … keyPointsAt: null`): two simultaneous
  taps both pay, but the row keeps one answer and both are shown it.
- **`unreadable` vs `unavailable`** are different sentences on the phone:
  one will never change (a Word file), the other may (budget, a failed call).
- **Migration clears `summary`** rather than dropping the column: the shape
  stays for the previous image and older clients, and the CHECK still holds.
