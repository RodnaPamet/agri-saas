# 2026-12-21 — «Рента за година»: each owner's rent from the «Аренда» register

## Design

Owner decisions 2026-12-21 (#3636): the rate is the CONTRACT's own rent per дка
(`€/дка` or `кг/дка`); a parcel on a contract may carry its own
(`LeaseProperty.rentAmount`). A person's rent = the parcel's area × their share,
read down the heirs (`holdingsByProperty`) × the rate. Rent in kind stays in kg
and is said in EUR only at a price the farm types for the season
(`RentProducePrice`). One row per person: parcels, area, rent, paid, due.

`getOwnerRentRoll` (usecases/land-rent.ts) reads the season's leases that list
register parcels, the register and the heirs in five bounded reads, and
computes in memory — names are encrypted, so grouping cannot be SQL (the
`rent-roll.ts` reasoning).

Payments are still entered per CONTRACT (`LeasePayment`), so a person's «Платено»
is the contract's payments for the season shared out in proportion to each
holder's rent on it. The page says so under the table.

## Files

| file | role |
|---|---|
| `prisma/migrations/20261221220000_rent_by_owner` | `LeaseProperty.rentAmount`, `RentProducePrice` (RLS) |
| `src/app-layer/usecases/land-rent.ts` | the roll and the price |
| `src/app-layer/usecases/land-properties.ts` | a contract's parcels keep their own rate across a list edit |
| `src/app/api/t/[tenantSlug]/arenda/rent{,/price}` | GET (JSON or CSV), PUT price |
| `src/app/t/[tenantSlug]/(app)/rent/year/` | «Рента за година» |
| `src/app/t/[tenantSlug]/(app)/rent/LeaseParcelsModal.tsx` | «Парцели по договора» on each contract |

## Decisions

- **Nothing uncountable is dropped.** A contract with no rate or a unit not per
  дка, a parcel with no area, shares that do not cover the whole parcel, and a
  deceased owner with no heirs are listed as `unresolved`; the last keeps their
  share, marked.
- **A list edit keeps a parcel's own rate** unless the caller restates the
  overrides: the form that only adds a parcel must not wipe a rate set on
  another.
- **«Парцели по договора» was missing entirely**: #3700 shipped the route with
  no screen, and the roll counts nothing without it (#2844's shape).
- **The register's word is «парцел»** (owner, later 2026-12-21, #3702), so every
  new string says «парцел»; code and the spec keep «имот».
- **Not on the SWR disk cache**: third parties' names, as `/leases`.
