# 2026-12-18 — «Какво важи»: the land rules for one parcel

Roadmap step 4 (#3521): the plain-language compliance card, after the zones
(#3525), the water strips (#3536) and the slope (#3539).

## Design

`GET …/agro/parcels/{id}/land-rules` reads the three answers through their own
usecases (each with its own tenant check and honesty rules) and puts them
through `parcelRules`, a pure function over `bg-land-rules.ts`. The web card
(and the phone's, agrent-ios) only words the result.

## Decisions

- **Unknown never reads as "does not apply".** A missing input keeps a rule
  `unknown`, and the card says which input is missing.
- **An unknown zone takes the cautious side and says so** (`assumedInZone`),
  per the owner's standing preference. It turns out to change only which
  order is cited: without liquid manure the nitrate programme never gives a
  WIDER water strip than ДЗЕС 4 at the same slope (3° is already 5.2%, 6°
  already 10.5%).
- **The parcel's slope is its MEDIAN.** Neither order says how a varied parcel
  is summarised; the median is what most of the field is. Low-confidence
  slopes are carried through to the card.
- **Over 12° is a condition** (a fertilising and an erosion specialist's
  scheme), worded as such — the roadmap's "ban" was wrong (#3522).
- **Sequential reads, not parallel:** each answer opens its own tenant
  transaction, and three at once would hold three pool connections for one
  card.
- **Not covered yet:** the winter nitrogen ban (needs the parcel's province)
  and the liquid-manure widths (needs to know the farm uses it).
