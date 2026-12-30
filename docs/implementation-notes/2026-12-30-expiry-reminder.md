# 2026-12-30: products and machine dates that run out

Issue #4110, part 3. Owner, 2026-12-30: reminders are a push and a row in
«Известия».

`expiry-reminder`, daily at 07:35 UTC, tells OWNER and ADMIN members twice
about each date: within the 30 days before it and within the 30 after it.

- **Plant protection products in stock** (`InventoryLot.expiresAt`): unfit once
  expired (ЗЗР чл. 51, т. 1). One row per farm per expiry day, because a delivery
  is often several products with one date.
- **The next date on a machine's record** (`AssetMaintenance.nextDueAt`, which no
  job read before): the yearly inspection, the sprayer's check, a service.

## Decisions

- **Nothing over 30 days old is told**, or the first run would announce years of
  history.
- **A machine's date is answered by a record of the same kind made from 90 days
  before it on**, not by any later one. A self-propelled sprayer has two
  inspections, and the yearly one must not silence the sprayer's own check.
- **The app does not work out inspection dates.** The yearly month is on the sign
  and the sprayer's three years are from its own last check, so the form explains
  both and the farmer types the date.
- No migration and no flag. Rollback is a revert.

## The spraying certificate

`TenantMembership.applicatorCertUntil`, filled in beside the certificate's № on
the members page. A certificate got after a course is valid for ten years; one
given for a degree has no term, so empty means both «без срок» and «not filled
in», and neither is told.

- **90 days ahead, not 30**: a new one takes a course from the year before the
  application (чл. 88, ал. 2) and up to 14 days at БАБХ (чл. 87, ал. 1).
- **The row does not name the person.** A notification is kept as plain text.
- The column goes with the other certificate fields: exported, cleared at
  erasure, redacted in the audit log.
- One additive migration; the previous image ignores the column.
