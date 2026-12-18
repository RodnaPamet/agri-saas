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
- **Follow-ups, same day (#3547, #3548, #3549), owner rulings:**
  - *Liquid fraction of manure* — nothing records whether a farm uses it, so
    the strip stays the general width and `liquidFraction` carries the wider
    one as an "if you…" line (flat ground only: 5 m → 10 m, ДЗЕС 4's spray ban
    with it).
  - *Winter ban* — the half's dates plus the three crop exceptions of I.1.3–1.5
    as conditions, because parcels record no sowing dates. The half comes from
    the outline's bounding box (centre + corners) through the PROGRAMME's
    province lists, never the agronomic calendar's north/south ruling, which
    draws the line elsewhere; a box straddling the line is `null` and the card
    gives both dates.
  - *Elevation* — a daily `dem-tile-sync` job fetches tiles new fields need,
    and the slope read separates `elevation-pending` (not fetched yet, fills in
    by itself) from `no-elevation` (sea, or no pixel inside).
