# 2026-12-28 — «Обедини с…»: a person entered twice in «Аренда» (#3765)

## Design

`POST /arenda/owners/{ownerId}/merge {intoId}` moves a person's shares, heirs,
inheritances and payouts to the entry that is kept and takes the other off the
register, in one transaction. `GET` on the same path returns the plan the page
shows first. Both run `planMerge`, so what is shown is what happens and both
are refused for the same reasons.

## Files

| file | role |
|---|---|
| `src/app-layer/usecases/land-owner-merge.ts` | the plan and the merge |
| `src/lib/arenda/identity-numbers.ts` | an ЕГН or ЕИК typed into free text |
| `prisma/migrations/20261228230000_rent_payout_receipt_owner` | `OwnerRentPayout.receiptOwnerId` |
| `src/app/t/[tenantSlug]/(app)/rent/owners/MergePersonModal.tsx` | the dialog |

## Decisions

- **A share both have in one имот becomes the sum.** The register already counts
  both, so nobody else's rent moves. The page names each such имот, because the
  same share typed twice looks the same and only the farmer knows which it is.
- **A receipt keeps the name it was issued to.** The PDF is drawn from the
  register each time, so a moved payout remembers the old entry
  (`receiptOwnerId`, set once: a second merge does not overwrite it).
- **The register has no ЕГН or ЕИК field** (owner 2026-10-24, 2026-12-20). What
  can be compared is a number typed into free text: ЕГН with ЕГН and ЕИК with
  ЕИК. Different ones are refused. An ЕГН on one and an ЕИК on the other may be
  a sole trader entered both ways, so that is a warning.
- **What is confirmed is what happens.** The merge sends back the plan's id and
  is refused when the records have changed since.
- **Different names are a warning, not a refusal**: a misspelt name is a common
  reason for the second entry. Two dates of death, one inheriting from the
  other, and two different lists of heirs are refused.
- **The kept entry's details win.** Only what it lacks is filled in, and the
  page says what will not move.
- **Recording a payout now takes the register's lock**, as every other write to
  the register does. Without it one recorded during a merge stayed on the
  removed entry and counted for nobody.
- **What was paid is never rounded up.** Two people paid 33,33 each for a third
  of 100 EUR are, as one person, paid 66,66 of 66,67, and the page says 0,01 is
  due.
- **Not undoable.** Afterwards nothing says which half of a summed share came
  from where. The audit log keeps both ids and how much moved.
