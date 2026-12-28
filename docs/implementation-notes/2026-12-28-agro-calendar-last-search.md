# 2026-12-28 — The calendar's held-back windows: the last search

Owner, 2026-12-28 (RodnaPamet/agrent-ios issue 641): one last search for a
second Bulgarian source. What is confirmed goes in with both sources; the rest
is left out for good.

This is the record for `src/lib/agro/calendar/dataset.json`, which has no place
for a note about a window that is NOT there.

## Confirmed and added

The second source is МЗХ's weekly «Оперативен анализ за основни земеделски
култури»: what the regional directorates report as planted and harvested by a
given day. It is the source soy and dry beans already rest on. All 528 bulletins
from September 2015 to December 2026 were downloaded from mzh.government.bg and
read by script; every cited row was then checked in its own bulletin.

All windows are nationwide: the bulletins' tables are totals for the country.

| Window | Card (МЗХ, 2024) | Added | Cited |
|---|---|---|---|
| Watermelon, planting | 1–30 April for the machine sowing; 1–30 May for the helping work at planting, on the same page | 1–30 May | bulletins of 15.05.2019 and 05.06.2019, p. 4; card p. 46 |
| Watermelon, harvest | 15 June – 30 August | 10 July – 30 August | bulletins of 17.07.2019, p. 4 and 08.09.2021, p. 5; card p. 46 |
| Melon, planting | as watermelon | 1–30 May | the same two, p. 4; card p. 37 |
| Melon, harvest | 15 June – 30 August | 10 July – 30 August | the same two, pp. 4 and 5; card p. 37 |
| Raspberry, harvest | 1 August – 30 September | 20 June – 30 September | bulletins of 26.06.2024, p. 6 and 18.09.2024, p. 5; card p. 100 |
| Dry peas, harvest | 20 May – 15 June | 25 June – 20 August | bulletins of 03.07.2019 and 23.08.2017, p. 4 |
| Lentil, harvest | 20 May – 15 June | 10 July – 25 August | bulletins of 18.07.2018, 29.08.2018 and 17.08.2016, p. 4 |

The exact rows, as printed («Площи за реколтиране», then «Реколтирани площи»):

- «дини»: 35 322 and 3 137 дка by 11.07.2019; 4 960 and 4 468 ха by 02.09.2021.
- «пъпеши»: 17 247 and 2 284 дка by 11.07.2019; 2 778 and 2 577 ха by 02.09.2021.
- «малини»: 1 760 and 130 ха by 20.06.2024; 1 742 and 1 482 ха by 12.09.2024.
- «фуражен грах»: 155 755 and 10 807 дка by 27.06.2019; 305 422 and 270 294 дка
  by 17.08.2017.
- «леща»: 35 985 and 4 202 дка by 12.07.2018; 36 023 and 28 543 дка by
  23.08.2018; 19 255 and 17 344 дка by 11.08.2016.
- «Засети площи с пролетници»: «дини» 6 145 дка by 09.05.2019 and 31 542 by
  30.05.2019; «пъпеши» 1 656 and 16 453.

## How a window was read from weekly totals

From the day 5% of the year's harvested area is in, to the day 90% is, as the
median over the years that can be read. Rounded to five days.

| Crop | 5% in | 90% in | Years (5% / 90%) |
|---|---|---|---|
| Watermelon | 9 July | 31 August | 8 / 9 |
| Melon | 8 July | 27 August | 7 / 10 |
| Raspberry | 22 June | 18 September | 11 / 11 |
| Lentil | 9 July | 26 August | 2 / 4 |
| Dry peas | 23 June | 19 August | 3 / 4 |

- **Where the card's end agrees, the card's end is used**: 30 August for melons,
  30 September for raspberries (five of the eleven years pass 90% only in
  October). Its start is what the bulletins correct.
- **For peas and lentil the year's total is taken at 15 September.** Later
  figures are read as corrections rather than harvest: in 2016 the pea area
  rises from 88 079 to 104 303 дка between 15 and 29 September. For lentil this
  changes nothing. For peas it does: against the December total the 90% day is
  about 7 September (24 August and 27 August in 2017 and 2019, second half of
  September in 2016 and 2018), so 20 August is the end of the main harvest and
  not of the last field.
- **The bulletins stop listing peas and lentil after 2019**, so those two rest
  on 2016–2019.
- **Planting was checked, not derived.** The card contradicts itself on one
  page: machine sowing 1–30 April, helping work at planting 1–30 May. The
  bulletins of 2016–2019 (share of the mid-June total) put most of it in May,
  so the window is the May row:

  | Year | Watermelon, late April | end of May | Melon, late April | end of May |
  |---|---|---|---|---|
  | 2016 | 26% (21.04) | 94% (26.05) | 20% (21.04) | 90% (26.05) |
  | 2017 | 2% (27.04) | 67% (01.06) | 2% (27.04) | 95% (01.06) |
  | 2018 | 9% (26.04) | 98% (31.05) | 6% (26.04) | 99% (31.05) |
  | 2019 | 5% (25.04) | 97% (30.05) | none reported | 100% (30.05) |

  In an early year such as 2016 a quarter is in the ground in April. The window
  is the main time, not the first possible day, and the note in the calendar
  names the card's April row too.

## Decisions

- **The crops are «Диня» and «Пъпеш», not «средноранни».** The card is for
  mid-early production; the bulletins count all of it.
- **The raspberry window is long because the harvest is.** It covers summer and
  autumn-bearing varieties together, and the bulletins do not separate them.
- **The satellite summary on «Дом» changes too.** `cropSeasonLine` reads the same
  file, so for peas and lentils it now says whether the crop is growing or
  ready, where before it could state only the sowing dates.
- **The card is cited only where it agrees with a part of the window.** For peas
  and lentil it does not, so it is not cited, as with soy.

## Searched and left out for good

Searched on 2026-12-28. No Bulgarian source giving dates could be opened and
read, so these stay out and are not to be searched for again:

- green beans, sowing;
- chickpea, broad bean, lupin and vetch, harvest;
- lupin, sowing;
- chestnut, harvest.

Chickpea sowing stays out by the owner's earlier ruling of the same day.

What was looked in: the same 528 bulletins (not one names green beans,
chickpea, broad bean, lupin, vetch or chestnut), МЗХ's annual agrarian reports
2016–2026 (areas and yields, no dates; chestnut's only month is that of an
October festival), and МЗХ's
organic-growing cards, which repeat the same dates and are not a second source.

Seen in search results only, therefore not used: a 2020 paper from the Agrarian
University – Plovdiv that is said to give the second half of April to mid-July
for green beans (agronomyjournal.usamv.ro, 2020, issue 1, Art. 66), and papers
of the Institute of Forage Crops – Pleven on lupin and vetch. This session's
network could not open those sites, nor the sites of НССЗ, the institutes and
the farming papers.

An admin can still add any of them with a written basis (issue 3095).
