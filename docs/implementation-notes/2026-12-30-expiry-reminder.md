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
