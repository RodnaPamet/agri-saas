# 2026-12-28: a history of each AI switch

**Commit:** see the pull request (#3794).

## Design

`User` holds the current state of the two AI switches. Turning one off clears its columns, so the platform could not
say what a person had agreed to on an earlier date. `AiConsentEvent` adds one row per change: person, switch
(`AI` | `EXTRA_DATA`), on or off, text version, client and time.

All four verbs in `lib/legal/ai-consent.ts` go through `changeConsent`: lock the person's row, read it, decide, write
`User`, and write one row for each switch whose state differs. One transaction, so a change without its row, or a row
without its change, cannot be stored. The lock replaces the conditions the old statements carried in their WHERE: it
keeps the first timestamp on a repeated agreement and stops a racing withdrawal from leaving the second switch on alone.
The time is taken after the lock and is the same in both places, so the rows sort in the order the changes happened. An
account that was erased while the request waited is refused with `ACCOUNT_SUSPENDED` and gets no row.

## Decisions

- **Agreeing to a newer text is a change**, although the switch was already on: the row says what they agreed to.
- **An off row holds the version that was withdrawn.** `User` no longer has it after the write.
- **`client`** comes from `X-Agrent-Client`. The website sends no such header, so a request without it and without an
  `Authorization` header is recorded as `web`; any other caller that does not name itself is NULL.
- **Erasure keeps the rows and adds none.** GDPR Art 7(1) asks for proof of consent, and nobody turned a switch off.
  The retention period is an open question for the lawyer. The privacy notice says the record stays.
- **A starting row for everybody who had agreed.** The migration copies the date and the text version on the
  account into one `on` row per switch, with no client. Without it, a person who withdraws first would have an
  `off` row alone. Nobody who had already withdrawn has one, and an erased account gets none.
- **The voice agreement has no history.** It is a third consent with its own columns, and #3794 is about these two.
- **Append-only by code, not by a trigger.** Nothing updates or deletes a row, and the request role has no policy.
  The owner role could.
