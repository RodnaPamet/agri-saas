# 2026-12-03 — Cadastre lookup by identifier (#3307)

## Design

`GET /api/t/{tenantSlug}/cadastre/parcels/lookup?ids=<id>[,<id>…]` finds parcels
anywhere in Bulgaria by their cadastral identifier (`ЕКАТТЕ.масив.имот`), in the
same АГКК «Имоти (кадастър)» layer (`CADASTRE_PARCELS_URL`, spp.api.bg
CadBaseMap MapServer/2) that `GET /cadastre/parcels?bbox=` reads by viewport.
The phone's parcel map searches by number with it.

```
phone ──GET …/lookup?ids=a,b,x──▶ getTenantCtx (MECHANISATOR already refused at the Edge)
                                   parseLookupIds → 400 CADASTRE_IDS_REQUIRED / CADASTRE_TOO_MANY_IDS
                                   configured? ── no ─▶ 200 {configured:false, …, invalid}
                                   Redis MGET cadastre:parcel-lookup:v1:<id> (per id)
                                   ONE ArcGIS /query for the misses:
                                     where=upi IN ('a','b') outFields=upi,ekatte,nusetype
                                     outSR=4326 f=geojson resultRecordCount=100   (8 s, body included)
                                   readLookupPayload ── refusal ─▶ 200 {unavailable:true, features:[], notFound:[]}
                                   Redis SET per id (found 1 day, not found 1 hour)
                                ◀── 200 {configured, unavailable, features, notFound, invalid}
```

The response shape is one Zod definition (`src/lib/dto/cadastre-lookup.dto.ts`):
the route's body is `z.infer` of it, the route validates every upstream geometry
with its geometry schema, and the spec is generated from it
(`CadastreParcelLookup`, `CadastreLookupFeature`).

## Files

| File | Role |
| --- | --- |
| `src/app/api/t/[tenantSlug]/cadastre/parcels/lookup/route.ts` | the route: validation, configured, per-id cache, one upstream query, unavailable |
| `src/lib/geo/cadastre-parcel-lookup.ts` | pure helpers: `parseLookupIds`, `buildUpiWhereClause`, the `/query` URL, `readLookupPayload`, the cache entry |
| `src/lib/dto/cadastre-lookup.dto.ts` | the response schema and its types — the single source of truth |
| `src/lib/openapi/paths/cadastre-reports.paths.ts` | `lookupCadastreParcels`, both 400 codes documented |
| `messages/{bg,en}/app.json` | `errors.CADASTRE_IDS_REQUIRED`, `errors.CADASTRE_TOO_MANY_IDS` (`{limit}`) |
| `src/generated/openapi.json`, `src/generated/route-inventory.json`, `tests/contracts/__snapshots__/api-schemas.test.ts.snap` | regenerated |
| `tests/unit/cadastre-parcel-lookup.test.ts` | helpers, injection, payload reading, cache, the route end to end |
| `tests/unit/operator-lockdown.test.ts`, `tests/unit/operator-lockdown-enforced.test.ts` | the lookup refused to a MECHANISATOR like its siblings, at the predicate and through the real middleware |

## Decisions

- **The upstream's support for a `where` on `upi` is UNVERIFIED.** The one
  permitted probe — a single read-only GET from a developer machine on
  2026-12-03 to the layer's `/query` with
  `where=upi IN ('68134.8360.729','43298.502.517')` (the ids from this repo's
  own cadastre test fixtures), `outFields=upi,ekatte,nusetype`, `outSR=4326`,
  `returnGeometry=true`, `resultRecordCount=5`, `f=geojson` — answered
  **`HTTP/2 403` from `nginx/1.18.0 (Ubuntu)`, a 162-byte HTML page, in
  0.15 s.** That is the front proxy refusing before ArcGIS answered, so it
  says nothing either way about the `where` clause — a rule on the client's
  address, on its User-Agent or on the quote characters could each produce it,
  and one request cannot tell them apart. Nothing was retried. The route is
  therefore built so that every upstream behaviour gives an honest answer, and
  the check that settles it is the same GET from the production VM, which is
  the address this route would call from. Whether production has
  `CADASTRE_PARCELS_URL` set at all was not looked at (no production access in
  this change).
