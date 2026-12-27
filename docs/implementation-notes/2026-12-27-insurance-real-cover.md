# 2026-12-27: insurance asks by the insurer's own rules

Owner, 2026-12-27: read agrozastrahovane.bg for everything it covers, and update
the insurance form on the web and the phone.

## Design

The insurer sells one product, «Аграр Базис»: hail for a crop, and other risks
added to it. Our form sold five crops, or hail, drought and frost each by itself.

- `src/lib/insurance/products.ts`: the crops of their General Conditions
  (in force from 1 August 2026, clause 2), by group and by sowing.
- `src/lib/insurance/cover.ts`: which risk goes with which crop, what goes only
  together (clause 1 item 3), and the last day to apply (clause 3 item 3).
- `GET /insurance/products` carries all of it with its texts, so the phone holds
  no rule of its own. Every field is new and optional to an older app.
- `quote.season`, `quote.covers` and `quote.deductiblePct` are optional. The
  server adds what a risk brings along, and refuses one that is not offered with
  `INSURANCE_COVER_NOT_OFFERED`. They are stored in `quoteJson`: no migration.

## Decisions

- **The three perils stay accepted.** An installed app lists and sends them. No
  form of ours offers them.
- **The shown last day is the earliest of a risk and what it brings.** The
  conditions print 15 March for late frost, but it goes only with winterkill,
  which closes on 30 November. The insurer should confirm this.
- **A past day is shown and does not refuse.** The request goes to a person.
- **The tariff stays our provisional 10%**, and the form says so. The insurer
  publishes none, and says only that it depends on the crop and the place.
- **Sowing seasons are ours** where the conditions name none.
- Texts were checked against the conditions sentence by sentence. When a new
  version comes out, check `cover.ts`, `insurance.covers`, `insurance.facts` and
  the links in `INSURER_DOCUMENTS` again.
