# 2026-12-30: what the law says about a contract's dates

Issue #4110, part 2.

`contractNotes` (`src/lib/arenda/contract-check.ts`) reads the dates of a land
contract and names what the law would say of them:

- аренда under five farming years (ЗАЗ чл. 4, ал. 1);
- a last day before 31 May, so the land is not at the farmer's disposal for that
  year's subsidy application (ЗПЗП чл. 41, ал. 3);
- no entry number for a contract that has to be entered in the property register
  (ЗАЗ чл. 3, ал. 2; ЗСПЗЗ чл. 4б, ал. 3).

## Decisions

- **Notes, never a refusal.** The app holds what was typed, not the paper.
- **A farming year the contract only touches counts**, so a contract that may be
  five years is left alone.
- **The missing entry is said in the form only.** In the list it would mark almost
  every contract, because the field is new (#4096).
- **Nothing is said of a contract that is over.**
- The copy of ЗАЗ read here is from 2018.
