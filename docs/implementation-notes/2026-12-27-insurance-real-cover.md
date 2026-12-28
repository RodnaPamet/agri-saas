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
- **The shown last day is the earliest of a risk and what it brings.**
- **A past day is shown and does not refuse.** The request goes to a person.
- **The tariff stays our provisional 10%**, as a benchmark, and the form says so.
- **Sowing seasons are ours** where the conditions name none.
- Texts were checked against the conditions sentence by sentence. When a new
  version comes out, check `cover.ts`, `insurance.covers`, `insurance.facts` and
  the links in `INSURER_DOCUMENTS` again.

## The insurer's answers, 27 December 2026

Asked by the owner, after the form was live:

- They will not share their rates. 10% stays as a benchmark.
- Late frost is for every crop. The last day is 15 March for spring crops and 30
  November for autumn crops.
- The smallest storm damage paid is 5%, 10% or 15%, by the self-retention.

The conditions still name late frost for winter cereals and rapeseed alone
(clause 1 item 3 letter d, clause 2 item 2), though their resowing package for
spring crops includes it (clause 1 item 3). The form offers it for every crop and
tells the farmer to check the policy. Winter frost on a spring crop was not
asked about and keeps the printed 30 April.

## State aid for the premium, 27 December 2026

Owner: calculate the state subsidy for a given premium and insured sum.

`src/lib/insurance/state-aid.ts` holds the rule of Наредба № 2 от 2025 г.
(intervention II.E2-1): the smaller of 70% of the premium without its 2% tax and
€38.65 a hectare for cereals and oilseeds. The phone gets the rule and its texts
from `GET /insurance/products` (`stateAid`, `products[].aid`).

- **The insured sum is not in the rule.** It counts only through the premium.
- **It is shown as «до».** The law says so, and a coefficient cuts every payment
  when the money is not enough. Every step is rounded down.
- **The premium can be typed in from an offer.** Ours is a 10% benchmark, and the
  aid follows the one that is paid. It is never sent.
- **Only crops that are cereals or oilseeds beyond doubt carry a group.** The
  ordinance names no crops. Legumes, soya, beet, potatoes, silage maize, seed
  maize and mixtures get a sentence to ask ДФ «Земеделие», and no number.
- **With fire there is no aid, and no sum is shown** (чл. 6, ал. 6; the owner
  confirmed it on 28 December). Drought and resowing bring fire along, so there is
  none with them either.
- **Over 1000 ha** only those hectares count, with their share of the premium
  (confirmed by the owner on 28 December).
- **Not said to be open for 2027.** No order was found on 27 December 2026. When
  one comes out, check the rate, the ceiling and `insurance.stateAid.facts.when`.
