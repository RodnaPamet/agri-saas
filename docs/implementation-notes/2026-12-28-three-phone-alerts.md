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

## A fourth: a new interest in an offer in «Борса»

The owner added it the same day. It uses the message alert's function, so
preference, quiet hours, language, blocks and suspension are one set of rules.

- **It opens the offer**, `/exchange/my-listings#listing-{id}`: the row that is
  answered there, and a link the iPhone app already reads (`PushLink.listing`).
  The web page now scrolls to it once the offers have loaded.
- **The words name «Моите обяви» and do not promise an answer.** On the iPhone
  the link opens the offer's own screen, which shows no interests: they are
  read-only in the list «Моите обяви», and accepting is on the web only. Left for
  the iPhone app: show them on that screen, with «Приеми» and «Отхвърли».
- **The alert is queued before the email**, which this path sends itself and may
  wait 30 seconds for.
- **One banner per listing.** Two buyers in a row say the same words and open
  the same place.
- **Whoever listed the offer is told too, also when they are not an owner or an
  administrator**, with a row in «Известия», because the 06:00 summary leads
  there. Not a MECHANISATOR: the row carries the buyer's words. The email keeps
  its recipients.
- **A repeat cannot alert.** The unique (listing, buyer's farm) refuses it before
  the fan-out. The route reads no `Idempotency-Key`; a retry gets the same 409.
