# 2026-12-21 — LISTING channel cards resolve at read time

**Commit:** see the PR on branch `claude/p11-9-listing-card-live`

## Design

`channel-cards` writes a LISTING card once and nothing updates it. Its `body`
was the seller's description and its payload the listing's facts as of that
day, so a listing later withdrawn, expired, removed by moderation or frozen by
a deletion request stayed visible in its oblast channel and searchable by its
description.

Every channel read path (feed, replies, permalink, search, activity) now goes
through `completeBook` in `usecases/channels.ts`, which — after the user-context
transaction closes — resolves farm handles and the live state of the page's
LISTING cards in one privileged `in:` query each. `toPostView` rebuilds a
LISTING card's payload explicitly from the live row, or nulls every fact and
sets `card.unavailable: true`. The stored body of a LISTING card is never
served: a live card gets a body composed from its live facts, an unavailable
one «Обявата вече не е налична», both at `RECIPIENT_FALLBACK_LOCALE`.

## Files

| file | role |
|---|---|
| `src/lib/channels/listing-card-body.ts` | composes the fallback body from facts; the unavailable sentence |
| `src/app-layer/jobs/channel-cards.ts` | stops copying the description into new cards |
| `src/app-layer/usecases/channels.ts` | live listing resolution, `listingCardView`, search exclusion |
| `src/lib/channels/card-text.ts` + `ChannelFeedClient.tsx` | render the unavailable state |
| `src/lib/db/rls-middleware.ts` | new bypass reason `channel-listing-card-state` |
| `src/lib/openapi/paths/channels.paths.ts` | optional `card.unavailable` |

## Decisions

- **Read-time, no backfill.** The 36 existing production cards carry the
  description in `body`; never serving that column for a LISTING card covers
  them with no data migration and no rollback script.
- **Search excludes LISTING cards outright.** `ExchangeListing` is
  tenant-scoped and invisible in the user-context search transaction, so the
  live state cannot be joined into the `where`, and filtering after the query
  would break the `limit + 1` probe. A live offer is found on the exchange.
- **`listingId` is nulled too** when unavailable: a card about a listing that
  is gone should not name it.
- **Backward compatible.** `unavailable` is additive and optional in the spec;
  payload keys are unchanged; a client that ignores the flag composes nothing
  from null facts and falls back to the server body, which is the
  unavailable sentence.
