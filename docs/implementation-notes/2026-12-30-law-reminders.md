# 2026-12-30: the yearly legal dates, told in time

Issue #4110, part 1. Owner, 2026-12-30: push notifications and a row in «Известия».

## Design

`law-reminder` runs daily at 07:25 UTC and speaks in five windows of the year.
Each reminder is told once per person per year (`dedupeKey` names it and the
farming year).

| Reminder | Told | Law | To |
|---|---|---|---|
| Payment for «бели петна» | 10 Dec to 10 Jan | ЗСПЗЗ чл. 37в, ал. 5 and 7 | every farm with a field |
| Unpaid аренда | 10 Dec to 10 Jan | ЗАЗ чл. 8, ал. 5; чл. 28, ал. 1 | farms with an unpaid contract |
| Subsidy applications open | 15 Feb to 5 Mar | Наредба № 4/2023, чл. 5; Наредба № 3/1999, чл. 5, ал. 3 | every farm with a field |
| Subsidy applications close | 1 to 15 May | the same | every farm with a field |
| Insurance papers | 1 to 15 Aug | Наредба № 2/2025, чл. 8, ал. 3 | every farm with a field |

`tellManagers` (`notifications/tell-managers.ts`) is the half that writes the
rows and queues one push per person. It was `art70-reminder`'s own and now
serves both.

## Decisions

- **The app cannot know** who was given «бели петна» or asked for a subsidy, so
  those texts say «ако» rather than claiming it.
- **Unpaid rent uses the roll's own rule** (`seasonReader` in `rent-roll.ts`), so
  the reminder and «Ренти» cannot disagree. Left out: a contract with no price,
  one that has ended, one that began after the year, and one paid partly in
  another unit, where what is left is unknown.
- **15 May is said as «обикновено»**: the minister moved it in 2026.
- **The 30 April declaration (ЗЗР чл. 24) is not told.** It binds only those in
  the register of чл. 22, and the app does not know who they are.
- **The copy of ЗАЗ read for this is from 2018.** Both articles should be
  compared with the current text when it can be fetched.
- No migration and no flag. Rollback is a revert; rows already written stay.
