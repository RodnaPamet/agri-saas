# 2026-12-28 — three more notifications reach the phone

**Issue:** #2929

## Design

```
exchange message ── commit ── «Известия» rows ── commit ── exchange-message-push ─┐
lease-expiry-sweep ───────── rows this run wrote ───────── sweep-push ────────────┼─ push-send
contract-delivery-sweep ──── rows this run wrote, closing ─ sweep-push ───────────┘
```

`push-send` decides preference, quiet hours (22:00–06:00, then the 06:00 farm
summary) and devices, as for every farm push.

## Decisions

- **One push per person per farm per sweep run.** Leases usually end together at
  the close of a farming year. One push each would be dozens in a minute.
- **Rent and grain pushes open «Известия».** The iPhone app's `PushLink` has no
  case for `/rent` or `/grain/contracts` (its own tests assert nil), so the tap
  would only open the app. The list exists on both clients and names each
  contract. A browser gets the same link, one step further than it could be.
- **An overdue delivery period does not push.** The owner named a period about to
  end.
- **A person block stops the push and not the row.** Sending already refuses a
  block between the two principals. A colleague of theirs still gets the row, as
  before.
- **The bell rows of the sweeps carry an id minted by the run.** `createMany`
  with `skipDuplicates` answers a count only, and an overlapping run would
  otherwise push for the other's rows.
- **At most once.** A push that cannot be queued is logged and not retried; the
  row is already stored.
- **A queue write has a time limit.** With Redis down BullMQ's `add` can stay
  pending for ever, and the sender's request waits for the after-commit work. So
  the push runs last, in parallel, and gives up after 2 seconds.
- **A deleted farm is skipped by both sweeps**, row and push. If it is restored,
  the next run writes the row.
- **Left for the iPhone app:** screens for rent and grain contracts, and its own
  copy of the settings text (`FarmNotifications.swift`), which does not name the
  three yet.