- **Every untrustworthy answer is `unavailable`, never `notFound`.** `notFound`
  is a statement about the cadastre and the phone shows it as one. A network
  failure, a timeout, any non-2xx (the 403 above included), a body that is not
  JSON, an ArcGIS error body (ArcGIS answers many failures with HTTP 200 and
  `{ "error": … }`), a payload that is not a FeatureCollection, a truncated
  result (`exceededTransferLimit`), and a feature whose `upi` was not asked for
  are all `unavailable: true` with `features` and `notFound` empty. The last one
  is the case a bbox query cannot have: a server that ignores the `where`
  returns arbitrary parcels, and without the check every requested id would
  look missing. So whether the layer honours, rejects or ignores the clause,
  the route never fakes a "not found".
- **Not done: a fallback that does not need the `where`.** If the VM probe
  shows the clause is rejected or ignored, the closest correct alternative is to
  resolve the ЕКАТТЕ to the settlement's envelope and run the bbox query over
  it in ≤0.2° tiles, keeping the requested `upi`s. That needs a settlement
  envelope source this repo does not have, and a settlement can exceed the
  3000-feature cap a tile query carries — so it is a separate piece of work,
  not something to guess at here.
- **The `where` clause has two layers between it and a caller.** `parseLookupIds`
  admits only `\d{5}\.\d+\.\d+` (`@/lib/cadastre/identifier`) — ASCII digits
  and dots, anchored, no `m` or `u` flag — and returns everything else in
  `invalid`. `buildUpiWhereClause` takes branded ids that only the parser mints
  and re-validates them anyway, throwing rather than quoting, because a cast can
  forge a brand. The tests send quotes (ASCII and typographic), comment markers,
  statement separators, keywords, a NUL, a newline, full-width digits and a
  double-encoded quote through a real request and assert the upstream `where`
  is exactly `upi IN ('68134.8360.729')`.
- **The timeout covers the body.** The bbox route clears its 8 s timer once the
  headers arrive, so an upstream that answers promptly and then stalls holds the
  request open. Here the timer is cleared only after `res.json()`; a test that
  honours `clearTimeout` fails if it is moved back.
- **Cached per id, negatives for less time.** A found parcel is cached for the
  bbox route's day. A not-found one is cached for an hour: a split or merge
  mints new identifiers, and a parcel registered today should be findable
  within the hour, while a mistyped number asked for repeatedly still reaches
  the upstream at most once an hour. A failed lookup caches nothing. A cache
  entry is re-validated on read and a bad one is a miss, never a "not found".
- **`private, max-age=3600`, not the bbox route's `public`.** The route sits
  behind auth and no shared cache needs it. `unavailable`, unconfigured and
  nothing-looked-up answers are `no-store` so the next request asks again.
- **Validation runs before the configuration check.** A request with no ids is
  a 400 whether or not the deployment has a source, so a client bug shows up in
  a development environment that has none. When unconfigured, `invalid` is
  still filled; `features` and `notFound` are empty.
- **`invalid` echoes the input as received**, before trimming, each once —
  the phone matches it against what it sent. Blank entries are dropped, and a
  request with nothing but blanks is `CADASTRE_IDS_REQUIRED`. The limit of 20
  counts distinct VALID ids only.
- **The geometry is `POST …/parcels`'s.** The response geometry is a union over
  `PolygonGeometrySchema`'s own members, so a parcel found here can be posted
  as a parcel without reshaping. Polygon and MultiPolygon both pass through as
  АГКК returns them. A feature whose geometry fails the schema is dropped and
  logged; an id left with nothing to draw is in `notFound`, which the spec says.
  The union is built afresh with the extended `z` rather than calling
  `.openapi()` on the imported schema: Zod 4 attaches methods per instance at
  construction, so `.openapi` exists only on schemas built after
  `extendZodWithOpenApi` ran, and the first draft failed with
  `PolygonGeometrySchema.openapi is not a function` because `geo.schemas` had
  loaded first. Load order is not something to depend on.
- **ЕКАТТЕ keeps its leading zeros.** A layer that stores it as a number has
  lost them, so a numeric value is padded back to five digits.
- **MECHANISATOR needs no new rule.** `isOperatorAllowedPath` allows no
  `/cadastre` path, so the lookup is refused at the Edge with 403
  `operator_scope` exactly as its siblings are. The predicate suite now pins
  every cadastre route, and the enforced suite drives four of them through the
  real middleware, each with an EDITOR control on the same URL.
