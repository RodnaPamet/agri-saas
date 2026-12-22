# 2026-12-22 — Rent paid out per person: payouts, «Ведомост», «Разписка»

## Design

Owner decisions 2026-12-22 (#3636): for a contract whose parcels and owners are
in the «Аренда» register, rent is paid per PERSON, on «Рента за година». A
payout (`OwnerRentPayout`) says who, for which season, how much in EUR and/or
kg, on what date, how, and who took it. Pressing a person opens their payouts.

Rent in kind may be paid in money at the season's typed price per tonne. The
kg are what is settled; the server works out the EUR and saves the price on the
payout, so a later change of price rewrites no receipt.

```
contract ──parcels──> register ──shares, heirs──> a person's rent
LeasePayment (already recorded) ──shared by rent──┐
OwnerRentPayout ──────────────────────────────────┴─> «Платено» → «За получаване»
```

`loadRentSeason` (usecases/land-rent.ts) reads the season once and computes the
WHOLE of it; the page's filters are applied to the result. The roll, the
statement and the receipt all read from it, so they cannot disagree.

## Files

| file | role |
|---|---|
| `prisma/migrations/20261222100000_owner_rent_payouts` | the table, RLS, and a number unique per farm |
| `src/lib/arenda/rent-season.ts` | the arithmetic, without a database |
| `src/lib/arenda/rent-query.ts` | the page's filters, read once for the roll and the statement |
| `src/app-layer/usecases/rent-payouts.ts` | list, record, delete, receipt data |
| `src/app-layer/usecases/{lease-payment,parcel-lease,rent-roll}.ts` | which contracts are paid per person; the per-contract form is refused there |
| `src/app-layer/reports/pdf/rent-{paper,receipt,statement}.ts` | «Разписка» and «Ведомост» |
| `src/app/api/t/[tenantSlug]/arenda/rent/{payouts,statement}` | the routes |
| `src/app/t/[tenantSlug]/(app)/rent/year/RentPayoutSheet.tsx` | a person's payouts and the form |

## Decisions

- **A payment already recorded on a contract stays and counts**, shared among
  its people in proportion to their rent, as before. Only new ones are refused.
- **Filters apply after the arithmetic.** Computed over a filtered set, a
  contract's payments were shared among the visible people only, and «Платено»
  came out too high.
- **More than is due may be paid** (an advance, a rounding up) and shows as
  overpaid. A payout in a unit the person is owed nothing in is refused: it is
  the wrong person, season or field.
- **The money counts for the owner** whoever took it; the receipt names both.
- **A payout to somebody since recorded as deceased settles what passed to
  their heirs.** Only the part that came THROUGH that person: an heir may also
  hold a share by deed, or have inherited from the other parent, and that rent
  is still owed. The earlier in the line of inheritance, the sooner it is
  placed, and all of it before the heirs' own payouts. Their page says how much
  of «Платено» went to that person. What passed to nobody on record stays with
  the deceased.
- **A rent paid to the last cent shown is paid.** A third of 100 EUR cannot be
  paid exactly, so a payout equal to the ROUNDED rent settles the rent itself.
  This is decided inside the season, before it is split over parcels, heirs or
  filters, or each of those would show its own cent as owed.
- **A contract's own payments are not charged to the few people entered.** When
  a parcel's shares do not add up to the whole, the part for the missing ones is
  named in the note about that parcel.
- **The rent roll takes a per-person contract's rent from the register**, not
  from the field's area, or a contract paid in full would still owe the
  difference.
- **The price is sent with a payout in kind paid in money**, and refused when it
  is no longer the season's: the payer counted the money out at the price shown.
- **A person who was paid cannot be removed from the register.** Their receipts
  name them. A duplicate nobody was paid under can.
- **A removed payout is hidden by the page, not by the open person**, so closing
  and reopening inside the undo window does not bring it back.
- **A save with no answer is not called unrecorded.** Only a refusal, or having
  had no network to send it over, is. Otherwise the page says it may have been
  recorded, and reads the list again.
- **The same payment sent again is recorded once.** The page sends an
  `Idempotency-Key` and keeps it for as long as nothing in the payment changes
  (so the sum it offered stops following what is due once a save is unanswered);
  a repeat returns the payout already there. Removing the payout frees the key.
- **The page says when it could not refresh or remove.** The figures left on
  screen would otherwise read as current. A removal goes out after the undo
  window, so its failure is shown on the page when the person is closed.
- **The number runs per farm, not per season**, and a deleted payout keeps its
  number, so no two papers carry the same one.
- **«Ведомост» leaves the signature column blank** and carries no ЕГН; it is not
  a «разходен касов ордер».
- **One press opens a person**: row selection is off on this table, because
  with it on the shared table opens a row on a double click only.
