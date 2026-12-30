# 2026-12-30: data for the yearly registration of a farmer

Issue #4110, part 5. Every registered farmer renews the registration each year,
from 1 October to the end of the subsidy campaign (Наредба № 3 от 1999 г., чл. 5,
ал. 3), with an анкетна карта and an анкетен формуляр per землище (чл. 8, ал. 5).

`GET …/arenda/registration/pdf`, linked from «Ренти», prints what the farm has
recorded in the columns of таблици 1 (имоти) and 2 (areas by crop).

## Decisions

- **Data to copy, not the card.** The first two pages of the card are pictures in
  the text of the наредба we have, so it could not be reproduced in full.
- **What the app does not hold is an empty cell**: irrigated area, a second crop,
  livestock, and whether an имот without a contract is the farmer's own. A note
  under each table says what to look at.
- **A crop name that fits several rows gives all their codes** («ечемик» is winter
  or spring), and one that fits none is printed as written with no code.
- **Before 1 April a spring crop is an intention**, not a sown area. The app does
  not know what has been sown, so the note asks the farmer to move those that are.
- **Приложение № 5** (nothing changed since last year) is not offered: the crops
  are among what it declares unchanged, and they change every year.
- No migration and no flag. Rollback is a revert.
